// Daily Hub Companion Extension v1.2.0 — Background Google Keep Sync
// 1. Auto-injects dashboard-bridge.js into already-open dashboard tabs on install/reload (no refresh needed).
// 2. Syncs Keep via: open Keep tab -> fast HTML preload fetch -> silent auto-closing background tab scrape.

const DASHBOARD_PATTERNS = ['https://*.github.io/*', 'http://localhost/*', 'http://127.0.0.1/*'];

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
};

let latestKeep = { notes: [], sourceMode: 'background-fetch', updatedAt: null };
let inFlightSync = null;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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

function decodeJsQuotedString(raw) {
  return raw.replace(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|['"\\bfnrtv])/g, (_, esc) => {
    if (esc.startsWith('x')) return String.fromCharCode(parseInt(esc.slice(1), 16));
    if (esc.startsWith('u')) return String.fromCharCode(parseInt(esc.slice(1), 16));
    const map = { "'": "'", '"': '"', '\\': '\\', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };
    return map[esc] ?? esc;
  });
}

function parseKeepPreloadHtml(html) {
  const chunks = [];
  const patterns = [
    /loadChunk\(JSON\.parse\('((?:[^'\\]|\\.)*)'\)/g,
    /loadChunk\(JSON\.parse\("((?:[^"\\]|\\.)*)"\)/g,
  ];
  for (const regex of patterns) {
    let match;
    while ((match = regex.exec(html)) !== null) {
      try {
        const parsed = JSON.parse(decodeJsQuotedString(match[1]));
        if (Array.isArray(parsed)) chunks.push(...parsed);
      } catch {
        // Skip malformed chunk
      }
    }
  }
  if (!chunks.length) return [];

  const childrenByParent = new Map();
  for (const node of chunks) {
    if (!node || typeof node !== 'object' || !node.id) continue;
    if (node.parentId) {
      if (!childrenByParent.has(node.parentId)) childrenByParent.set(node.parentId, []);
      childrenByParent.get(node.parentId).push(node);
    }
  }

  const notes = [];
  for (const node of chunks) {
    if (!node || typeof node !== 'object' || node.parentId !== 'root') continue;
    if (node.isArchived) continue;
    if (node.timestamps?.trashed && node.timestamps.trashed !== '1970-01-01T00:00:00.000Z') continue;

    const children = (childrenByParent.get(node.id) || []).sort(
      (a, b) => Number(b.sortValue || 0) - Number(a.sortValue || 0)
    );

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
    }

    const title = (node.title || '').trim();
    if (!title && !bodyText && !(checklist && checklist.length)) continue;

    notes.push({
      id: node.id,
      title,
      body: bodyText,
      checklist: checklist && checklist.length ? checklist : null,
      pinned: Boolean(node.isPinned),
      tint: KEEP_COLOR_MAP[node.color] || 'default',
      labels: [],
      sortValue: Number(node.sortValue || 0),
    });
  }

  notes.sort((a, b) => (a.pinned !== b.pinned ? (a.pinned ? -1 : 1) : b.sortValue - a.sortValue));
  return notes.slice(0, 40);
}

async function scrapeTabById(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['keep-scraper.js'],
    });
  } catch {
    // Content script may already be active
  }
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, { type: 'SCRAPE_KEEP_DOM' }, (res) => {
      resolve(chrome.runtime.lastError ? null : res || null);
    });
  });
}

function waitForTabComplete(tabId, timeoutMs = 10000) {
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

    chrome.tabs.get(tabId).then((tab) => {
      if (tab?.status === 'complete') done(tab);
    }).catch(() => {});
  });
}

