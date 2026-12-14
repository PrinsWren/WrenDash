// Daily Hub Companion Extension v1.5.0 — Fast Zero-Tab Google Keep Sync + Local Cache
// Sync order (fastest & least intrusive first):
//   1. Instant cached response from chrome.storage.local (0ms on dashboard open)
//   2. Direct background fetch of keep.google.com HTML -> parses preloadUserInfo (labels) & loadChunk (notes) — ZERO tabs opened!
//   3. If user already has keep.google.com open, scrape that existing tab silently — ZERO new tabs!
//   4. Silent background tab fallback ONLY when explicitly requested and Tiers 2 & 3 yielded 0 notes.

const DASHBOARD_PATTERNS = ['https://*.github.io/*', 'http://localhost/*', 'http://127.0.0.1/*'];
const CACHE_STORAGE_KEY = 'wrendash_keep_cache_v1';

const KEEP_COLOR_MAP = {
  DEFAULT: 'default',
  RED: 'rose',
  ORANGE: 'amber',
  YELLOW: 'amber',
  GREEN: 'teal',
  TEAL: 'teal',
  BLUE: 'blue',
  CERULEAN: 'blue',
  PURPLE: 'purple',
  PINK: 'rose',
  BROWN: 'amber',
  GRAY: 'default',
  CORAL: 'rose',
  PEACH: 'amber',
  SAND: 'amber',
  MINT: 'teal',
  SAGE: 'teal',
  FOG: 'blue',
  STORM: 'blue',
  DUSK: 'purple',
  BLOSSOM: 'rose',
  CLAY: 'amber',
  CHALK: 'default',
};

let latestKeep = {
  notes: [],
  labels: [],
  hasMore: false,
  reachedEnd: false,
  sourceMode: 'cache',
  error: null,
  updatedAt: null,
};
let inFlightSync = null;
let inFlightKey = '';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function loadCacheFromStorage() {
  try {
    const res = await chrome.storage.local.get(CACHE_STORAGE_KEY);
    const cached = res?.[CACHE_STORAGE_KEY];
    if (cached && Array.isArray(cached.notes)) {
      latestKeep = cached;
      return cached;
    }
  } catch {
    // Ignore storage errors
  }
  return null;
}

async function saveCacheToStorage(data) {
  try {
    await chrome.storage.local.set({ [CACHE_STORAGE_KEY]: data });
  } catch {
    // Ignore storage quota errors
  }
}

loadCacheFromStorage();

async function injectBridgeIntoOpenDashboards() {
  try {
    const tabs = await chrome.tabs.query({ url: DASHBOARD_PATTERNS });
    for (const tab of tabs) {
      if (!tab.id) continue;
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          files: ['dashboard-bridge.js'],
        });
      } catch {
        // Ignore restricted or closed tabs
      }
    }
  } catch (err) {
    console.warn('Auto-inject bridge error:', err);
  }
}

chrome.runtime.onInstalled.addListener(() => {
  injectBridgeIntoOpenDashboards();
});

chrome.runtime.onStartup.addListener(() => {
  loadCacheFromStorage();
  injectBridgeIntoOpenDashboards();
});

async function broadcastToDashboards(pushType, payload) {
  try {
    const tabs = await chrome.tabs.query({ url: DASHBOARD_PATTERNS });
    for (const tab of tabs) {
      if (!tab.id) continue;
      chrome.tabs.sendMessage(tab.id, { pushType, payload }, () => {
        void chrome.runtime.lastError;
      });
    }
  } catch (err) {
    console.warn('Broadcast error:', err);
  }
}

function buildKeepUrl({ email = '', hash = '' } = {}) {
  const base = email
    ? `https://keep.google.com/?authuser=${encodeURIComponent(email)}`
    : 'https://keep.google.com/u/0/';
  return hash ? `${base}${hash}` : base;
}

