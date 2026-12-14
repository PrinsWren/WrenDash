import { googleAuth } from '../auth.js';
import { extensionBridge } from '../bridge.js';
import { escapeHtml, loadJSON, saveJSON, showToast } from '../utils.js';

const LOCAL_NOTES_KEY = 'daily_hub_local_keep_notes_v2';
const KEEP_TAB_KEY = 'daily_hub_keep_tab_v3';

export class KeepWidget {
  constructor({ getClientId, openSettings }) {
    this.getClientId = getClientId;
    this.openSettings = openSettings;

    this.activeTab = loadJSON(KEEP_TAB_KEY, 'local'); // 'local' | 'extension'
    this.extNotes = [];
    this.extMeta = null;
    this.localNotes = loadJSON(LOCAL_NOTES_KEY, []);
    this.demoNotes = [];
    this.demoMode = true;
    this.filterText = '';
    this.composerChecklist = false;
    this.composerTint = 'default';

    this.bannerEl = document.getElementById('keep-status-banner');
    this.composerForm = document.getElementById('keep-composer');
    this.titleInput = document.getElementById('keep-new-title');
    this.bodyInput = document.getElementById('keep-new-body');
    this.typeToggleBtn = document.getElementById('keep-type-toggle');
    this.colorPicker = document.getElementById('keep-color-picker');
    this.contentEl = document.getElementById('keep-content');
    this.badge = document.getElementById('badge-keep');
    this.toggleEl = document.getElementById('keep-mode-toggle');

    if (this.activeTab !== 'local' && this.activeTab !== 'extension') {
      this.activeTab = 'local';
    }
    this._bindControls();
    this._subscribeBridge();
    this._syncTabButtons();
  }

