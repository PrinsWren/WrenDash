// WrenDash Keep Companion v1.8.0 — Reliable Google Keep Sync + Archived Notes + Persistent Local Cache
// - Full notes (titles, bodies, checklists, colors, pins, labels, archived notes) come from Keep's rendered DOM.
// - Single sync caches BOTH active (#home) and archived (#archive) notes upfront so Show More,
//   label filtering, and the Archived toggle are 100% instant & zero-tab.
// - Zero-tab background fetch + anchor-based sidebar & card-chip detection reliably extract labels in any language.

const DASHBOARD_PATTERNS = [
  'https://dash.wren.be/*',
  'https://*.github.io/*',
  'http://localhost/*',
  'http://127.0.0.1/*',
];
const CACHE_STORAGE_KEY = 'wrendash_keep_cache_v2';

let latestKeep = {
  notes: [],
  labels: [],
  hasMore: true,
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
    const simple = { "'": "'", '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };
    out += next in simple ? simple[next] : next;
  }
  return out;
}

function extractBalancedArrayJson(str, openBracketIdx) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = openBracketIdx; i < str.length; i++) {
    const ch = str[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '[') {
      depth++;
    } else if (ch === ']') {
      depth--;
      if (depth === 0) return str.slice(openBracketIdx, i + 1);
    }
  }
  return null;
}

function extractLabelsFromHtml(html) {
  const labelNames = new Set();
  const patterns = [
    /JSON\.parse\(\s*'((?:[^'\\]|\\.)*)'\s*\)/g,
    /JSON\.parse\(\s*"((?:[^"\\]|\\.)*)"\s*\)/g,
  ];

  const collectDeep = (obj) => {
    if (!obj || typeof obj !== 'object') return;
    if (Array.isArray(obj)) {
      for (const item of obj) collectDeep(item);
      return;
    }
    if (Array.isArray(obj.labels)) {
      for (const lbl of obj.labels) {
        if (!lbl || typeof lbl !== 'object') continue;
        if (lbl.timestamps?.deleted && lbl.timestamps.deleted !== '1970-01-01T00:00:00.000Z') continue;
        const name = (lbl.name || '').trim();
        if (name && name.length <= 60) labelNames.add(name);
      }
    }
    for (const val of Object.values(obj)) {
      if (val && typeof val === 'object') collectDeep(val);
    }
  };

  for (const regex of patterns) {
    let match;
    while ((match = regex.exec(html)) !== null) {
      const payload = match[1];
      if (!payload || !/label/i.test(payload)) continue;
      try {
        collectDeep(JSON.parse(decodeJsStringLiteral(payload)));
      } catch {
        // Ignore malformed payload
      }
    }
  }

  // Fallback: scan decoded HTML for any "labels":[{...}] JSON array
  if (!labelNames.size) {
    const decoded = html.includes('\\x') || html.includes('\\u00') ? decodeJsStringLiteral(html) : html;
    const labelArrRe = /"labels"\s*:\s*\[/g;
    let am;
    while ((am = labelArrRe.exec(decoded)) !== null) {
      const bracketIdx = decoded.indexOf('[', am.index);
      if (bracketIdx === -1) continue;
      const arrJson = extractBalancedArrayJson(decoded, bracketIdx);
      if (!arrJson) continue;
      try {
        const arr = JSON.parse(arrJson);
        if (Array.isArray(arr)) {
          for (const lbl of arr) {
            if (!lbl || typeof lbl !== 'object') continue;
            if (lbl.timestamps?.deleted && lbl.timestamps.deleted !== '1970-01-01T00:00:00.000Z') continue;
            const name = (lbl.name || '').trim();
            if (name && name.length <= 60) labelNames.add(name);
          }
        }
      } catch {
        // Ignore
      }
    }
  }

  return Array.from(labelNames).sort((a, b) => a.localeCompare(b));
}

