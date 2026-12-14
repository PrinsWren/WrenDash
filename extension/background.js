// Daily Hub Companion Extension — Background Google Keep Sync (No Keep tab required)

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

async function broadcastToDashboards(pushType, payload) {
  try {
    const tabs = await chrome.tabs.query({
      url: ['https://*.github.io/*', 'http://localhost/*', 'http://127.0.0.1/*'],
    });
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

function decodeJsSingleQuotedString(raw) {
  return raw.replace(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|['"\\bfnrtv])/g, (_, esc) => {
    if (esc.startsWith('x')) return String.fromCharCode(parseInt(esc.slice(1), 16));
    if (esc.startsWith('u')) return String.fromCharCode(parseInt(esc.slice(1), 16));
    const map = { "'": "'", '"': '"', '\\': '\\', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };
    return map[esc] ?? esc;
  });
}

function parseKeepPreloadHtml(html) {
  const chunks = [];
  const regex = /loadChunk\(JSON\.parse\('((?:[^'\\]|\\.)*)'\)/g;
  let match;
  while ((match = regex.exec(html)) !== null) {
    try {
      const parsed = JSON.parse(decodeJsSingleQuotedString(match[1]));
      if (Array.isArray(parsed)) chunks.push(...parsed);
    } catch {
      // Skip malformed chunk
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
  return notes.slice(0, 30);
}

async function syncKeepBackground() {
  try {
    const keepTabs = await chrome.tabs.query({ url: 'https://keep.google.com/*' });
    if (keepTabs.length > 0 && keepTabs[0].id) {
      const tabResult = await new Promise((resolve) => {
        chrome.tabs.sendMessage(keepTabs[0].id, { type: 'SCRAPE_KEEP_DOM' }, (res) => {
          resolve(chrome.runtime.lastError ? null : res || null);
        });
      });
      if (tabResult?.notes?.length) {
        latestKeep = { notes: tabResult.notes, sourceMode: 'open-tab', updatedAt: Date.now() };
        await broadcastToDashboards('KEEP_DATA', latestKeep);
        return latestKeep;
      }
    }
  } catch {
    // Fall through to background fetch
  }

  try {
    const resp = await fetch('https://keep.google.com/u/0/', {
      credentials: 'include',
      redirect: 'follow',
    });

    if (resp.url.includes('accounts.google.com')) {
      latestKeep = {
        notes: [],
        sourceMode: 'background-fetch',
        error: 'Not signed in to Google in this browser. Sign in to keep.google.com once, then retry.',
        updatedAt: Date.now(),
      };
      await broadcastToDashboards('KEEP_DATA', latestKeep);
      return latestKeep;
    }

    const html = await resp.text();
    const notes = parseKeepPreloadHtml(html);

    latestKeep = {
      notes,
      sourceMode: 'background-fetch',
      error: notes.length ? null : 'Signed in, but Keep HTML returned 0 notes.',
      updatedAt: Date.now(),
    };
    await broadcastToDashboards('KEEP_DATA', latestKeep);
    return latestKeep;
  } catch (err) {
    latestKeep = {
      notes: [],
      sourceMode: 'background-fetch',
      error: `Background Keep fetch failed: ${err.message}`,
      updatedAt: Date.now(),
    };
    await broadcastToDashboards('KEEP_DATA', latestKeep);
    return latestKeep;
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
    syncKeepBackground().then((data) => {
      sendResponse({ replyType: 'KEEP_DATA', payload: data });
    });
    return true;
  }
});