// Safely decode a single- or double-quoted JS string literal as emitted by Google Keep's SSR scripts
function decodeJsStringLiteral(raw) {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch !== '\\' || i + 1 >= raw.length) {
      out += ch;
      continue;
    }
    const next = raw[++i];
    if (next === 'x' && i + 2 < raw.length) {
      const hex = raw.slice(i + 1, i + 3);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        out += String.fromCharCode(parseInt(hex, 16));
        i += 2;
        continue;
      }
    } else if (next === 'u' && i + 4 < raw.length) {
      const hex = raw.slice(i + 1, i + 5);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) {
        out += String.fromCharCode(parseInt(hex, 16));
        i += 4;
        continue;
      }
    }
    const simple = {
      "'": "'",
      '"': '"',
      '\\': '\\',
      '/': '/',
      b: '\b',
      f: '\f',
      n: '\n',
      r: '\r',
      t: '\t',
      v: '\v',
      '0': '\0',
    };
    out += next in simple ? simple[next] : next;
  }
  return out;
}

function extractJsonCalls(html, fnName) {
  const results = [];
  const patterns = [
    new RegExp(`${fnName}\\(\\s*JSON\\.parse\\(\\s*'((?:[^'\\\\]|\\\\.)*)'\\s*\\)`, 'g'),
    new RegExp(`${fnName}\\(\\s*JSON\\.parse\\(\\s*"((?:[^"\\\\]|\\\\.)*)"\\s*\\)`, 'g'),
  ];
  for (const regex of patterns) {
    let match;
    while ((match = regex.exec(html)) !== null) {
      try {
        const decoded = decodeJsStringLiteral(match[1]);
        results.push(JSON.parse(decoded));
      } catch {
        // Skip malformed chunk
      }
    }
  }
  return results;
}

