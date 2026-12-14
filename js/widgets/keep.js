import { googleAuth } from '../auth.js';
import { extensionBridge } from '../bridge.js';
import { escapeHtml, loadJSON, saveJSON, showToast } from '../utils.js';

const INITIAL_VISIBLE = 6;
const SHOW_MORE_STEP = 12;
const MIN_EXT_VERSION = '1.7.0';
const KEEP_CACHE_KEY = 'daily_hub_keep_cache_v2';
const KEEP_SHOW_ARCHIVED_KEY = 'daily_hub_keep_show_archived_v1';

function compareSemver(a, b) {
  const pa = String(a || '0.0.0').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0.0.0').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}

export class KeepWidget {
  constructor({ openSettings, openKeepSetup }) {
    this.openKeepSetup = openKeepSetup || openSettings;

    const cached = loadJSON(KEEP_CACHE_KEY, null);
    this.extNotes = Array.isArray(cached?.notes) ? cached.notes : [];
    this.extLabels = Array.isArray(cached?.labels) ? cached.labels : [];
    this.cachedExtVersion = cached?.extVersion || '';
    this.extMeta = null;
    this.activeLabel = '';
    this.showArchived = Boolean(loadJSON(KEEP_SHOW_ARCHIVED_KEY, false));
    this.visibleLimit = INITIAL_VISIBLE;
    this.isSyncing = false;
    this.isCreating = false;
    this.composerChecklist = false;
    this.filterText = '';

    this.bannerEl = document.getElementById('keep-status-banner');
    this.contentEl = document.getElementById('keep-content');
    this.badge = document.getElementById('badge-keep');
    this.labelSelect = document.getElementById('keep-label-select');
    this.footerEl = document.getElementById('keep-panel-footer');
    this.archivedCheckbox = document.getElementById('keep-show-archived');
    this.metaEl = document.getElementById('keep-meta');
    if (this.archivedCheckbox) this.archivedCheckbox.checked = this.showArchived;
    this.addTriggerBtn = document.getElementById('keep-add-trigger');
    this.addForm = document.getElementById('add-keep-form');
    this.titleInput = document.getElementById('keep-new-title');
    this.bodyInput = document.getElementById('keep-new-body');
    this.typeToggleBtn = document.getElementById('keep-type-toggle');
    this.cancelAddBtn = document.getElementById('cancel-add-keep');
    this.saveBtn = document.getElementById('save-keep-btn');

    this._bindControls();
    this._subscribeBridge();
  }

  _isExtensionOutdated() {
    if (!extensionBridge.connected) return false;
    return compareSemver(extensionBridge.version, MIN_EXT_VERSION) < 0;
  }

  _triggerSync({ toastMsg = null, deep = false, label = '', allowTabFallback = true } = {}) {
    this.isSyncing = true;
    this.render();
    if (toastMsg) showToast(toastMsg);
    extensionBridge.syncKeep({
      background: true,
      email: googleAuth.userEmail || '',
      label,
      deep,
      allowTabFallback,
    });
  }

  _showAddForm(show) {
    this.addForm?.classList.toggle('hidden', !show);
    this.addTriggerBtn?.classList.toggle('hidden', show || !extensionBridge.connected);
    if (show) {
      this.titleInput?.focus();
    } else {
      if (this.titleInput) this.titleInput.value = '';
      if (this.bodyInput) {
        this.bodyInput.value = '';
        this.bodyInput.rows = 2;
        this.bodyInput.placeholder = 'Take a note…';
      }
      this.composerChecklist = false;
      if (this.typeToggleBtn) {
        this.typeToggleBtn.dataset.checklist = 'false';
        this.typeToggleBtn.textContent = '☐ List';
      }
    }
  }

  _bindControls() {
    document.getElementById('keep-sync-btn')?.addEventListener('click', () => {
      if (extensionBridge.connected) {
        this._triggerSync({ toastMsg: 'Syncing Google Keep in background…' });
      } else {
        this.openKeepSetup?.();
      }
    });

    this.labelSelect?.addEventListener('change', () => {
      this.activeLabel = this.labelSelect.value || '';
      this.visibleLimit = INITIAL_VISIBLE;
      // Filter cached notes instantaneously in memory (zero tabs opened!)
      this.render();
    });

    this.archivedCheckbox?.addEventListener('change', () => {
      this.showArchived = Boolean(this.archivedCheckbox.checked);
      saveJSON(KEEP_SHOW_ARCHIVED_KEY, this.showArchived);
      this.visibleLimit = INITIAL_VISIBLE;
      this.render();
    });

    this.addTriggerBtn?.addEventListener('click', () => {
      this._showAddForm(true);
    });

    this.cancelAddBtn?.addEventListener('click', () => {
      this._showAddForm(false);
    });

    this.typeToggleBtn?.addEventListener('click', () => {
      this.composerChecklist = !this.composerChecklist;
      this.typeToggleBtn.dataset.checklist = String(this.composerChecklist);
      this.typeToggleBtn.textContent = this.composerChecklist ? '☑ List' : '☐ List';
      if (this.bodyInput) {
        this.bodyInput.placeholder = this.composerChecklist
          ? 'One checklist item per line…'
          : 'Take a note…';
        this.bodyInput.rows = this.composerChecklist ? 3 : 2;
        this.bodyInput.focus();
      }
    });

    this.addForm?.addEventListener('submit', (e) => {
      e.preventDefault();
      if (this.isCreating) return;
      const title = (this.titleInput?.value || '').trim();
      const body = (this.bodyInput?.value || '').trim();
      if (!title && !body) return;
      if (!extensionBridge.connected) {
        this.openKeepSetup?.();
        return;
      }

      this.isCreating = true;
      if (this.saveBtn) {
        this.saveBtn.disabled = true;
        this.saveBtn.textContent = 'Saving…';
      }
      showToast('Saving note to Google Keep…');
      extensionBridge.createKeepNote({
        title,
        body,
        checklist: this.composerChecklist,
        label: this.activeLabel || '',
        email: googleAuth.userEmail || '',
      });
    });

    const handleActionClick = (e) => {
      const openBtn = e.target.closest('button[data-open-note-idx]');
      if (openBtn) {
        const idx = Number(openBtn.dataset.openNoteIdx);
        const note = this._lastDisplayedNotes?.[idx];
        if (note) {
          const snippet = note.checklist?.length
            ? note.checklist[0]?.text || ''
            : (note.body || '').split('\n')[0] || '';
          extensionBridge.openKeepNote({
            keepId: note.keepId || null,
            isChecklist: Boolean(note.checklist?.length),
            title: note.title || '',
            snippet,
            email: googleAuth.userEmail || '',
          });
        }
        return;
      }

      const btn = e.target.closest('button[data-keep-action]');
      if (!btn) return;
      const action = btn.dataset.keepAction;
      if (action === 'sync-extension') {
        this._triggerSync({ toastMsg: 'Syncing Google Keep in background…' });
      } else if (action === 'open-keep-setup') {
        this.openKeepSetup?.();
      } else if (action === 'show-more') {
        this.visibleLimit += SHOW_MORE_STEP;
        this.render();
      } else if (action === 'enable-archived') {
        this.showArchived = true;
        if (this.archivedCheckbox) this.archivedCheckbox.checked = true;
        saveJSON(KEEP_SHOW_ARCHIVED_KEY, true);
        this.render();
      }
    };

    this.bannerEl?.addEventListener('click', handleActionClick);
    this.contentEl?.addEventListener('click', handleActionClick);
  }

  _subscribeBridge() {
    extensionBridge.subscribe((msg) => {
      if (msg.type === 'PONG' && !this.isSyncing) {
        // Silent zero-tab sync when cache is already populated for this extension version
        const needsInitialCache = !this.extNotes.length || this.cachedExtVersion !== (extensionBridge.version || '');
        this._triggerSync({ allowTabFallback: needsInitialCache });
        return;
      }
      if (msg.type === 'KEEP_DATA') {
        this.isSyncing = false;
        const incomingNotes = msg.payload?.notes || [];
        const incomingActiveLabel = msg.payload?.activeLabel || '';
        if (incomingActiveLabel) {
          // Merge label-specific notes without wiping the full cached note list
          const existingById = new Map(this.extNotes.map((n) => [n.id, n]));
          for (const n of incomingNotes) existingById.set(n.id, n);
          this.extNotes = Array.from(existingById.values());
        } else if (incomingNotes.length || !this.extNotes.length) {
          this.extNotes = incomingNotes;
        }
        this.extMeta = msg.payload || null;
        const incomingLabels = msg.payload?.labels || [];
        const fromNotes = this.extNotes.flatMap((n) => n.labels || []);
        this.extLabels = Array.from(new Set([...this.extLabels, ...incomingLabels, ...fromNotes])).sort((a, b) =>
          a.localeCompare(b)
        );
        this.cachedExtVersion = extensionBridge.version || MIN_EXT_VERSION;
        if (this.extNotes.length || this.extLabels.length) {
          saveJSON(KEEP_CACHE_KEY, {
            notes: this.extNotes,
            labels: this.extLabels,
            extVersion: this.cachedExtVersion,
            updatedAt: Date.now(),
          });
        }
        this._renderLabelSelector();
      }
      if (msg.type === 'KEEP_CREATE_RESULT') {
        this.isCreating = false;
        if (this.saveBtn) {
          this.saveBtn.disabled = false;
          this.saveBtn.textContent = 'Save';
        }
        if (msg.payload?.ok) {
          this._showAddForm(false);
          showToast('Note saved to Google Keep');
        } else {
          showToast(msg.payload?.error || 'Could not save note in Google Keep');
        }
      }
      this.render();
    });
  }

  _renderLabelSelector() {
    if (!this.labelSelect) return;
    if (!extensionBridge.connected) {
      this.labelSelect.classList.add('hidden');
      this.labelSelect.innerHTML = '';
      return;
    }

    this.labelSelect.classList.remove('hidden');
    const options = [
      `<option value="" ${this.activeLabel === '' ? 'selected' : ''}>All notes</option>`,
      ...this.extLabels.map(
        (lbl) =>
          `<option value="${escapeHtml(lbl)}" ${this.activeLabel === lbl ? 'selected' : ''}>${escapeHtml(lbl)}</option>`
      ),
    ];
    if (!this.extLabels.length) {
      options.push('<option value="" disabled>No labels found</option>');
    }
    this.labelSelect.innerHTML = options.join('');
  }

  setFilter(text) {
    this.filterText = text.trim().toLowerCase();
    this.render();
  }

  async refresh({ backgroundOnly = false } = {}) {
    if (extensionBridge.connected) {
      // Never pop open a tab during automatic/background refresh — try zero-tab fetch only
      this._triggerSync({ allowTabFallback: !backgroundOnly && !this.extNotes.length });
      return;
    }
    this.render();
  }

  _renderBanner() {
    if (!this.bannerEl) return;
    this.bannerEl.className = 'bridge-status';

    if (!extensionBridge.connected) {
      this.bannerEl.classList.add('hidden');
      return;
    }

    if (this.extMeta?.error) {
      this.bannerEl.classList.add('error');
      this.bannerEl.innerHTML = `
        <span>${escapeHtml(this.extMeta.error)}</span>
        <button type="button" class="btn btn-subtle btn-xs" data-keep-action="sync-extension">Retry</button>
      `;
      return;
    }

    if (this._isExtensionOutdated()) {
      const cur = extensionBridge.version || 'old';
      this.bannerEl.classList.add('info');
      this.bannerEl.innerHTML = `
        <span>Keep Sync v${escapeHtml(MIN_EXT_VERSION)} available (you have v${escapeHtml(cur)}) — update for labels &amp; Show more.</span>
        <button type="button" class="btn btn-primary btn-xs" data-keep-action="open-keep-setup">Update</button>
      `;
      return;
    }

    this.bannerEl.classList.add('hidden');
  }

  render() {
    this._renderBanner();
    this._renderLabelSelector();

    if (!extensionBridge.connected) {
      this.badge.textContent = '0';
      this.addTriggerBtn?.classList.add('hidden');
      this.addForm?.classList.add('hidden');
      this.footerEl?.classList.add('hidden');
      this._lastDisplayedNotes = [];
      this.contentEl.innerHTML = `
        <div class="keep-install-note">
          <div class="keep-install-title">Google Keep Sync</div>
          <p class="keep-install-text">
            Install the Keep Sync extension to display your Google Keep notes here automatically.
          </p>
          <button type="button" class="btn btn-primary btn-xs" data-keep-action="open-keep-setup">
            Install Extension
          </button>
        </div>
      `;
      return;
    }

    this.footerEl?.classList.remove('hidden');

    // Show collapsible "+ Add a note" button when form is closed
    if (this.addForm?.classList.contains('hidden')) {
      this.addTriggerBtn?.classList.remove('hidden');
    }

    const totalArchived = this.extNotes.filter((n) => n.archived).length;
    if (this.metaEl) {
      this.metaEl.textContent = totalArchived ? `${totalArchived} archived` : '';
    }

    const matchingAll = this.extNotes.filter((n) => {
      if (this.activeLabel) {
        const hasLbl = (n.labels || []).some((l) => l.toLowerCase() === this.activeLabel.toLowerCase());
        const syncedForActiveLabel =
          (this.extMeta?.activeLabel || '').toLowerCase() === this.activeLabel.toLowerCase();
        if (!hasLbl && !syncedForActiveLabel) return false;
      }
      if (!this.filterText) return true;
      const cl = (n.checklist || []).map((c) => c.text).join(' ');
      const hay = `${n.title || ''} ${n.body || ''} ${cl} ${(n.labels || []).join(' ')}`.toLowerCase();
      return hay.includes(this.filterText);
    });

    const archivedMatchingCount = matchingAll.filter((n) => n.archived).length;
    const visible = this.showArchived ? matchingAll : matchingAll.filter((n) => !n.archived);

    this.badge.textContent = String(visible.length);

    if (!visible.length) {
      this._lastDisplayedNotes = [];
      if (!this.isSyncing && !this.showArchived && archivedMatchingCount > 0) {
        const scope = this.activeLabel ? ` in "${escapeHtml(this.activeLabel)}"` : '';
        this.contentEl.innerHTML = `
          <div class="empty-state keep-empty-archived">
            <div>No active notes${scope} (${archivedMatchingCount} archived).</div>
            <button type="button" class="btn btn-subtle btn-xs" data-keep-action="enable-archived">
              Show archived
            </button>
          </div>
        `;
        return;
      }
      this.contentEl.innerHTML = `<div class="empty-state">${
        this.isSyncing
          ? 'Syncing Google Keep notes…'
          : this.filterText
          ? 'No matching Keep notes.'
          : this.activeLabel
          ? `No notes in "${escapeHtml(this.activeLabel)}".`
          : 'No Google Keep notes found yet — click Sync to refresh.'
      }</div>`;
      return;
    }

    const shown = visible.slice(0, this.visibleLimit);
    this._lastDisplayedNotes = shown;
    const remaining = visible.length - shown.length;

    const cardsHtml = shown
      .map((n, idx) => {
        const checklistHtml = n.checklist?.length
          ? `<ul class="keep-checklist">${n.checklist
              .map(
                (item) =>
                  `<li class="${item.checked ? 'checked' : ''} ${item.nested ? 'nested' : ''}">
                    <input type="checkbox" ${item.checked ? 'checked' : ''} disabled />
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

        const headerTitle = n.title || (n.pinned ? 'Pinned Note' : '');
        const archivedTag = n.archived ? '<span class="keep-archived-tag">Archived</span>' : '';

        return `
          <div class="keep-note ${n.archived ? 'is-archived' : ''}" data-tint="${escapeHtml(n.tint || 'default')}">
            <div class="keep-note-head">
              <div class="keep-note-title">${escapeHtml(headerTitle)}</div>
              <div class="keep-note-head-actions">
                ${archivedTag}
                <button
                  type="button"
                  class="icon-btn-xs keep-note-open"
                  data-open-note-idx="${idx}"
                  title="Open this note in Google Keep"
                  aria-label="Open this note in Google Keep"
                >
                  <svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1">
                    <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path>
                    <polyline points="15 3 21 3 21 9"></polyline>
                    <line x1="10" y1="14" x2="21" y2="3"></line>
                  </svg>
                </button>
              </div>
            </div>
            ${n.body ? `<div class="keep-note-body">${escapeHtml(n.body)}</div>` : ''}
            ${checklistHtml}
            ${labelsHtml}
          </div>
        `;
      })
      .join('');

    let footerHtml = '';
    if (remaining > 0) {
      footerHtml = `
        <div class="keep-show-more">
          <button type="button" class="btn btn-subtle btn-xs" data-keep-action="show-more">
            Show more (${remaining} more)
          </button>
        </div>
      `;
    }

    this.contentEl.innerHTML = `${cardsHtml}${footerHtml}`;
  }
}
