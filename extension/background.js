// Daily Hub Companion Extension v1.4.0 — Background Google Keep Sync
// - Auto-injects dashboard-bridge.js into already-open dashboard tabs on install/reload (no refresh needed).
// - Scrapes full note list (with true scroll container + lazy pagination), multilingual labels, direct note opening, and creating new Keep notes.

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

let latestKeep = { notes: [], labels: [], hasMore: false, sourceMode: 'background-fetch', updatedAt: null };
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

function buildKeepUrl({ email = '', hash = '' } = {}) {
  const base = email
    ? `https://keep.google.com/?authuser=${encodeURIComponent(email)}`
    : 'https://keep.google.com/u/0/';
  return hash ? `${base}${hash}` : base;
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
      maxScrollSteps: deep ? 32 : 12,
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

async function runSyncKeep({ email = '', label = '', deep = false } = {}) {
  // Tier 1: If user already has keep.google.com open on the home view (and no specific label/deep request), scrape it directly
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
          latestKeep = {
            notes: tabResult.notes,
            labels: tabResult.labels || latestKeep.labels || [],
            hasMore: tabResult.reachedEnd === true ? false : true,
            reachedEnd: Boolean(tabResult.reachedEnd),
            activeLabel: '',
            sourceMode: 'open-tab',
            error: null,
            updatedAt: Date.now(),
          };
          await broadcastToDashboards('KEEP_DATA', latestKeep);
          return latestKeep;
        }
      }
    } catch {
      // Fall through to silent background tab
    }
  }

  // Tier 2: Silent inactive background tab (captures full scrolled list + sidebar labels cleanly)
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
  await broadcastToDashboards('KEEP_DATA', latestKeep);
  return latestKeep;
}

let inFlightKey = '';

function syncKeepBackground(opts = {}) {
  const key = `${opts.label || ''}::${Boolean(opts.deep)}::${opts.email || ''}`;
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

  // Open Keep filtered to the note's title/snippet and auto-click the matching note card so it opens directly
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

    // Re-scrape immediately so WrenDash updates with the freshly saved note
    const scraped = await ensureScraperAndMessage(tempTab.id, 'SCRAPE_KEEP_DOM', {
      scroll: true,
      maxScrollSteps: 8,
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
        activeLabel: label || '',
        sourceMode: 'silent-tab',
        error: null,
        updatedAt: Date.now(),
      };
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
    sendResponse({ ok: true });
    if (latestKeep.notes.length) {
      broadcastToDashboards('KEEP_DATA', latestKeep);
    }
    return;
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