function parseKeepPreloadHtml(html) {
  // 1. Extract all user labels from preloadUserInfo(...)
  const labelNameById = new Map();
  const labelNames = new Set();

  const userInfoPayloads = extractJsonCalls(html, 'preloadUserInfo');
  const collectLabelsDeep = (obj) => {
    if (!obj || typeof obj !== 'object') return;
    if (Array.isArray(obj)) {
      for (const item of obj) collectLabelsDeep(item);
      return;
    }
    if (Array.isArray(obj.labels)) {
      for (const lbl of obj.labels) {
        if (!lbl || typeof lbl !== 'object') continue;
        if (lbl.timestamps?.deleted && lbl.timestamps.deleted !== '1970-01-01T00:00:00.000Z') continue;
        const name = (lbl.name || '').trim();
        const id = lbl.mainId || lbl.id || '';
        if (name) {
          labelNames.add(name);
          if (id) labelNameById.set(String(id), name);
        }
      }
    }
    for (const val of Object.values(obj)) {
      if (val && typeof val === 'object') collectLabelsDeep(val);
    }
  };
  for (const payload of userInfoPayloads) collectLabelsDeep(payload);

  // 2. Extract note/list nodes from loadChunk(...)
  const chunks = [];
  for (const payload of extractJsonCalls(html, 'loadChunk')) {
    if (Array.isArray(payload)) {
      chunks.push(...payload);
    } else if (payload && Array.isArray(payload.nodes)) {
      chunks.push(...payload.nodes);
    }
  }

  const childrenByParent = new Map();
  for (const node of chunks) {
    if (!node || typeof node !== 'object' || !node.id) continue;
    if (node.parentId && node.parentId !== 'root') {
      if (!childrenByParent.has(node.parentId)) childrenByParent.set(node.parentId, []);
      childrenByParent.get(node.parentId).push(node);
    }
  }

  const notes = [];
  for (const node of chunks) {
    if (!node || typeof node !== 'object') continue;
    const isTopLevel = node.parentId === 'root' || node.type === 'NOTE' || node.type === 'LIST';
    if (!isTopLevel || node.type === 'LIST_ITEM') continue;
    if (node.isArchived) continue;
    if (node.timestamps?.trashed && node.timestamps.trashed !== '1970-01-01T00:00:00.000Z') continue;
    if (node.timestamps?.deleted && node.timestamps.deleted !== '1970-01-01T00:00:00.000Z') continue;

    const children = (childrenByParent.get(node.id) || [])
      .filter((c) => !c.timestamps?.deleted || c.timestamps.deleted === '1970-01-01T00:00:00.000Z')
      .sort((a, b) => Number(b.sortValue || 0) - Number(a.sortValue || 0));

    const isChecklist = node.type === 'LIST';
    let bodyText = '';
    let checklist = null;

    if (isChecklist) {
      checklist = children
        .filter((c) => c.text && c.text.trim())
        .map((c) => ({
          text: c.text.trim(),
          checked: Boolean(c.isChecked),
          nested: Boolean(c.superListItemId),
        }));
    } else {
      bodyText = children.map((c) => c.text || '').filter(Boolean).join('\n').trim();
      if (!bodyText && node.text) bodyText = String(node.text).trim();
    }

    const title = (node.title || '').trim();
    if (!title && !bodyText && !(checklist && checklist.length)) continue;

    const noteLabels = [];
    for (const ref of node.labelIds || []) {
      const lid = typeof ref === 'string' ? ref : ref?.labelId || ref?.id;
      if (!lid) continue;
      const resolved = labelNameById.get(String(lid));
      if (resolved && !noteLabels.includes(resolved)) noteLabels.push(resolved);
    }

    const keepId = node.serverId || node.id;
    notes.push({
      id: keepId,
      keepId,
      title,
      body: bodyText,
      checklist: checklist && checklist.length ? checklist : null,
      pinned: Boolean(node.isPinned),
      tint: KEEP_COLOR_MAP[String(node.color || 'DEFAULT').toUpperCase()] || 'default',
      labels: noteLabels,
      sortValue: Number(node.sortValue || 0),
    });
  }

  notes.sort((a, b) => (a.pinned !== b.pinned ? (a.pinned ? -1 : 1) : b.sortValue - a.sortValue));

  return {
    notes,
    labels: Array.from(labelNames).sort((a, b) => a.localeCompare(b)),
  };
}

// Tier 1: Direct background HTML fetch (ZERO browser tabs opened!)
async function syncViaDirectFetch({ email = '' } = {}) {
  const candidates = email
    ? [buildKeepUrl({ email }), 'https://keep.google.com/u/0/']
    : ['https://keep.google.com/u/0/'];

  for (const url of candidates) {
    try {
      const resp = await fetch(url, {
        credentials: 'include',
        redirect: 'follow',
      });
      if (!resp.ok) continue;
      if ((resp.url || '').includes('accounts.google.com')) {
        return {
          signedOut: true,
          notes: [],
          labels: [],
          error: 'Not signed in to Google Keep in this browser. Sign in to keep.google.com once, then retry.',
        };
      }
      const html = await resp.text();
      const parsed = parseKeepPreloadHtml(html);
      if (parsed.notes.length > 0 || parsed.labels.length > 0) {
        return {
          signedOut: false,
          notes: parsed.notes,
          labels: parsed.labels,
          // Keep's SSR HTML returns the user's active notes directly
          hasMore: false,
          reachedEnd: true,
          error: null,
        };
      }
    } catch {
      // Try next candidate
    }
  }
  return { signedOut: false, notes: [], labels: [], hasMore: false, reachedEnd: false, error: null };
}

async function ensureScraperAndMessage(tabId, type, payload = {}) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['keep-scraper.js'],
    });
  } catch {
    // Content script may already be injected
  }
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, { type, payload }, (res) => {
      resolve(chrome.runtime.lastError ? null : res || null);
    });
  });
}

