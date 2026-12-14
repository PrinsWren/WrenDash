import { googleAuth } from '../auth.js';
import { extensionBridge } from '../bridge.js';
import { escapeHtml, showToast } from '../utils.js';

export class KeepWidget {
  constructor({ openSettings, openKeepSetup }) {
    this.openKeepSetup = openKeepSetup || openSettings;

    this.extNotes = [];
    this.extMeta = null;
    this.isSyncing = false;
    this.filterText = '';

    this.bannerEl = document.getElementById('keep-status-banner');
    this.contentEl = document.getElementById('keep-content');
    this.badge = document.getElementById('badge-keep');

    this._bindControls();
    this._subscribeBridge();
  }

  _triggerSync(toastMsg = null) {
    this.isSyncing = true;
    this.render();
    if (toastMsg) showToast(toastMsg);
    extensionBridge.syncKeep({ background: true, email: googleAuth.userEmail || '' });
  }

  _bindControls() {
    document.getElementById('keep-sync-btn')?.addEventListener('click', () => {
      if (extensionBridge.connected) {
        this._triggerSync('Syncing Google Keep in background…');
      } else {
        this.openKeepSetup?.();
      }
    });

    const handleActionClick = (e) => {
      const btn = e.target.closest('button[data-keep-action]');
      if (!btn) return;
      const action = btn.dataset.keepAction;
      if (action === 'sync-extension') {
        this._triggerSync('Syncing Google Keep in background…');
      } else if (action === 'open-keep-setup') {
        this.openKeepSetup?.();
      }
    };

    this.bannerEl?.addEventListener('click', handleActionClick);
    this.contentEl?.addEventListener('click', handleActionClick);
  }

  _subscribeBridge() {
    extensionBridge.subscribe((msg) => {
      if (msg.type === 'PONG' && !this.extNotes.length && !this.isSyncing) {
        this._triggerSync();
        return;
      }
      if (msg.type === 'KEEP_DATA') {
        this.isSyncing = false;
        this.extNotes = msg.payload?.notes || [];
        this.extMeta = msg.payload || null;
      }
      this.render();
    });
  }

  setFilter(text) {
    this.filterText = text.trim().toLowerCase();
    this.render();
  }

  async refresh() {
    if (extensionBridge.connected) {
      this._triggerSync();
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

    this.bannerEl.classList.add('hidden');
  }

  render() {
    this._renderBanner();

    if (!extensionBridge.connected) {
      this.badge.textContent = '0';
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

    const visible = this.extNotes.filter((n) => {
      if (!this.filterText) return true;
      const cl = (n.checklist || []).map((c) => c.text).join(' ');
      const hay = `${n.title || ''} ${n.body || ''} ${cl} ${(n.labels || []).join(' ')}`.toLowerCase();
      return hay.includes(this.filterText);
    });

    this.badge.textContent = String(visible.length);

    if (!visible.length) {
      this.contentEl.innerHTML = `<div class="empty-state">${
        this.isSyncing
          ? 'Syncing Google Keep notes…'
          : this.filterText
          ? 'No matching Keep notes.'
          : 'No Google Keep notes found yet — click Sync to refresh.'
      }</div>`;
      return;
    }

    this.contentEl.innerHTML = visible
      .map((n) => {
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

        return `
          <div class="keep-note" data-tint="${escapeHtml(n.tint || 'default')}">
            ${
              n.title || n.pinned
                ? `<div class="keep-note-head">
                    <div class="keep-note-title">${escapeHtml(n.title || 'Pinned Note')}</div>
                  </div>`
                : ''
            }
            ${n.body ? `<div class="keep-note-body">${escapeHtml(n.body)}</div>` : ''}
            ${checklistHtml}
            ${labelsHtml}
          </div>
        `;
      })
      .join('');
  }
}
