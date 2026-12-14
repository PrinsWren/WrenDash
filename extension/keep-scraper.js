// Content script on keep.google.com — resilient DOM scraper, label reader, note opener & note creator

(() => {
  function isContextValid() {
    try {
      return Boolean(chrome?.runtime?.id);
    } catch {
      return false;
    }
  }

  if (!isContextValid()) return;
  if (window.__wrendashKeepScraperInstanceId === chrome.runtime.id) return;
  window.__wrendashKeepScraperInstanceId = chrome.runtime.id;

  const RESERVED_NAV_ITEMS = new Set([
    'notes',
    'reminders',
    'edit labels',
    'archive',
    'trash',
    'bin',
    'keep',
    'main menu',
  ]);

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function detectTintFromBg(el) {
    const candidates = [el, el.firstElementChild, el.querySelector('[style*="background"]')].filter(Boolean);
    for (const node of candidates) {
      const bg = getComputedStyle(node).backgroundColor || '';
      const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      if (!m) continue;
      const r = Number(m[1]);
      const g = Number(m[2]);
      const b = Number(m[3]);
      const spread = Math.max(r, g, b) - Math.min(r, g, b);
      if (spread < 18) continue;
      if (r >= g && r >= b) {
        if (g > b + 25) return 'amber';
        return 'rose';
      }
      if (g >= r && g >= b) return 'teal';
      if (b > r + 20 && r > g + 10) return 'purple';
      if (b >= r && b >= g) return 'blue';
    }
    return 'default';
  }

  function scrapeSidebarLabels() {
    const labels = new Set();

    // 1. Direct #label/ links in Keep's navigation drawer
    document.querySelectorAll('a[href*="#label/"]').forEach((a) => {
      const txt = (a.innerText || '').trim();
      if (txt && !RESERVED_NAV_ITEMS.has(txt.toLowerCase())) {
        labels.add(txt);
        return;
      }
      const m = (a.getAttribute('href') || '').match(/#label\/([^/?#]+)/i);
      if (m) {
        try {
          const decoded = decodeURIComponent(m[1]).trim();
          if (decoded) labels.add(decoded);
        } catch {
          // ignore
        }
      }
    });

    // 2. Fallback: sidebar menuitem / tab labels inside navigation drawer
    const navRoot = document.querySelector('[role="navigation"], aside');
    if (navRoot) {
      navRoot.querySelectorAll('[role="menuitem"], [role="tab"], [role="button"]').forEach((item) => {
        const txt = (item.innerText || '').trim();
        if (!txt || txt.includes('\n') || txt.length > 48) return;
        if (RESERVED_NAV_ITEMS.has(txt.toLowerCase())) return;
        // Skip icon-only or utility buttons
        if (/^(open|close|search|refresh|settings|list view|grid view)/i.test(txt)) return;
        labels.add(txt);
      });
    }

    return Array.from(labels).sort((a, b) => a.localeCompare(b));
  }

  function findNoteCards() {
    const cardSet = new Set();

    document.querySelectorAll('.IZ65Hb-n0tgWb, [role="listitem"].IZ65Hb-TBnied').forEach((el) => {
      if (el.offsetHeight > 30 && !el.closest('[role="dialog"]')) {
        cardSet.add(el);
      }
    });

    if (!cardSet.size) {
      const pinBtns = document.querySelectorAll('[aria-label="Pin note"], [aria-label="Unpin note"]');
      pinBtns.forEach((btn) => {
        if (btn.closest('[role="dialog"]')) return;
        let cur = btn.parentElement;
        let best = null;
        for (let depth = 0; cur && depth < 7; depth++) {
          const hasClose = Boolean(cur.querySelector('[aria-label="Close"]'));
          const hasNoteToolbar = Boolean(
            cur.querySelector('[aria-label="Archive"], [aria-label="More"], [aria-label="Remind me"]')
          );
          if (hasNoteToolbar && !hasClose) {
            best = cur;
            if (cur.getAttribute('role') === 'listitem') break;
          }
          cur = cur.parentElement;
        }
        if (best && best.offsetHeight > 30) cardSet.add(best);
      });
    }

    const arr = Array.from(cardSet);
    return arr.filter((el) => !arr.some((other) => other !== el && el.contains(other)));
  }

  function extractTitleAndBody(card, hasChecklist, knownLabelSetLower) {
    const titleEl = card.querySelector('.r4nke-YPqjbf, [aria-label="Title"]');
    const bodyEl = card.querySelector('.h1U9Be-YPqjbf, [aria-label="Note"]');
    let title = (titleEl?.innerText || '').trim();
    let body = (bodyEl?.innerText || '').trim();
    if (title || body) return { title, body };

    const blocks = [];
    const seenText = new Set();
    const textNodes = card.querySelectorAll('[contenteditable], [dir="auto"], [dir="ltr"]');
    textNodes.forEach((node) => {
      if (
        node.closest('[role="toolbar"]') ||
        node.closest('[role="button"]') ||
        node.closest('button') ||
        node.closest('[role="checkbox"]') ||
        (hasChecklist && node.closest('[role="listitem"]')?.querySelector('[role="checkbox"]'))
      ) {
        return;
      }
      if (node.querySelector('[contenteditable], [dir="auto"]')) return;
      const txt = (node.innerText || '').trim();
      if (!txt || seenText.has(txt)) return;
      if (knownLabelSetLower.has(txt.toLowerCase()) && txt.length < 40) return;
      seenText.add(txt);
      const weight = parseInt(getComputedStyle(node).fontWeight, 10) || 400;
      blocks.push({ txt, weight });
    });

    if (blocks.length === 1) {
      if (blocks[0].weight >= 500 || blocks[0].txt.length < 70) {
        title = blocks[0].txt;
      } else {
        body = blocks[0].txt;
      }
    } else if (blocks.length >= 2) {
      title = blocks[0].txt;
      body = blocks
        .slice(1)
        .map((b) => b.txt)
        .join('\n')
        .trim();
    }
    return { title, body };
  }

  function extractCardLabels(card, sidebarLabels, activeLabelFilter) {
    const found = new Set();
    if (activeLabelFilter) found.add(activeLabelFilter);

    // 1. Explicit "Remove label <name>" buttons inside the card
    card.querySelectorAll('[aria-label^="Remove label "]').forEach((rm) => {
      const lbl = (rm.getAttribute('aria-label') || '').replace(/^Remove label\s+/i, '').trim();
      if (lbl) found.add(lbl);
    });

    // 2. Match known sidebar labels against chip elements inside the card
    if (sidebarLabels.length) {
      const lowerToCanonical = new Map(sidebarLabels.map((l) => [l.toLowerCase(), l]));
      card.querySelectorAll('[role="button"], .Q0hgme-LgbsSe, span').forEach((el) => {
        if (el.closest('[role="toolbar"]') || el.closest('[contenteditable]')) return;
        if (el.children.length > 2) return;
        const txt = (el.innerText || '').trim();
        if (!txt || txt.length > 48) return;
        const canonical = lowerToCanonical.get(txt.toLowerCase());
        if (canonical) found.add(canonical);
      });
    }

    return Array.from(found);
  }

  function extractKeepIdFromCard(card) {
    const direct = card.getAttribute('data-id') || card.querySelector('[data-id]')?.getAttribute('data-id');
    if (direct && /^[A-Za-z0-9._-]{8,}$/.test(direct)) return direct;
    const link = card.querySelector('a[href*="#NOTE/"], a[href*="#LIST/"]');
    const m = (link?.getAttribute('href') || '').match(/#(?:NOTE|LIST)\/([^/?#]+)/i);
    return m ? m[1] : null;
  }

  function parseCardToNote(card, idx, sidebarLabels, knownLabelSetLower, activeLabelFilter) {
    const fullText = (card.innerText || '').trim();
    if (!fullText || /^Take a note/i.test(fullText)) return null;

    const listItems = [];
    const seenItems = new Set();
    card.querySelectorAll('[role="checkbox"]').forEach((cb) => {
      const cbLabel = (cb.getAttribute('aria-label') || '').toLowerCase();
      if (cbLabel.includes('select note')) return;

      const row = cb.closest('[role="listitem"]') || cb.parentElement;
      const text = (row?.innerText || '').trim();
      if (!text || seenItems.has(text)) return;
      seenItems.add(text);
      listItems.push({
        text,
        checked: cb.getAttribute('aria-checked') === 'true',
        nested: false,
      });
    });

    const { title, body } = extractTitleAndBody(card, listItems.length > 0, knownLabelSetLower);
    if (!title && !body && !listItems.length) return null;

    const labels = extractCardLabels(card, sidebarLabels, activeLabelFilter);
    const keepId = extractKeepIdFromCard(card);
    const pinned = Boolean(card.querySelector('[aria-label="Unpin note"]'));

    return {
      id: keepId || `dom-keep-${idx}`,
      keepId: keepId || null,
      title,
      body: listItems.length ? '' : body,
      checklist: listItems.length ? listItems : null,
      pinned,
      tint: detectTintFromBg(card),
      labels,
    };
  }

  function noteDedupeKey(n) {
    const bodySig = n.checklist
      ? n.checklist.map((i) => i.text).join('|').slice(0, 80)
      : (n.body || '').slice(0, 80);
    return `${(n.title || '').toLowerCase()}::${bodySig.toLowerCase()}`;
  }

  function scrapeVisibleKeepNotes(activeLabelFilter = '') {
    const sidebarLabels = scrapeSidebarLabels();
    const knownLabelSetLower = new Set(sidebarLabels.map((l) => l.toLowerCase()));
    const cards = findNoteCards();
    const notes = [];
    const seen = new Set();

    cards.forEach((card, idx) => {
      const note = parseCardToNote(card, idx, sidebarLabels, knownLabelSetLower, activeLabelFilter);
      if (!note) return;
      const key = noteDedupeKey(note);
      if (seen.has(key)) return;
      seen.add(key);
      notes.push(note);
    });

    return { notes, labels: sidebarLabels };
  }

  async function scrapeKeepNotesWithScroll({ maxScrollSteps = 8, activeLabelFilter = '' } = {}) {
    const sidebarLabels = scrapeSidebarLabels();
    const knownLabelSetLower = new Set(sidebarLabels.map((l) => l.toLowerCase()));
    const allLabels = new Set(sidebarLabels);
    const notesByKey = new Map();

    const collectPass = () => {
      let added = 0;
      const cards = findNoteCards();
      cards.forEach((card) => {
        const note = parseCardToNote(card, notesByKey.size, sidebarLabels, knownLabelSetLower, activeLabelFilter);
        if (!note) return;
        const key = noteDedupeKey(note);
        if (!notesByKey.has(key)) {
          notesByKey.set(key, note);
          added++;
        } else {
          // Merge any newly discovered labels or keepId
          const prev = notesByKey.get(key);
          if (!prev.keepId && note.keepId) prev.keepId = note.keepId;
          for (const lbl of note.labels || []) {
            if (!prev.labels.includes(lbl)) prev.labels.push(lbl);
          }
        }
        for (const lbl of note.labels || []) allLabels.add(lbl);
      });
      return added;
    };

    const prevScrollY = window.scrollY;
    window.scrollTo(0, 0);
    await sleep(120);
    collectPass();

    let stagnantSteps = 0;
    let reachedEnd = false;
    for (let step = 0; step < maxScrollSteps; step++) {
      const beforeY = window.scrollY;
      window.scrollBy(0, Math.max(520, Math.round(window.innerHeight * 0.9)));
      await sleep(220);
      const added = collectPass();
      const afterY = window.scrollY;
      if (added === 0 && afterY === beforeY) {
        stagnantSteps++;
        if (stagnantSteps >= 2) {
          reachedEnd = true;
          break;
        }
      } else {
        stagnantSteps = 0;
      }
    }

    // Restore user's scroll position if this was an already-open Keep tab
    window.scrollTo(0, prevScrollY);

    const notes = Array.from(notesByKey.values());
    notes.sort((a, b) => (a.pinned !== b.pinned ? (a.pinned ? -1 : 1) : 0));

    return {
      notes,
      labels: Array.from(allLabels).sort((a, b) => a.localeCompare(b)),
      hasMore: !reachedEnd && notes.length >= 15,
    };
  }

  async function openSpecificNoteInDom({ title = '', snippet = '' } = {}) {
    const targetTitle = title.trim().toLowerCase();
    const targetSnippet = snippet.trim().toLowerCase().slice(0, 50);
    const sidebarLabels = scrapeSidebarLabels();
    const knownLabelSetLower = new Set(sidebarLabels.map((l) => l.toLowerCase()));

    for (let attempt = 0; attempt < 12; attempt++) {
      const cards = findNoteCards();
      let bestCard = null;
      let bestScore = 0;

      for (const card of cards) {
        const parsed = parseCardToNote(card, 0, sidebarLabels, knownLabelSetLower, '');
        if (!parsed) continue;
        const pTitle = (parsed.title || '').trim().toLowerCase();
        const pBody = (
          parsed.checklist ? parsed.checklist.map((i) => i.text).join(' ') : parsed.body || ''
        )
          .trim()
          .toLowerCase();

        let score = 0;
        if (targetTitle && pTitle === targetTitle) score += 10;
        else if (targetTitle && pTitle.includes(targetTitle)) score += 5;
        if (targetSnippet && pBody.includes(targetSnippet)) score += 8;
        if (score > bestScore) {
          bestScore = score;
          bestCard = card;
        }
      }

      if (bestCard) {
        const clickTarget =
          bestCard.querySelector('.r4nke-YPqjbf, .h1U9Be-YPqjbf, [contenteditable]') || bestCard;
        clickTarget.scrollIntoView({ block: 'center' });
        clickTarget.click();
        return { opened: true };
      }

      await sleep(300);
    }
    return { opened: false };
  }

  function insertTextIntoEditable(el, text) {
    el.focus();
    const sel = window.getSelection();
    if (sel) {
      const range = document.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    const ok = document.execCommand('insertText', false, text);
    if (!ok) {
      el.textContent = text;
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text }));
    }
  }

  async function createKeepNoteInDom({ title = '', body = '', checklist = false } = {}) {
    // 1. Find & click the "Take a note..." composer bar
    let trigger =
      document.querySelector('[aria-label="Take a note…"]') ||
      document.querySelector('[aria-label="Take a note..."]') ||
      document.querySelector('[placeholder*="Take a note"]');

    if (!trigger) {
      trigger = Array.from(document.querySelectorAll('[contenteditable="true"], [role="textbox"], div')).find((el) => {
        const t = (el.innerText || '').trim();
        return /^Take a note/i.test(t) && t.length < 25 && el.offsetHeight > 14 && el.offsetHeight < 80;
      });
    }

    if (!trigger) {
      return { ok: false, error: 'Could not locate Google Keep note composer.' };
    }

    if (checklist) {
      const newListBtn = document.querySelector('[aria-label="New list"]');
      if (newListBtn) {
        newListBtn.click();
      } else {
        trigger.click();
      }
    } else {
      trigger.click();
    }

    await sleep(350);

    // 2. Locate expanded composer container (contains the Close button)
    const closeBtn =
      Array.from(document.querySelectorAll('[role="button"], button')).find(
        (b) => (b.innerText || '').trim().toLowerCase() === 'close' && b.offsetParent !== null
      ) || document.querySelector('[aria-label="Close"]');

    const composerRoot =
      closeBtn?.closest('.IZ65Hb-TBnied, .IZ65Hb-n0tgWb, [role="region"], form') ||
      closeBtn?.parentElement?.parentElement?.parentElement ||
      document.body;

    // 3. Fill Title
    if (title.trim()) {
      const titleInput =
        composerRoot.querySelector('[aria-label="Title"][contenteditable="true"]') ||
        composerRoot.querySelector('.r4nke-YPqjbf[contenteditable="true"]') ||
        document.querySelector('[aria-label="Title"][contenteditable="true"]');
      if (titleInput) {
        insertTextIntoEditable(titleInput, title.trim());
        await sleep(120);
      }
    }

    // 4. Fill Body or Checklist items
    if (body.trim()) {
      if (checklist) {
        const lines = body
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean);
        for (let i = 0; i < lines.length; i++) {
          const itemInput =
            composerRoot.querySelector('[aria-label="List item"][contenteditable="true"]:last-of-type') ||
            Array.from(composerRoot.querySelectorAll('[aria-label="List item"][contenteditable="true"]')).pop() ||
            composerRoot.querySelector('[aria-label="Take a note…"][contenteditable="true"]');
          if (!itemInput) break;
          insertTextIntoEditable(itemInput, lines[i]);
          if (i < lines.length - 1) {
            itemInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
            itemInput.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
            await sleep(160);
          }
        }
      } else {
        const bodyInput =
          composerRoot.querySelector('[aria-label="Take a note…"][contenteditable="true"]') ||
          composerRoot.querySelector('[aria-label="Take a note..."][contenteditable="true"]') ||
          composerRoot.querySelector('.h1U9Be-YPqjbf[contenteditable="true"]') ||
          Array.from(composerRoot.querySelectorAll('[contenteditable="true"]')).pop();
        if (bodyInput) {
          insertTextIntoEditable(bodyInput, body.trim());
          await sleep(120);
        }
      }
    }

    // 5. Click Close so Google Keep persists the note
    const finalClose =
      Array.from(document.querySelectorAll('[role="button"], button')).find(
        (b) => (b.innerText || '').trim().toLowerCase() === 'close' && b.offsetParent !== null
      ) || closeBtn;
    if (finalClose) {
      finalClose.click();
    }

    // Wait for Keep's save RPC & card render
    await sleep(1300);
    return { ok: true };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!isContextValid() || !msg?.type) return;

    if (msg.type === 'SCRAPE_KEEP_DOM') {
      const opts = msg.payload || {};
      if (opts.scroll) {
        scrapeKeepNotesWithScroll({
          maxScrollSteps: opts.maxScrollSteps || 8,
          activeLabelFilter: opts.activeLabelFilter || '',
        }).then((res) => sendResponse(res));
        return true;
      }
      sendResponse(scrapeVisibleKeepNotes(opts.activeLabelFilter || ''));
      return;
    }

    if (msg.type === 'OPEN_KEEP_NOTE_DOM') {
      openSpecificNoteInDom(msg.payload || {}).then((res) => sendResponse(res));
      return true;
    }

    if (msg.type === 'CREATE_KEEP_NOTE_DOM') {
      createKeepNoteInDom(msg.payload || {}).then((res) => sendResponse(res));
      return true;
    }
  });
})();