function waitForTabComplete(tabId, timeoutMs = 12000) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (tab) => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      clearTimeout(timer);
      resolve(tab);
    };
    const onUpdated = (id, info, tab) => {
      if (id === tabId && info.status === 'complete') {
        done(tab);
      }
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
    const timer = setTimeout(async () => {
      try {
        const tab = await chrome.tabs.get(tabId);
        done(tab);
      } catch {
        done(null);
      }
    }, timeoutMs);

    chrome.tabs
      .get(tabId)
      .then((tab) => {
        if (tab?.status === 'complete') done(tab);
      })
      .catch(() => {});
  });
}

async function waitForKeepNotesReady(tabId, activeLabelFilter = '') {
  for (let attempt = 0; attempt < 20; attempt++) {
    const res = await ensureScraperAndMessage(tabId, 'SCRAPE_KEEP_DOM', {
      scroll: false,
      activeLabelFilter,
    });
    if ((res?.notes?.length || 0) > 0) {
      await sleep(350);
      return true;
    }
    await sleep(350);
  }
  return false;
}

// Tier 3 (last resort only): Silent auto-closing background tab
async function syncViaSilentBackgroundTab({ email = '', label = '', deep = false } = {}) {
  const hash = label ? `#label/${encodeURIComponent(label)}` : '#home';
  const keepUrl = buildKeepUrl({ email, hash });
  let tempTab = null;

  try {
    tempTab = await chrome.tabs.create({ url: keepUrl, active: false });
    if (!tempTab?.id) return { notes: [], labels: [], error: 'Could not open background Keep sync tab.' };

    const loaded = await waitForTabComplete(tempTab.id, 12000);
    if ((loaded?.url || '').includes('accounts.google.com')) {
      return {
        notes: [],
        labels: [],
        error: 'Not signed in to Google Keep in this browser. Sign in to keep.google.com once, then retry.',
      };
    }

    await waitForKeepNotesReady(tempTab.id, label);

    const res = await ensureScraperAndMessage(tempTab.id, 'SCRAPE_KEEP_DOM', {
      scroll: true,
      maxScrollSteps: deep ? 30 : 12,
      activeLabelFilter: label,
    });

    const notes = res?.notes || [];
    const labels = res?.labels || [];
    return {
      notes,
      labels,
      hasMore: res?.reachedEnd === true ? false : notes.length > 0,
      reachedEnd: Boolean(res?.reachedEnd),
      error: notes.length
        ? null
        : label
        ? `No notes found under label "${label}".`
        : 'Keep loaded but no active notes were detected.',
    };
  } catch (err) {
    return { notes: [], labels: [], error: `Background Keep sync failed: ${err.message}` };
  } finally {
    if (tempTab?.id) {
      chrome.tabs.remove(tempTab.id).catch(() => {});
    }
  }
}

