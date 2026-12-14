// Content script on keep.google.com — resilient semantic + class-based note scraper

(() => {
  if (window.__wrendashKeepScraperLoaded) return;
  window.__wrendashKeepScraperLoaded = true;

  function detectTintFromBg(el) {
    const candidates = [el, el.firstElementChild, el.querySelector('[style*="background"]')].filter(Boolean);
    for (const node of candidates) {
      const bg = getComputedStyle(node).backgroundColor || '';
      const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      if (!m) continue;
      const r = Number(m[1]);
      const g = Number(m[2]);
      const b = Number(m[3]);
      // Skip neutral white / dark grey backgrounds
      const spread = Math.max(r, g, b) - Math.min(r, g, b);
      if (spread < 18) continue;
      if (r >= g && r >= b) {
        if (g > b + 25) return 'amber'; // yellow / orange / peach / brown
        return 'rose'; // red / coral / blossom
      }
      if (g >= r && g >= b) return 'teal'; // sage / mint / green / teal
      if (b > r + 20 && r > g + 10) return 'purple'; // dusk / purple
      if (b >= r && b >= g) return 'blue'; // fog / storm / blue
    }
    return 'default';
  }

  function findNoteCards() {
    const cardSet = new Set();

    // 1. Known Google Keep card classes
    document.querySelectorAll('.IZ65Hb-n0tgWb, [role="listitem"].IZ65Hb-TBnied').forEach((el) => {
      if (el.offsetHeight > 30 && !el.closest('[role="dialog"]')) {
        cardSet.add(el);
      }
    });

    // 2. Semantic fallback: walk up from Pin/Unpin buttons inside note cards
    if (!cardSet.size) {
      const pinBtns = document.querySelectorAll('[aria-label="Pin note"], [aria-label="Unpin note"]');
      pinBtns.forEach((btn) => {
        if (btn.closest('[role="dialog"]')) return;
        let cur = btn.parentElement;
        let best = null;
        for (let depth = 0; cur && depth < 7; depth++) {
          // Skip the top "Take a note..." composer bar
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

    // Filter out any element that contains another already-matched card (avoid grid wrappers)
    const arr = Array.from(cardSet);
    return arr.filter((el) => !arr.some((other) => other !== el && el.contains(other)));
  }

  function extractTitleAndBody(card, hasChecklist) {
    // Try direct Keep classes / aria labels first
    const titleEl = card.querySelector('.r4nke-YPqjbf, [aria-label="Title"]');
    const bodyEl = card.querySelector('.h1U9Be-YPqjbf, [aria-label="Note"]');
    let title = (titleEl?.innerText || '').trim();
    let body = (bodyEl?.innerText || '').trim();
    if (title || body) return { title, body };

    // Semantic fallback: collect visible text blocks inside card excluding toolbar/buttons/checkbox rows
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
      // Skip wrapper nodes that contain child candidates
      if (node.querySelector('[contenteditable], [dir="auto"]')) return;
      const txt = (node.innerText || '').trim();
      if (!txt || seenText.has(txt)) return;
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

  function scrapeKeepNotes() {
    const cards = findNoteCards();
    const notes = [];
    const seen = new Set();

    cards.forEach((card, idx) => {
      // Skip the "Take a note..." composer if matched
      const fullText = (card.innerText || '').trim();
      if (!fullText || /^Take a note/i.test(fullText)) return;

      const listItems = [];
      const seenItems = new Set();
      card.querySelectorAll('[role="checkbox"]').forEach((cb) => {
        // Ignore the card-level "Select note" checkbox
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

      const { title, body } = extractTitleAndBody(card, listItems.length > 0);
      if (!title && !body && !listItems.length) return;

      const key = `${title}::${body.slice(0, 60)}::${listItems.map((i) => i.text).join('|').slice(0, 60)}`;
      if (seen.has(key)) return;
      seen.add(key);

      // Extract label pills if present
      const labels = [];
      card.querySelectorAll('[aria-label^="Remove label "]').forEach((rm) => {
        const lbl = (rm.getAttribute('aria-label') || '').replace(/^Remove label\s+/i, '').trim();
        if (lbl && !labels.includes(lbl)) labels.push(lbl);
      });

      const pinned = Boolean(card.querySelector('[aria-label="Unpin note"]'));

      notes.push({
        id: `dom-keep-${idx}`,
        title,
        body: listItems.length ? '' : body,
        checklist: listItems.length ? listItems : null,
        pinned,
        tint: detectTintFromBg(card),
        labels,
      });
    });

    // Sort pinned notes first while preserving Keep's order within each group
    notes.sort((a, b) => (a.pinned !== b.pinned ? (a.pinned ? -1 : 1) : 0));
    return notes.slice(0, 40);
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'SCRAPE_KEEP_DOM') {
      sendResponse({ notes: scrapeKeepNotes() });
    }
  });
})();