  _bindControls() {
    this.toggleEl?.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-tab]');
      if (!btn) return;
      this.setActiveTab(btn.dataset.tab);
    });

    document.getElementById('keep-sync-btn')?.addEventListener('click', async () => {
      if (this.activeTab === 'api') {
        await this.fetchViaKeepApi();
      } else if (this.activeTab === 'extension') {
        if (extensionBridge.connected) {
          showToast('Syncing Google Keep in background…');
          extensionBridge.syncKeep({ background: true });
        } else {
          showToast('Load daily-dashboard/extension in Chrome for background Keep sync.');
        }
      } else {
        this.render();
      }
    });

    this.bannerEl?.addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-keep-action]');
      if (!btn) return;
      const action = btn.dataset.keepAction;
      if (action === 'connect-api') {
        await this.connectKeepApi();
      } else if (action === 'switch-extension') {
        this.setActiveTab('extension');
      } else if (action === 'sync-extension') {
        extensionBridge.syncKeep({ background: true });
        showToast('Fetching Keep notes in background…');
      } else if (action === 'open-settings') {
        this.openSettings?.();
      }
    });

    this.typeToggleBtn?.addEventListener('click', () => {
      this.composerChecklist = !this.composerChecklist;
      this.typeToggleBtn.dataset.checklist = String(this.composerChecklist);
      this.typeToggleBtn.textContent = this.composerChecklist ? '☑ List' : '☐ List';
      this.bodyInput.placeholder = this.composerChecklist
        ? 'One checklist item per line…'
        : 'Take a note…';
      this.bodyInput.rows = this.composerChecklist ? 3 : 2;
      this.bodyInput.focus();
    });

    this.bodyInput?.addEventListener('focus', () => {
      if (this.bodyInput.rows < 2) this.bodyInput.rows = 2;
    });

    this.colorPicker?.addEventListener('click', (e) => {
      const sw = e.target.closest('button[data-tint]');
      if (!sw) return;
      this.composerTint = sw.dataset.tint;
      this.colorPicker.querySelectorAll('.swatch').forEach((s) => s.classList.toggle('active', s === sw));
    });

    this.composerForm?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const title = this.titleInput.value.trim();
      const rawBody = this.bodyInput.value.trim();
      if (!title && !rawBody) return;
      await this._addNote({ title, rawBody, isChecklist: this.composerChecklist, tint: this.composerTint });
    });

    // Inline checklist checking & deleting notes
    this.contentEl?.addEventListener('change', (e) => {
      const cb = e.target.closest('input[data-note-id][data-item-idx]');
      if (!cb) return;
      this._toggleChecklistItem(cb.dataset.noteId, Number(cb.dataset.itemIdx), cb.checked);
    });

    this.contentEl?.addEventListener('click', async (e) => {
      const del = e.target.closest('button[data-delete-note]');
      if (!del) return;
      await this._deleteNote(del.dataset.deleteNote);
    });
  }

  _subscribeBridge() {
    extensionBridge.subscribe((msg) => {
      if (msg.type === 'PONG' && this.activeTab === 'extension' && !this.extNotes.length) {
        extensionBridge.syncKeep({ background: true });
      }
      if (msg.type === 'KEEP_DATA') {
        this.extNotes = msg.payload?.notes || [];
        this.extMeta = msg.payload || null;
        this.render();
      }
    });
  }

  setActiveTab(tab) {
    this.activeTab = tab;
    saveJSON(KEEP_TAB_KEY, tab);
    this._syncTabButtons();
    if (tab === 'extension' && extensionBridge.connected && !this.extNotes.length) {
      extensionBridge.syncKeep({ background: true });
    }
    this.render();
  }

  _syncTabButtons() {
    this.toggleEl?.querySelectorAll('button[data-tab]').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === this.activeTab);
    });
  }

  setFilter(text) {
    this.filterText = text.trim().toLowerCase();
    this.render();
  }

  async connectKeepApi() {
    const clientId = this.getClientId?.();
    if (!clientId) {
      showToast('Add your Google OAuth Client ID in Settings first.');
      this.openSettings?.();
      return;
    }
    try {
      this.apiError = null;
      await googleAuth.requestKeepAccess(clientId);
      await this.fetchViaKeepApi();
    } catch (err) {
      this.apiError = err.message;
      this.render();
      showToast(`Keep API auth: ${err.message}`);
    }
  }

  async fetchViaKeepApi() {
    if (!googleAuth.hasKeepScope()) {
      this.render();
      return;
    }
    this.apiError = null;
    this.contentEl.innerHTML = '<div class="empty-state" style="grid-column:1/-1">Loading from Google Keep API…</div>';
    try {
      const res = await googleAuth.fetchJson(
        'https://keep.googleapis.com/v1/notes?pageSize=30&filter=trashed=false'
      );
      this.apiNotes = (res.notes || []).map((n) => this._normalizeApiNote(n));
      this.render();
    } catch (err) {
      this.apiError = `${err.status ? `HTTP ${err.status}: ` : ''}${err.message}`;
      this.render();
    }
  }

  _normalizeApiNote(raw) {
    const checklist = [];
    for (const item of raw.body?.list?.listItems || []) {
      checklist.push({
        text: item.text?.text || '',
        checked: Boolean(item.checked),
        nested: false,
      });
      for (const child of item.childListItems || []) {
        checklist.push({
          text: child.text?.text || '',
          checked: Boolean(child.checked),
          nested: true,
        });
      }
    }
    return {
      id: raw.name || `api-${Math.random().toString(36).slice(2)}`,
      title: raw.title || '',
      body: raw.body?.text?.text || '',
      checklist: checklist.length ? checklist : null,
      pinned: false,
      tint: 'default',
      labels: [],
      fromApi: true,
    };
  }

  async _addNote({ title, rawBody, isChecklist, tint }) {
    const checklist = isChecklist
      ? rawBody
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean)
          .map((text) => ({ text, checked: false, nested: false }))
      : null;

    // 1. Live Google Keep REST API
    if (this.activeTab === 'api' && googleAuth.hasKeepScope() && !this.apiError) {
      try {
        const bodyPayload = checklist
          ? {
              list: {
                listItems: checklist.map((item) => ({
                  text: { text: item.text },
                  checked: false,
                })),
              },
            }
          : { text: { text: rawBody } };

        const created = await googleAuth.fetchJson('https://keep.googleapis.com/v1/notes', {
          method: 'POST',
          body: JSON.stringify({ title, body: bodyPayload }),
        });
        const norm = this._normalizeApiNote(created);
        norm.tint = tint;
        this.apiNotes.unshift(norm);
        this._resetComposer();
        this.render();
        showToast('Note created in Google Keep');
      } catch (err) {
        showToast(`Keep API create failed: ${err.message}`);
      }
      return;
    }

    // 2. Local persisted notes tab
    const newNote = {
      id: `note-${Date.now()}`,
      title,
      body: isChecklist ? '' : rawBody,
      checklist,
      pinned: false,
      tint,
      labels: [],
    };

    if (this.activeTab === 'local') {
      this.localNotes.unshift(newNote);
      saveJSON(LOCAL_NOTES_KEY, this.localNotes);
      this._resetComposer();
      this.render();
      showToast('Note saved locally');
      return;
    }

    // 3. Demo mode fallback when API/Extension aren't connected yet
    if (this.demoMode) {
      this.demoNotes.unshift(newNote);
      this._resetComposer();
      this.render();
      showToast('Note added (Demo Mode)');
    } else {
      // Save to Local tab automatically so user never loses a note
      this.localNotes.unshift(newNote);
      saveJSON(LOCAL_NOTES_KEY, this.localNotes);
      this.setActiveTab('local');
      this._resetComposer();
      showToast('Saved to Local notes (connect Keep API to sync with Google Keep)');
    }
  }

  _resetComposer() {
    this.titleInput.value = '';
    this.bodyInput.value = '';
    this.bodyInput.rows = 2;
    this.composerChecklist = false;
    if (this.typeToggleBtn) {
      this.typeToggleBtn.dataset.checklist = 'false';
      this.typeToggleBtn.textContent = '☐ List';
    }
    this.bodyInput.placeholder = 'Take a note…';
  }

  _activeListRef() {
    if (this.activeTab === 'local') {
      if (this.localNotes.length) return { list: this.localNotes, persistLocal: true };
      if (this.demoMode) return { list: this.demoNotes, persistLocal: false };
      return { list: this.localNotes, persistLocal: true };
    }
    if (this.activeTab === 'extension') {
      if (extensionBridge.connected && this.extNotes.length) return { list: this.extNotes, persistLocal: false };
      if (this.demoMode && !extensionBridge.connected) return { list: this.demoNotes, persistLocal: false };
    }
    return { list: [], persistLocal: false };
  }

  _toggleChecklistItem(noteId, idx, checked) {
    const { list, persistLocal } = this._activeListRef();
    const note = list.find((n) => n.id === noteId);
    if (!note?.checklist?.[idx]) return;
    note.checklist[idx].checked = checked;
    if (persistLocal) saveJSON(LOCAL_NOTES_KEY, this.localNotes);
    this.render();
  }

  async _deleteNote(noteId) {
    const { list, persistLocal } = this._activeListRef();
    const idx = list.findIndex((n) => n.id === noteId);
    if (idx === -1) return;
    const note = list[idx];

    if (note.fromApi && googleAuth.hasKeepScope()) {
      try {
        await googleAuth.fetchJson(`https://keep.googleapis.com/v1/${note.id}`, { method: 'DELETE' });
        list.splice(idx, 1);
        this.render();
        showToast('Note deleted from Google Keep');
      } catch (err) {
        showToast(`Could not delete note: ${err.message}`);
      }
      return;
    }

    list.splice(idx, 1);
    if (persistLocal) saveJSON(LOCAL_NOTES_KEY, this.localNotes);
    this.render();
    showToast('Note removed');
  }

  async refresh({ demoMode, demoData }) {
    this.demoMode = demoMode;
    if (!this.demoNotes.length && demoData?.keep) {
      this.demoNotes = demoData.keep.map((n) => ({
        ...n,
        checklist: n.checklist ? n.checklist.map((c) => ({ ...c })) : null,
      }));
    }

    if (this.activeTab === 'api' && googleAuth.hasKeepScope()) {
      await this.fetchViaKeepApi();
      return;
    }
    if (this.activeTab === 'extension' && extensionBridge.connected) {
      extensionBridge.syncKeep({ background: true });
    }
    this.render();
  }

  _renderBanner() {
    this.bannerEl.className = 'bridge-status';

    if (this.activeTab === 'local') {
      this.bannerEl.classList.add('hidden');
      return;
    }

    this.bannerEl.classList.remove('hidden');

    if (this.activeTab === 'api') {
      if (this.apiError) {
        this.bannerEl.classList.add('error');
        this.bannerEl.innerHTML = `
          <span>Keep API restricted by Google (${escapeHtml(this.apiError)})</span>
          <button class="btn btn-subtle btn-xs" data-keep-action="switch-extension">Use Ext</button>
        `;
        return;
      }
      if (googleAuth.hasKeepScope()) {
        this.bannerEl.classList.add('hidden');
        return;
      }
      if (googleAuth.isSignedIn() && googleAuth.keepScopeRestricted) {
        this.bannerEl.classList.add('error');
        this.bannerEl.innerHTML = `
          <span>Google restricted Keep API on this account</span>
          <button class="btn btn-subtle btn-xs" data-keep-action="switch-extension">Use Ext</button>
        `;
        return;
      }
      // When signed out / Demo Mode, don't show a second Keep login button since the single Google login handles it
      this.bannerEl.classList.add('hidden');
      return;
    }

    if (extensionBridge.connected) {
      if (this.extMeta?.error) {
        this.bannerEl.classList.add('error');
        this.bannerEl.innerHTML = `
          <span>${escapeHtml(this.extMeta.error)}</span>
          <button class="btn btn-subtle btn-xs" data-keep-action="sync-extension">Retry</button>
        `;
      } else {
        this.bannerEl.classList.add('connected');
        this.bannerEl.innerHTML = `
          <span>Background Keep session sync active (no Keep tab needed)</span>
          <button class="btn btn-subtle btn-xs" data-keep-action="sync-extension">Sync now</button>
        `;
      }
    } else {
      this.bannerEl.innerHTML = `
        <span>Load <code>daily-dashboard/extension</code> in Chrome to fetch Keep in background with no tab open</span>
        <button class="btn btn-subtle btn-xs" data-keep-action="open-settings">Setup</button>
      `;
    }
  }

  render() {
    this._renderBanner();
    const { list } = this._activeListRef();

    const visible = list.filter((n) => {
      if (!this.filterText) return true;
      const cl = (n.checklist || []).map((c) => c.text).join(' ');
      const hay = `${n.title || ''} ${n.body || ''} ${cl} ${(n.labels || []).join(' ')}`.toLowerCase();
      return hay.includes(this.filterText);
    });

    this.badge.textContent = String(visible.length);

    if (!visible.length) {
      this.contentEl.innerHTML = `<div class="empty-state" style="grid-column:1/-1">${
        this.filterText ? 'No matching notes.' : 'No notes yet — add one in the bar above!'
      }</div>`;
      return;
    }

    this.contentEl.innerHTML = visible
      .map((n) => {
        const checklistHtml = n.checklist?.length
          ? `<ul class="keep-checklist">${n.checklist
              .map(
                (item, idx) =>
                  `<li class="${item.checked ? 'checked' : ''} ${item.nested ? 'nested' : ''}">
                    <input type="checkbox" data-note-id="${escapeHtml(n.id)}" data-item-idx="${idx}" ${item.checked ? 'checked' : ''} />
                    <span>${escapeHtml(item.text)}</span>
                  </li>`
              )
              .join('')}</ul>`
          : '';

        const labelsHtml = n.labels?.length
          ? `<div class="keep-labels">${n.labels
              .map((l) => `<span class="keep-label">${escapeHtml(l)}</span>`)
              .join('')}</div>`
          : '';

        return `
          <div class="keep-note" data-tint="${escapeHtml(n.tint || 'default')}">
            <div class="keep-note-head">
              <div class="keep-note-title">${escapeHtml(n.title || (n.pinned ? 'Pinned Note' : ''))}</div>
              <button class="icon-btn-xs keep-note-del" data-delete-note="${escapeHtml(n.id)}" title="Delete note" aria-label="Delete note">&times;</button>
            </div>
            ${n.body ? `<div class="keep-note-body">${escapeHtml(n.body)}</div>` : ''}
            ${checklistHtml}
            ${labelsHtml}
          </div>
        `;
      })
      .join('');
  }
}