// Fast zero-tab fetch solely to grab the authoritative Google Keep label list from preloadUserInfo
async function fetchKeepLabelsOnly({ email = '' } = {}) {
  const candidates = email
    ? [buildKeepUrl({ email }), 'https://keep.google.com/u/0/']
    : ['https://keep.google.com/u/0/'];
  for (const url of candidates) {
    try {
      const resp = await fetch(url, { credentials: 'include', redirect: 'follow' });
      if (!resp.ok || (resp.url || '').includes('accounts.google.com')) continue;
      const html = await resp.text();
      const labels = extractLabelsFromHtml(html);
      if (labels.length) return labels;
    } catch {
      // Ignore
    }
  }
  return [];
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

async function waitForKeepNotesReady(tabId, activeLabelFilter = '', knownLabels = []) {
  for (let attempt = 0; attempt < 22; attempt++) {
    const res = await ensureScraperAndMessage(tabId, 'SCRAPE_KEEP_DOM', {
      scroll: false,
      activeLabelFilter,
      knownLabels,
    });
    if ((res?.notes?.length || 0) > 0) {
      await sleep(450);
      return true;
    }
    await sleep(350);
  }
  return false;
}

async function syncViaSilentBackgroundTab({ email = '', label = '', deep = false, knownLabels = [] } = {}) {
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

    await waitForKeepNotesReady(tempTab.id, label, knownLabels);

    const res = await ensureScraperAndMessage(tempTab.id, 'SCRAPE_KEEP_DOM', {
      scroll: true,
      includeArchive: !label,
      maxScrollSteps: 45,
      activeLabelFilter: label,
      knownLabels,
    });

    const notes = res?.notes || [];
    const labels = res?.labels || [];
    return {
      notes,
      labels,
      includesArchive: Boolean(res?.includesArchive),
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
  // Grab authoritative labels via zero-tab fetch so card label matching works in any language
  const preloadedLabels = await fetchKeepLabelsOnly({ email });
  const knownLabels = Array.from(
    new Set([...(latestKeep.labels || []), ...preloadedLabels])
  ).sort((a, b) => a.localeCompare(b));

  // Tier 1 (ZERO new tabs): Scrape an already-open keep.google.com #home tab if present
  // (only if we already synced archive once or tab fallback isn't allowed; preserve cached archived notes)
  if (!label && (!allowTabFallback || latestKeep.includesArchive)) {
    try {
      const keepTabs = await chrome.tabs.query({ url: 'https://keep.google.com/*' });
      const homeTab = keepTabs.find((t) => {
        const u = t.url || '';
        return !/#(?:archive|trash|bin|label|search|reminders)/i.test(u);
      });
      if (homeTab?.id) {
        const tabResult = await ensureScraperAndMessage(homeTab.id, 'SCRAPE_KEEP_DOM', {
          scroll: true,
          maxScrollSteps: 45,
          activeLabelFilter: '',
          knownLabels,
        });
        if (tabResult?.notes?.length) {
          const cachedArchived = (latestKeep.notes || []).filter((n) => n.archived);
          const mergedLabels = Array.from(
            new Set([...knownLabels, ...(tabResult.labels || [])])
          ).sort((a, b) => a.localeCompare(b));
          latestKeep = {
            notes: [...tabResult.notes, ...cachedArchived],
            labels: mergedLabels,
            includesArchive: Boolean(latestKeep.includesArchive || cachedArchived.length),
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

  // On background auto-refresh when we already have cached notes, don't pop open a tab —
  // just publish any updated labels + cached notes quietly.
  if (!allowTabFallback && latestKeep.notes.length) {
    if (knownLabels.length > (latestKeep.labels || []).length) {
      latestKeep = { ...latestKeep, labels: knownLabels };
      await saveCacheToStorage(latestKeep);
    }
    await broadcastToDashboards('KEEP_DATA', latestKeep);
    return latestKeep;
  }

  // Tier 2: Full DOM scrape (#home + #archive) in silent auto-closing background tab
  const silentRes = await syncViaSilentBackgroundTab({ email, label, deep, knownLabels });
  const mergedLabels = Array.from(
    new Set([...knownLabels, ...(silentRes.labels || [])])
  ).sort((a, b) => a.localeCompare(b));

  latestKeep = {
    notes: silentRes.notes || [],
    labels: mergedLabels,
    includesArchive: Boolean(silentRes.includesArchive),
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

    await waitForKeepNotesReady(tempTab.id, label, latestKeep.labels || []);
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
      maxScrollSteps: 45,
      activeLabelFilter: label,
      knownLabels: latestKeep.labels || [],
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