async function syncViaSilentBackgroundTab(keepUrl) {
  let tempTab = null;
  try {
    tempTab = await chrome.tabs.create({ url: keepUrl, active: false });
    if (!tempTab?.id) return { notes: [], error: 'Could not open background Keep sync tab.' };

    const loaded = await waitForTabComplete(tempTab.id, 12000);
    const finalUrl = loaded?.url || '';
    if (finalUrl.includes('accounts.google.com')) {
      return {
        notes: [],
        error: 'Not signed in to Google Keep in this browser. Sign in to keep.google.com once, then retry.',
      };
    }

    // Poll until Keep finishes hydrating notes into the DOM (up to ~7 seconds)
    let bestNotes = [];
    for (let attempt = 0; attempt < 18; attempt++) {
      const res = await scrapeTabById(tempTab.id);
      const count = res?.notes?.length || 0;
      if (count > 0) {
        bestNotes = res.notes;
        // Wait one extra tick so any remaining initial note cards finish rendering
        await sleep(500);
        const second = await scrapeTabById(tempTab.id);
        if ((second?.notes?.length || 0) >= bestNotes.length) {
          bestNotes = second.notes;
        }
        break;
      }
      await sleep(400);
    }

    return {
      notes: bestNotes,
      error: bestNotes.length
        ? null
        : 'Keep loaded but no active notes were detected (make sure you are signed into the right Google account on keep.google.com).',
    };
  } catch (err) {
    return { notes: [], error: `Background Keep sync failed: ${err.message}` };
  } finally {
    if (tempTab?.id) {
      chrome.tabs.remove(tempTab.id).catch(() => {});
    }
  }
}

async function runSyncKeep(email = '') {
  const keepUrl = email
    ? `https://keep.google.com/?authuser=${encodeURIComponent(email)}`
    : 'https://keep.google.com/u/0/';

  // Tier 1: If user already has keep.google.com open, scrape it instantly
  try {
    const keepTabs = await chrome.tabs.query({ url: 'https://keep.google.com/*' });
    if (keepTabs.length > 0 && keepTabs[0].id) {
      const tabResult = await scrapeTabById(keepTabs[0].id);
      if (tabResult?.notes?.length) {
        latestKeep = { notes: tabResult.notes, sourceMode: 'open-tab', error: null, updatedAt: Date.now() };
        await broadcastToDashboards('KEEP_DATA', latestKeep);
        return latestKeep;
      }
    }
  } catch {
    // Continue to Tier 2
  }

  // Tier 2: Fast HTML preload fetch (zero tab creation if Google includes loadChunk in HTML)
  try {
    const resp = await fetch(keepUrl, {
      credentials: 'include',
      redirect: 'follow',
    });

    if (resp.url.includes('accounts.google.com')) {
      latestKeep = {
        notes: [],
        sourceMode: 'background-fetch',
        error: 'Not signed in to Google Keep in this browser. Sign in to keep.google.com once, then retry.',
        updatedAt: Date.now(),
      };
      await broadcastToDashboards('KEEP_DATA', latestKeep);
      return latestKeep;
    }

    const html = await resp.text();
    const preloadNotes = parseKeepPreloadHtml(html);
    if (preloadNotes.length > 0) {
      latestKeep = {
        notes: preloadNotes,
        sourceMode: 'background-fetch',
        error: null,
        updatedAt: Date.now(),
      };
      await broadcastToDashboards('KEEP_DATA', latestKeep);
      return latestKeep;
    }
  } catch {
    // Fall through to Tier 3 silent background tab sync
  }

  // Tier 3: Silent inactive background tab scrape (handles dynamic JS/IndexedDB Keep rendering)
  const silentRes = await syncViaSilentBackgroundTab(keepUrl);
  latestKeep = {
    notes: silentRes.notes || [],
    sourceMode: 'silent-tab',
    error: silentRes.error || null,
    updatedAt: Date.now(),
  };
  await broadcastToDashboards('KEEP_DATA', latestKeep);
  return latestKeep;
}

function syncKeepBackground(email = '') {
  if (!inFlightSync) {
    inFlightSync = runSyncKeep(email).finally(() => {
      inFlightSync = null;
    });
  }
  return inFlightSync;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || !msg.type) return;

  if (msg.type === 'DASHBOARD_HELLO') {
    sendResponse({ ok: true });
    if (latestKeep.notes.length) {
      broadcastToDashboards('KEEP_DATA', latestKeep);
    }
    return;
  }

  if (msg.type === 'SYNC_KEEP') {
    const email = msg.payload?.email || '';
    syncKeepBackground(email).then((data) => {
      sendResponse({ replyType: 'KEEP_DATA', payload: data });
    });
    return true;
  }
});