async function runSyncKeep({ email = '', label = '', deep = false, allowTabFallback = true } = {}) {
  // Tier 1 (preferred — ZERO tabs!): Direct background HTML fetch with preloadUserInfo + loadChunk
  if (!label) {
    const fetchRes = await syncViaDirectFetch({ email });
    if (fetchRes.signedOut) {
      latestKeep = {
        notes: [],
        labels: [],
        hasMore: false,
        reachedEnd: true,
        activeLabel: '',
        sourceMode: 'direct-fetch',
        error: fetchRes.error,
        updatedAt: Date.now(),
      };
      await broadcastToDashboards('KEEP_DATA', latestKeep);
      return latestKeep;
    }
    if (fetchRes.notes.length > 0) {
      const mergedLabels = Array.from(
        new Set([...(latestKeep.labels || []), ...(fetchRes.labels || [])])
      ).sort((a, b) => a.localeCompare(b));
      latestKeep = {
        notes: fetchRes.notes,
        labels: mergedLabels,
        hasMore: false,
        reachedEnd: true,
        activeLabel: '',
        sourceMode: 'direct-fetch',
        error: null,
        updatedAt: Date.now(),
      };
      await saveCacheToStorage(latestKeep);
      await broadcastToDashboards('KEEP_DATA', latestKeep);
      return latestKeep;
    }
    // Even if notes weren't in SSR HTML, keep any labels discovered from preloadUserInfo
    if (fetchRes.labels.length > 0) {
      latestKeep.labels = Array.from(
        new Set([...(latestKeep.labels || []), ...fetchRes.labels])
      ).sort((a, b) => a.localeCompare(b));
    }
  }

  // Tier 2 (ZERO new tabs!): Scrape an already-open keep.google.com tab if present
  if (!label && !deep) {
    try {
      const keepTabs = await chrome.tabs.query({ url: 'https://keep.google.com/*' });
      if (keepTabs.length > 0 && keepTabs[0].id) {
        const tabResult = await ensureScraperAndMessage(keepTabs[0].id, 'SCRAPE_KEEP_DOM', {
          scroll: true,
          maxScrollSteps: 12,
          activeLabelFilter: '',
        });
        if (tabResult?.notes?.length) {
          const mergedLabels = Array.from(
            new Set([...(latestKeep.labels || []), ...(tabResult.labels || [])])
          ).sort((a, b) => a.localeCompare(b));
          latestKeep = {
            notes: tabResult.notes,
            labels: mergedLabels,
            hasMore: tabResult.reachedEnd === true ? false : true,
            reachedEnd: Boolean(tabResult.reachedEnd),
            activeLabel: '',
            sourceMode: 'open-tab',
            error: null,
            updatedAt: Date.now(),
          };
          await saveCacheToStorage(latestKeep);
          await broadcastToDashboards('KEEP_DATA', latestKeep);
          return latestKeep;
        }
      }
    } catch {
      // Fall through
    }
  }

  // If this was a silent auto-refresh (e.g. 5-minute interval) and we already have cached notes,
  // NEVER pop open a tab in the background — just keep the cached notes quietly.
  if (!allowTabFallback) {
    if (latestKeep.notes.length) {
      await broadcastToDashboards('KEEP_DATA', latestKeep);
    }
    return latestKeep;
  }

  // Tier 3 (last resort only): Silent auto-closing background tab
  const silentRes = await syncViaSilentBackgroundTab({ email, label, deep });
  const mergedLabels = Array.from(
    new Set([...(latestKeep.labels || []), ...(silentRes.labels || [])])
  ).sort((a, b) => a.localeCompare(b));

  latestKeep = {
    notes: silentRes.notes || [],
    labels: mergedLabels,
    hasMore: Boolean(silentRes.hasMore),
    reachedEnd: Boolean(silentRes.reachedEnd),
    activeLabel: label || '',
    sourceMode: 'silent-tab',
    error: silentRes.error || null,
    updatedAt: Date.now(),
  };
  if (!label && latestKeep.notes.length) {
    await saveCacheToStorage(latestKeep);
  }
  await broadcastToDashboards('KEEP_DATA', latestKeep);
  return latestKeep;
}

function syncKeepBackground(opts = {}) {
  const key = `${opts.label || ''}::${Boolean(opts.deep)}::${Boolean(opts.allowTabFallback !== false)}::${opts.email || ''}`;
  if (inFlightSync && inFlightKey === key) {
    return inFlightSync;
  }
  inFlightKey = key;
  const run = runSyncKeep(opts).finally(() => {
    if (inFlightSync === run) {
      inFlightSync = null;
      inFlightKey = '';
    }
  });
  inFlightSync = run;
  return run;
}

