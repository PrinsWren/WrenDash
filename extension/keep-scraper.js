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
    // English
    'notes',
    'reminders',
    'edit labels',
    'labels',
    'libellés',
    'etiquetas',
    'new note',
    'nieuwe notitie',
    'new list',
    'nieuwe lijst',
    'archive',
    'trash',
    'bin',
    'keep',
    'main menu',
    'help',
    'help & feedback',
    'send feedback',
    'settings',
    'keyboard shortcuts',
    'open-source licenses',
    'app downloads',
    'enable dark theme',
    'disable dark theme',
    'dark theme',
    'list view',
    'grid view',
    'refresh',
    'search',
    // Dutch (Nederlands)
    'notities',
    'herinneringen',
    'labels bewerken',
    'archief',
    'prullenbak',
    'hoofdmenu',
    'hulp',
    'feedback sturen',
    'instellingen',
    'sneltoetsen',
    'donker thema',
    'donker thema inschakelen',
    'donker thema uitschakelen',
    'lijstweergave',
    'rasterweergave',
    'vernieuwen',
    'zoeken',
    // French / German / Spanish common nav items
    'remarques',
    'rappels',
    'modifier les libellés',
    'corbeille',
    'notizen',
    'erinnerungen',
    'labels bearbeiten',
    'papierkorb',
    'notas',
    'recordatorios',
    'editar etiquetas',
    'papelera',
  ]);

  const SYSTEM_NAV_ANCHORS = new Set([
    // English
    'notes',
    'reminders',
    'edit labels',
    'labels',
    'libellés',
    'etiquetas',
    'new note',
    'nieuwe notitie',
    'new list',
    'nieuwe lijst',
    'archive',
    'trash',
    'bin',
    // Dutch (Nederlands)
    'notities',
    'herinneringen',
    'labels bewerken',
    'archief',
    'prullenbak',
    // French / German / Spanish
    'rappels',
    'modifier les libellés',
    'corbeille',
    'notizen',
    'erinnerungen',
    'labels bearbeiten',
    'papierkorb',
    'notas',
    'recordatorios',
    'editar etiquetas',
    'papelera',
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

  function scrapeBootstrapLabels() {
    const labels = new Set();
    const jsonParsePatterns = [
      /JSON\.parse\(\s*'((?:[^'\\]|\\.)*)'\s*\)/g,
      /JSON\.parse\(\s*"((?:[^"\\]|\\.)*)"\s*\)/g,
    ];

    const addLabelName = (rawName) => {
      const name = String(rawName || '').trim();
      if (!name || name.includes('\n') || name.length > 60) return;
      if (RESERVED_NAV_ITEMS.has(name.toLowerCase())) return;
      labels.add(name);
    };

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
          addLabelName(lbl.name);
        }
      }
      for (const val of Object.values(obj)) {
        if (val && typeof val === 'object') collectLabelsDeep(val);
      }
    };

    try {
      for (const script of document.scripts) {
        const raw = script.textContent || '';
        if (!raw || raw.length < 30) continue;
        const lowerRaw = raw.toLowerCase();
        if (!lowerRaw.includes('label') && !lowerRaw.includes('preloaduserinfo')) continue;

        // 1. Parse any JSON.parse('...') / JSON.parse("...") payload in scripts
        for (const re of jsonParsePatterns) {
          re.lastIndex = 0;
          let m;
          while ((m = re.exec(raw)) !== null) {
            const payload = m[1];
            if (!payload || !/label/i.test(payload)) continue;
            try {
              collectLabelsDeep(JSON.parse(decodeJsStringLiteral(payload)));
            } catch {
              // ignore
            }
          }
        }

        // 2. Fallback: scan decoded text directly for "labels":[{...}] arrays
        const decoded = raw.includes('\\x') || raw.includes('\\u00') ? decodeJsStringLiteral(raw) : raw;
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
                addLabelName(lbl.name);
              }
            }
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // ignore
    }
    return Array.from(labels);
  }

  function isValidLabelText(txt) {
    if (!txt || txt.includes('\n') || txt.length > 48) return false;
    const low = txt.toLowerCase();
    if (RESERVED_NAV_ITEMS.has(low)) return false;
    if (/^\d+$/.test(txt) || /^\+\d+$/.test(txt)) return false;
    if (/^(open|close|search|refresh|settings|list view|grid view|sluiten|openen|google|account|skip to|main content)/i.test(txt)) {
      return false;
    }
    return true;
  }

  function scrapeAnchorSidebarLabels() {
    const found = new Set();
    const anchorEls = [];

    // Locate elements matching Keep's known system navigation items (works in EN/NL/DE/FR/ES, even if drawer is collapsed)
    const allNodes = document.querySelectorAll('a, li, span, div, button');
    for (const el of allNodes) {
      if (
        el.closest('header') ||
        el.closest('[role="banner"]') ||
        el.closest('[role="dialog"]') ||
        el.closest('.IZ65Hb-n0tgWb')
      ) {
        continue;
      }
      if (el.children.length > 3) continue;
      const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!txt || txt.length > 30) continue;
      const low = txt.toLowerCase();
      if (SYSTEM_NAV_ANCHORS.has(low)) {
        anchorEls.push({ el, anchor: low });
      }
    }

    if (anchorEls.length < 2) return [];

    // Find the smallest ancestor container that holds at least 2 distinct system nav anchors and no note cards
    let bestContainer = null;
    let bestSize = Infinity;

    for (const { el } of anchorEls) {
      let cur = el.parentElement;
      for (let depth = 0; cur && cur !== document.body && depth < 8; depth++) {
        if (cur.querySelector('.IZ65Hb-n0tgWb')) break;
        const matched = new Set();
        for (const a of anchorEls) {
          if (cur.contains(a.el)) matched.add(a.anchor);
        }
        if (matched.size >= 2) {
          const size = cur.querySelectorAll('*').length;
          if (size < bestSize && size < 900) {
            bestSize = size;
            bestContainer = cur;
          }
          break;
        }
        cur = cur.parentElement;
      }
    }

    if (!bestContainer) return [];

    // Extract every label item text inside the discovered sidebar navigation container
    bestContainer.querySelectorAll('a, li, [role="menuitem"], [role="tab"], [role="button"], [tabindex], span').forEach((node) => {
      if (node.closest('svg')) return;
      // Only inspect leaf-ish text nodes or single-item nav rows
      const raw = (node.textContent || '').replace(/\s+/g, ' ').trim();
      if (!raw || raw.length > 48) return;
      // Avoid parent containers that concatenate multiple sidebar labels together
      if (node.querySelector('a, li, [role="menuitem"], [role="tab"]')) return;
      const childTextSpans = Array.from(node.children).filter(
        (c) => c.tagName !== 'SVG' && (c.textContent || '').trim().length > 0
      );
      if (childTextSpans.length > 1) return;
      if (isValidLabelText(raw)) {
        found.add(raw);
      }
    });

    return Array.from(found);
  }

  function scrapeSidebarLabels() {
    const labels = new Set([...scrapeBootstrapLabels(), ...scrapeAnchorSidebarLabels()]);

    // 1. Direct #label/ links anywhere in Keep's DOM
    document.querySelectorAll('a[href*="#label/"]').forEach((a) => {
      const txt = (a.innerText || a.textContent || '').replace(/\s+/g, ' ').trim();
      if (isValidLabelText(txt)) {
        labels.add(txt);
        return;
      }
      const m = (a.getAttribute('href') || '').match(/#label\/([^/?#]+)/i);
      if (m) {
        try {
          const decoded = decodeURIComponent(m[1]).trim();
          if (isValidLabelText(decoded)) labels.add(decoded);
        } catch {
          // ignore
        }
      }
    });

    // 2. Scan sidebar menuitem/tab elements across the page (using textContent fallback for collapsed drawers)
    const candidates = document.querySelectorAll(
      '[role="menuitem"], [role="navigation"] [role="tab"], [role="navigation"] li, aside [role="tab"], aside li'
    );
    candidates.forEach((item) => {
      if (
        item.closest('header') ||
        item.closest('[role="banner"]') ||
        item.closest('[role="dialog"]') ||
        item.closest('[role="menu"]') ||
        item.closest('.IZ65Hb-n0tgWb') ||
        item.closest('.IZ65Hb-TBnied')
      ) {
        return;
      }
      const rawTxt = (item.innerText || item.textContent || '').trim();
      if (!rawTxt) return;
      const lines = rawTxt
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      const txt = lines.length === 1 ? lines[0] : '';
      if (isValidLabelText(txt)) {
        labels.add(txt);
      }
    });

    return Array.from(labels).sort((a, b) => a.localeCompare(b));
  }

  async function ensureSidebarLabelsLoaded() {
    let labels = scrapeSidebarLabels();
    if (labels.length > 0) return labels;

    // If the sidebar drawer is unmounted/collapsed on narrow viewports, briefly toggle Main menu to read labels
    const menuBtn = document.querySelector(
      'header [aria-label="Main menu"], header [aria-label="Hoofdmenu"], [aria-label="Main menu"], [aria-label="Hoofdmenu"]'
    );
    if (menuBtn && typeof menuBtn.click === 'function') {
      try {
        menuBtn.click();
        await sleep(300);
        labels = scrapeSidebarLabels();
        menuBtn.click();
        await sleep(120);
      } catch {
        // ignore
      }
    }
    return labels;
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

    // 1. Explicit remove-label buttons inside the card (English, Dutch, German, French, Spanish)
    //    Handles BOTH "Remove label Work" AND generic "Remove label" / "Label verwijderen" (reading sibling chip text!)
    card.querySelectorAll('[aria-label]').forEach((el) => {
      if (el.closest('[role="toolbar"]')) return;
      const al = (el.getAttribute('aria-label') || '').trim();
      if (!al) return;
      const namedMatch =
        al.match(/^Remove label:?\s+(.+)$/i) ||
        al.match(/^Verwijder label:?\s+(.+)$/i) ||
        al.match(/^Label\s+(.+?)\s+verwijderen$/i) ||
        al.match(/^Label\s+(.+?)\s+entfernen$/i) ||
        al.match(/^Supprimer le libellé:?\s+(.+)$/i) ||
        al.match(/^Quitar etiqueta:?\s+(.+)$/i);
      if (namedMatch && namedMatch[1]) {
        const lbl = namedMatch[1].trim();
        if (isValidLabelText(lbl)) found.add(lbl);
        return;
      }
      if (
        /^(?:remove label|verwijder label|label verwijderen|label entfernen|supprimer le libellé|quitar etiqueta)$/i.test(
          al
        )
      ) {
        for (const container of [el.parentElement, el.parentElement?.parentElement]) {
          if (!container || container === card) continue;
          const textNode = container.querySelector('span');
          const txt = ((textNode || container).innerText || (textNode || container).textContent || '')
            .replace(/\s+/g, ' ')
            .trim();
          if (isValidLabelText(txt)) {
            found.add(txt);
            break;
          }
        }
      }
    });

    // 2. Direct #label/ links inside cards (if any)
    card.querySelectorAll('a[href*="#label/"]').forEach((a) => {
      const txt = (a.innerText || a.textContent || '').replace(/\s+/g, ' ').trim();
      if (isValidLabelText(txt)) found.add(txt);
    });

    // 3. Label chip containers on Keep cards (language-agnostic: pill with label text + close button)
    card.querySelectorAll('.XKSfm-L9AdLc, .IZ65Hb-x00ATb [role="button"], .Q0hgme-LgbsSe').forEach((chip) => {
      if (chip.closest('[role="toolbar"]') || chip.closest('[contenteditable]')) return;
      const textSpan = chip.querySelector('span');
      const txt = ((textSpan || chip).innerText || (textSpan || chip).textContent || '').replace(/\s+/g, ' ').trim();
      if (!isValidLabelText(txt)) return;
      const isChip =
        chip.classList.contains('XKSfm-L9AdLc') ||
        Boolean(chip.closest('.IZ65Hb-x00ATb')) ||
        Boolean(chip.querySelector('[aria-label*="label" i], [aria-label*="libellé" i], [aria-label*="etiqueta" i]'));
      if (isChip) found.add(txt);
    });

    // 4. Match known sidebar labels against chip elements inside the card
    if (sidebarLabels.length) {
      const lowerToCanonical = new Map(sidebarLabels.map((l) => [l.toLowerCase(), l]));
      card.querySelectorAll('[role="button"], .Q0hgme-LgbsSe, span').forEach((el) => {
        if (el.closest('[role="toolbar"]') || el.closest('[contenteditable]')) return;
        if (el.children.length > 2) return;
        const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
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

  function parseCardToNote(card, idx, sidebarLabels, knownLabelSetLower, activeLabelFilter, archived = false) {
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
    const pinned = archived ? false : Boolean(card.querySelector('[aria-label="Unpin note"]'));

    return {
      id: keepId || `dom-keep-${archived ? 'arch-' : ''}${idx}`,
      keepId: keepId || null,
      title,
      body: listItems.length ? '' : body,
      checklist: listItems.length ? listItems : null,
      pinned,
      archived: Boolean(archived),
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

  function scrapeVisibleKeepNotes(activeLabelFilter = '', extraKnownLabels = []) {
    const sidebarLabels = Array.from(new Set([...scrapeSidebarLabels(), ...(extraKnownLabels || [])])).sort((a, b) =>
      a.localeCompare(b)
    );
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

  function findScrollContainer(sampleCard) {
    let cur = sampleCard?.parentElement || document.querySelector('[role="main"]') || document.body;
    while (cur && cur !== document.documentElement) {
      const style = getComputedStyle(cur);
      const scrollableY = /(auto|scroll|overlay)/.test(style.overflowY || '');
      if (scrollableY && cur.scrollHeight > cur.clientHeight + 20) {
        return cur;
      }
      cur = cur.parentElement;
    }
    return document.scrollingElement || document.documentElement;
  }

  async function scrapeKeepNotesWithScroll({
    maxScrollSteps = 45,
    activeLabelFilter = '',
    knownLabels = [],
    archived = false,
  } = {}) {
    // Merge sidebar (opening collapsed drawer briefly if needed) + bootstrap + caller-supplied labels
    const discoveredSidebarLabels = await ensureSidebarLabelsLoaded();
    const sidebarLabels = Array.from(new Set([...discoveredSidebarLabels, ...(knownLabels || [])])).sort((a, b) =>
      a.localeCompare(b)
    );
    const knownLabelSetLower = new Set(sidebarLabels.map((l) => l.toLowerCase()));
    const allLabels = new Set(sidebarLabels);
    const notesByKey = new Map();

    const collectPass = () => {
      let added = 0;
      const cards = findNoteCards();
      cards.forEach((card) => {
        const note = parseCardToNote(card, notesByKey.size, sidebarLabels, knownLabelSetLower, activeLabelFilter, archived);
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
      return { added, cards };
    };

    const initialCards = findNoteCards();
    const scrollEl = findScrollContainer(initialCards[0]);
    const prevScrollTop = scrollEl ? scrollEl.scrollTop : window.scrollY;

    if (scrollEl) scrollEl.scrollTop = 0;
    window.scrollTo(0, 0);
    await sleep(160);
    let lastPass = collectPass();

    let stagnantSteps = 0;
    let reachedEnd = false;
    for (let step = 0; step < maxScrollSteps; step++) {
      const targetEl = findScrollContainer(lastPass.cards[0]) || scrollEl;
      const beforeTop = targetEl ? targetEl.scrollTop : window.scrollY;
      const beforeHeight = targetEl ? targetEl.scrollHeight : document.documentElement.scrollHeight;
      const stepPx = Math.max(650, Math.round((targetEl?.clientHeight || window.innerHeight || 800) * 0.95));

      if (targetEl) {
        targetEl.scrollTop = beforeTop + stepPx;
        targetEl.dispatchEvent(new Event('scroll', { bubbles: true }));
      }
      window.scrollBy(0, stepPx);
      // Scrolling the last currently rendered card into view reliably triggers Keep's lazy pagination
      const lastCard = lastPass.cards[lastPass.cards.length - 1];
      if (lastCard && typeof lastCard.scrollIntoView === 'function') {
        try {
          lastCard.scrollIntoView({ behavior: 'instant', block: 'end' });
        } catch {
          lastCard.scrollIntoView(false);
        }
      }

      await sleep(250);
      lastPass = collectPass();

      const afterTop = targetEl ? targetEl.scrollTop : window.scrollY;
      const afterHeight = targetEl ? targetEl.scrollHeight : document.documentElement.scrollHeight;
      if (lastPass.added === 0 && afterTop === beforeTop && afterHeight === beforeHeight) {
        stagnantSteps++;
        if (stagnantSteps >= 3) {
          reachedEnd = true;
          break;
        }
      } else {
        stagnantSteps = 0;
      }
    }

    // Re-scan sidebar labels once Keep has fully settled
    for (const lbl of scrapeSidebarLabels()) allLabels.add(lbl);

    // Restore user's scroll position if this was an already-open Keep tab
    if (scrollEl) scrollEl.scrollTop = prevScrollTop;
    window.scrollTo(0, prevScrollTop);

    const notes = Array.from(notesByKey.values());
    notes.sort((a, b) => (a.pinned !== b.pinned ? (a.pinned ? -1 : 1) : 0));

    return {
      notes,
      labels: Array.from(allLabels).sort((a, b) => a.localeCompare(b)),
      hasMore: !reachedEnd,
      reachedEnd,
    };
  }

  async function scrapeKeepHomeAndArchive({ maxScrollSteps = 45, knownLabels = [] } = {}) {
    const homeRes = await scrapeKeepNotesWithScroll({
      maxScrollSteps,
      activeLabelFilter: '',
      knownLabels,
      archived: false,
    });

    const homeNotes = homeRes.notes || [];
    const activeKeys = new Set(homeNotes.map(noteDedupeKey));
    const activeIds = new Set(homeNotes.map((n) => n.keepId).filter(Boolean));
    const allLabels = new Set([...(knownLabels || []), ...(homeRes.labels || [])]);

    // Switch same background tab to #archive via SPA hash (zero extra tabs!)
    try {
      window.location.hash = '#archive';
      await sleep(420);

      // Wait for Keep's view to transition away from #home cards
      const knownLower = new Set(Array.from(allLabels).map((l) => l.toLowerCase()));
      const sidebarArr = Array.from(allLabels);
      for (let attempt = 0; attempt < 12; attempt++) {
        const cards = findNoteCards();
        if (!cards.length) {
          await sleep(240);
          continue;
        }
        let hasNonHomeCard = false;
        for (const c of cards.slice(0, 6)) {
          const parsed = parseCardToNote(c, 0, sidebarArr, knownLower, '', true);
          if (!parsed) continue;
          const isHome = activeKeys.has(noteDedupeKey(parsed)) || (parsed.keepId && activeIds.has(parsed.keepId));
          if (!isHome) {
            hasNonHomeCard = true;
            break;
          }
        }
        if (hasNonHomeCard) {
          await sleep(320);
          break;
        }
        await sleep(220);
      }

      const archRes = await scrapeKeepNotesWithScroll({
        maxScrollSteps: 35,
        activeLabelFilter: '',
        knownLabels: Array.from(allLabels),
        archived: true,
      });

      const archiveNotes = (archRes.notes || []).filter((n) => {
        if (n.keepId && activeIds.has(n.keepId)) return false;
        if (activeKeys.has(noteDedupeKey(n))) return false;
        return true;
      });
      for (const lbl of archRes.labels || []) allLabels.add(lbl);

      return {
        notes: [...homeNotes, ...archiveNotes],
        labels: Array.from(allLabels).sort((a, b) => a.localeCompare(b)),
        includesArchive: true,
        hasMore: false,
        reachedEnd: true,
      };
    } catch {
      return {
        notes: homeNotes,
        labels: Array.from(allLabels).sort((a, b) => a.localeCompare(b)),
        includesArchive: false,
        hasMore: Boolean(homeRes.hasMore),
        reachedEnd: Boolean(homeRes.reachedEnd),
      };
    }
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
      if (opts.includeArchive && !opts.activeLabelFilter) {
        scrapeKeepHomeAndArchive({
          maxScrollSteps: opts.maxScrollSteps || 45,
          knownLabels: opts.knownLabels || [],
        }).then((res) => sendResponse(res));
        return true;
      }
      if (opts.scroll) {
        scrapeKeepNotesWithScroll({
          maxScrollSteps: opts.maxScrollSteps || 45,
          activeLabelFilter: opts.activeLabelFilter || '',
          knownLabels: opts.knownLabels || [],
          archived: Boolean(opts.archived),
        }).then((res) => sendResponse(res));
        return true;
      }
      sendResponse(scrapeVisibleKeepNotes(opts.activeLabelFilter || '', opts.knownLabels || []));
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
