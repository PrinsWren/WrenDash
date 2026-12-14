// Optional content script on keep.google.com (fallback if user happens to have Keep open)

(() => {
  function scrapeKeepNotes() {
    const cards = document.querySelectorAll('.IZ65Hb-n0tgWb, [role="listitem"].IZ65Hb-TBnied');
    const notes = [];
    const seen = new Set();

    cards.forEach((card, idx) => {
      const titleEl = card.querySelector('.r4nke-YPqjbf, [aria-label="Title"]');
      const bodyEl = card.querySelector('.h1U9Be-YPqjbf, [aria-label="Note"]');
      const title = (titleEl?.innerText || '').trim();
      const body = (bodyEl?.innerText || '').trim();

      const listItems = Array.from(card.querySelectorAll('[role="checkbox"]')).map((cb) => {
        const row = cb.closest('[role="listitem"]') || cb.parentElement;
        return {
          text: (row?.innerText || '').trim(),
          checked: cb.getAttribute('aria-checked') === 'true',
          nested: false,
        };
      }).filter((item) => item.text);

      if (!title && !body && !listItems.length) return;
      const key = `${title}::${body.slice(0, 60)}`;
      if (seen.has(key)) return;
      seen.add(key);

      notes.push({
        id: `dom-keep-${idx}`,
        title,
        body: listItems.length ? '' : body,
        checklist: listItems.length ? listItems : null,
        pinned: Boolean(card.querySelector('[aria-label="Unpin note"]')),
        tint: 'default',
        labels: [],
      });
    });

    return notes.slice(0, 30);
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'SCRAPE_KEEP_DOM') {
      sendResponse({ notes: scrapeKeepNotes() });
    }
  });
})();