async function openNoteInKeep({ keepId = null, isChecklist = false, title = '', snippet = '', email = '' } = {}) {
  if (keepId) {
    const hash = `#${isChecklist ? 'LIST' : 'NOTE'}/${encodeURIComponent(keepId)}`;
    await chrome.tabs.create({ url: buildKeepUrl({ email, hash }), active: true });
    return { ok: true };
  }

  const query = (title || snippet || '').trim().slice(0, 60);
  const hash = query ? `#search/text=${encodeURIComponent(query)}` : '#home';
  const tab = await chrome.tabs.create({ url: buildKeepUrl({ email, hash }), active: true });
  if (tab?.id && query) {
    await waitForTabComplete(tab.id, 10000);
    await sleep(450);
    await ensureScraperAndMessage(tab.id, 'OPEN_KEEP_NOTE_DOM', { title, snippet });
  }
  return { ok: true };
}

async function createNoteInKeep({ title = '', body = '', checklist = false, label = '', email = '' } = {}) {
  const hash = label ? `#label/${encodeURIComponent(label)}` : '#home';
  const keepUrl = buildKeepUrl({ email, hash });
  let tempTab = null;

  try {
    tempTab = await chrome.tabs.create({ url: keepUrl, active: false });
    if (!tempTab?.id) {
      return { ok: false, error: 'Could not open background Keep tab to create note.' };
    }

    const loaded = await waitForTabComplete(tempTab.id, 12000);
    if ((loaded?.url || '').includes('accounts.google.com')) {
      return {
        ok: false,
        error: 'Not signed in to Google Keep in this browser. Sign in to keep.google.com once, then retry.',
      };
    }

    await waitForKeepNotesReady(tempTab.id, label);
    const created = await ensureScraperAndMessage(tempTab.id, 'CREATE_KEEP_NOTE_DOM', {
      title,
      body,
      checklist,
    });

    if (!created?.ok) {
      return { ok: false, error: created?.error || 'Could not save note in Google Keep.' };
    }

    const scraped = await ensureScraperAndMessage(tempTab.id, 'SCRAPE_KEEP_DOM', {
      scroll: true,
      maxScrollSteps: 12,
      activeLabelFilter: label,
    });
    if (scraped?.notes?.length) {
      const mergedLabels = Array.from(
        new Set([...(latestKeep.labels || []), ...(scraped.labels || [])])
      ).sort((a, b) => a.localeCompare(b));
      latestKeep = {
        notes: scraped.notes,
        labels: mergedLabels,
        hasMore: Boolean(scraped.hasMore),
        reachedEnd: Boolean(scraped.reachedEnd),
        activeLabel: label || '',
        sourceMode: 'silent-tab',
        error: null,
        updatedAt: Date.now(),
      };
      if (!label) await saveCacheToStorage(latestKeep);
      await broadcastToDashboards('KEEP_DATA', latestKeep);
    }

    return { ok: true, data: latestKeep };
  } catch (err) {
    return { ok: false, error: `Could not create Keep note: ${err.message}` };
  } finally {
    if (tempTab?.id) {
      chrome.tabs.remove(tempTab.id).catch(() => {});
    }
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || !msg.type) return;

  if (msg.type === 'DASHBOARD_HELLO') {
    (async () => {
      if (!latestKeep.notes.length) await loadCacheFromStorage();
      sendResponse({ ok: true });
      if (latestKeep.notes.length || latestKeep.labels.length) {
        broadcastToDashboards('KEEP_DATA', latestKeep);
      }
    })();
    return true;
  }

  if (msg.type === 'SYNC_KEEP') {
    syncKeepBackground(msg.payload || {}).then((data) => {
      sendResponse({ replyType: 'KEEP_DATA', payload: data });
    });
    return true;
  }

  if (msg.type === 'OPEN_KEEP_NOTE') {
    openNoteInKeep(msg.payload || {}).then((res) => {
      sendResponse({ replyType: 'KEEP_OPEN_RESULT', payload: res });
    });
    return true;
  }

  if (msg.type === 'CREATE_KEEP_NOTE') {
    createNoteInKeep(msg.payload || {}).then((res) => {
      sendResponse({ replyType: 'KEEP_CREATE_RESULT', payload: res });
    });
    return true;
  }
});
