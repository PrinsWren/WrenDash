import { googleAuth } from '../auth.js';
import { escapeHtml, formatRelativeTime, showToast } from '../utils.js';

const CATEGORIES = ['primary', 'promotions', 'social', 'updates'];

function decodeBase64Url(str) {
  if (!str) return '';
  try {
    const b64 = str.replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(b64);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return new TextDecoder('utf-8').decode(bytes);
  } catch {
    return '';
  }
}

function encodeBase64Url(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  bytes.forEach((b) => {
    bin += String.fromCharCode(b);
  });
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function extractPlainBody(payload) {
  if (!payload) return '';
  if (payload.mimeType === 'text/plain' && payload.body?.data) {
    return decodeBase64Url(payload.body.data);
  }
  if (payload.parts) {
    for (const part of payload.parts) {
      if (part.mimeType === 'text/plain' && part.body?.data) {
        return decodeBase64Url(part.body.data);
      }
    }
    for (const part of payload.parts) {
      const nested = extractPlainBody(part);
      if (nested) return nested;
    }
    for (const part of payload.parts) {
      if (part.mimeType === 'text/html' && part.body?.data) {
        const html = decodeBase64Url(part.body.data);
        const doc = new DOMParser().parseFromString(html, 'text/html');
        return (doc.body?.textContent || '').replace(/\n{3,}/g, '\n\n').trim();
      }
    }
  }
  if (payload.body?.data) {
    const raw = decodeBase64Url(payload.body.data);
    if (payload.mimeType === 'text/html') {
      const doc = new DOMParser().parseFromString(raw, 'text/html');
      return (doc.body?.textContent || '').trim();
    }
    return raw;
  }
  return '';
}

export class MailWidget {
  constructor() {
    this.folder = 'inbox'; // 'inbox' | 'unread' | 'starred' | 'sent' | 'all'
    this.category = 'primary'; // 'primary' | 'promotions' | 'social' | 'updates'
    this.messages = [];
    this.tabUnreadCounts = { primary: 0, promotions: 0, social: 0, updates: 0 };
    this.selectedId = null;
    this.filterText = '';
    this.demoMode = true;
    this.demoData = null;

    this.container = document.getElementById('mail-content');
    this.badge = document.getElementById('badge-mail');
    this.tabsBar = document.getElementById('gmail-category-tabs');
    this.folderToggle = document.getElementById('gmail-folder-toggle');
    this.workspaceEl = document.getElementById('gmail-workspace');
    this.readerEl = document.getElementById('gmail-reader');

    this._bindControls();
    this._bindComposeModal();
  }

  _bindControls() {
    this.tabsBar?.addEventListener('click', async (e) => {
      const tab = e.target.closest('button[data-category]');
      if (!tab) return;
      this.category = tab.dataset.category;
      this.tabsBar.querySelectorAll('.gmail-tab').forEach((b) => {
        const active = b === tab;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', String(active));
      });
      this._closeReader();
      if (googleAuth.isSignedIn()) {
        await this._fetchLiveMessages();
      } else {
        this.render();
      }
    });

    this.folderToggle?.addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-folder]');
      if (!btn) return;
      this.folder = btn.dataset.folder;
      this.folderToggle.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === btn));
      this.tabsBar?.classList.toggle('hidden', this.folder !== 'inbox');
      this._closeReader();
      if (googleAuth.isSignedIn()) {
        await this._fetchLiveMessages();
      } else {
        this.render();
      }
    });

    document.getElementById('gmail-refresh-btn')?.addEventListener('click', async () => {
      await this.refresh({ demoMode: this.demoMode, demoData: this.demoData });
      showToast('Gmail refreshed');
    });

    document.getElementById('gmail-compose-btn')?.addEventListener('click', () => {
      this.openCompose();
    });

    document.getElementById('reader-close-btn')?.addEventListener('click', () => this._closeReader());

    document.getElementById('reader-reply-btn')?.addEventListener('click', () => {
      const msg = this.messages.find((m) => m.id === this.selectedId);
      if (!msg) return;
      const subj = /^re:/i.test(msg.subject) ? msg.subject : `Re: ${msg.subject}`;
      this.openCompose({ to: msg.fromEmail || msg.from, subject: subj });
    });

    document.getElementById('reader-archive-btn')?.addEventListener('click', async () => {
      if (!this.selectedId) return;
      await this._archiveMessage(this.selectedId);
    });

    // Row actions & opening email in reader
    this.container?.addEventListener('click', async (e) => {
      const starBtn = e.target.closest('button[data-star]');
      if (starBtn) {
        e.stopPropagation();
        await this._toggleStar(starBtn.dataset.star);
        return;
      }

      const readBtn = e.target.closest('button[data-toggle-read]');
      if (readBtn) {
        e.stopPropagation();
        await this._toggleRead(readBtn.dataset.toggleRead);
        return;
      }

      const archBtn = e.target.closest('button[data-archive]');
      if (archBtn) {
        e.stopPropagation();
        await this._archiveMessage(archBtn.dataset.archive);
        return;
      }

      const trashBtn = e.target.closest('button[data-trash]');
      if (trashBtn) {
        e.stopPropagation();
        await this._trashMessage(trashBtn.dataset.trash);
        return;
      }

      if (e.target.closest('a')) return;

      const row = e.target.closest('.gmail-row[data-msg-id]');
      if (row) {
        await this._openReader(row.dataset.msgId);
      }
    });
  }

  _bindComposeModal() {
    const modal = document.getElementById('compose-modal');
    const close = () => modal?.classList.add('hidden');
    document.getElementById('close-compose-modal')?.addEventListener('click', close);
    document.getElementById('cancel-compose-btn')?.addEventListener('click', close);
    modal?.addEventListener('click', (e) => {
      if (e.target === modal) close();
    });

    document.getElementById('compose-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const to = document.getElementById('compose-to').value.trim();
      const subject = document.getElementById('compose-subject').value.trim();
      const body = document.getElementById('compose-body').value;
      if (!to || !subject) return;
      await this._sendEmail({ to, subject, body });
      close();
    });
  }

  openCompose({ to = '', subject = '', body = '' } = {}) {
    document.getElementById('compose-to').value = to;
    document.getElementById('compose-subject').value = subject;
    document.getElementById('compose-body').value = body;
    document.getElementById('compose-modal')?.classList.remove('hidden');
    setTimeout(() => {
      (to ? document.getElementById('compose-body') : document.getElementById('compose-to'))?.focus();
    }, 30);
  }

  async _sendEmail({ to, subject, body }) {
    if (googleAuth.isSignedIn()) {
      try {
        const mime = [
          `To: ${to}`,
          `Subject: ${subject}`,
          'Content-Type: text/plain; charset="UTF-8"',
          '',
          body,
        ].join('\r\n');
        await googleAuth.fetchJson('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
          method: 'POST',
          body: JSON.stringify({ raw: encodeBase64Url(mime) }),
        });
        showToast('Email sent via Gmail');
      } catch (err) {
        showToast(`Send failed: ${err.message}`);
      }
      return;
    }

    if (this.demoMode && this.demoData) {
      this.demoData.mail.unshift({
        id: `demo-sent-${Date.now()}`,
        category: 'primary',
        folder: 'sent',
        from: `To: ${to}`,
        fromEmail: to,
        subject,
        snippet: body.slice(0, 90),
        body,
        date: new Date().toISOString(),
        unread: false,
        starred: false,
      });
      this.render();
      showToast('Message sent (Demo Mode)');
    } else {
      showToast('Sign in with Google to send emails.');
    }
  }

  setFilter(text) {
    this.filterText = text.trim().toLowerCase();
    this.render();
  }

  async refresh({ demoMode, demoData }) {
    this.demoMode = demoMode;
    this.demoData = demoData;

    if (googleAuth.isSignedIn()) {
      await Promise.all([this._fetchLiveMessages(), this._fetchCategoryUnreadCounts()]);
      return;
    }

    if (demoMode && demoData) {
      this.messages = demoData.mail;
      this._recomputeDemoTabCounts();
      this.render();
      return;
    }

    this.messages = [];
    this.tabUnreadCounts = { primary: 0, promotions: 0, social: 0, updates: 0 };
    this._renderTabBadges();
    this.badge.textContent = '0';
    this.container.innerHTML =
      '<div class="empty-state">Sign in with Google to load your Gmail inbox (Primary, Promotions, Social, Updates).</div>';
  }

  _buildGmailQuery() {
    if (this.folder === 'unread') return 'in:inbox is:unread';
    if (this.folder === 'starred') return 'is:starred';
    if (this.folder === 'sent') return 'in:sent';
    if (this.folder === 'all') return '';
    return `in:inbox category:${this.category}`;
  }

  async _fetchCategoryUnreadCounts() {
    try {
      const results = await Promise.all(
        CATEGORIES.map(async (cat) => {
          const params = new URLSearchParams({ q: `in:inbox is:unread category:${cat}`, maxResults: '25' });
          const res = await googleAuth.fetchJson(`https://gmail.googleapis.com/gmail/v1/users/me/messages?${params}`);
          return [cat, (res.messages || []).length];
        })
      );
      for (const [cat, count] of results) {
        this.tabUnreadCounts[cat] = count;
      }
      this._renderTabBadges();
    } catch {
      // Non-critical badge update
    }
  }

  async _fetchLiveMessages() {
    this.container.innerHTML = '<div class="empty-state">Loading Gmail…</div>';
    try {
      const q = this._buildGmailQuery();
      const params = new URLSearchParams({ maxResults: '20' });
      if (q) params.set('q', q);

      const list = await googleAuth.fetchJson(`https://gmail.googleapis.com/gmail/v1/users/me/messages?${params}`);
      const ids = (list.messages || []).map((m) => m.id);
      if (!ids.length) {
        this.messages = [];
        this.render();
        return;
      }

      const details = await Promise.all(
        ids.map((id) =>
          googleAuth.fetchJson(
            `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(
              id
            )}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date`
          )
        )
      );

      this.messages = details.map((m) => {
        const headers = m.payload?.headers || [];
        const getH = (name) => headers.find((h) => h.name.toLowerCase() === name)?.value || '';
        const rawFrom = getH('from');
        const emailMatch = rawFrom.match(/<([^>]+)>/);
        const cleanFrom = rawFrom.replace(/<[^>]+>/g, '').replace(/"/g, '').trim() || rawFrom;
        const labels = m.labelIds || [];
        return {
          id: m.id,
          threadId: m.threadId,
          category: this.category,
          folder: this.folder,
          from: cleanFrom,
          fromEmail: emailMatch ? emailMatch[1] : cleanFrom,
          subject: getH('subject') || '(No subject)',
          snippet: this._decodeEntities(m.snippet || ''),
          body: null,
          date: getH('date') || new Date(Number(m.internalDate || Date.now())).toISOString(),
          unread: labels.includes('UNREAD'),
          starred: labels.includes('STARRED'),
        };
      });

      this.render();
    } catch (err) {
      this.container.innerHTML = `<div class="empty-state">Gmail error: ${escapeHtml(err.message)}</div>`;
    }
  }

  _decodeEntities(str) {
    const el = document.createElement('textarea');
    el.innerHTML = str;
    return el.value;
  }

  _recomputeDemoTabCounts() {
    const counts = { primary: 0, promotions: 0, social: 0, updates: 0 };
    for (const m of this.messages) {
      if (m.folder === 'inbox' && m.unread && counts[m.category] !== undefined) {
        counts[m.category]++;
      }
    }
    this.tabUnreadCounts = counts;
    this._renderTabBadges();
  }

  _renderTabBadges() {
    let totalUnread = 0;
    for (const cat of CATEGORIES) {
      const n = this.tabUnreadCounts[cat] || 0;
      totalUnread += n;
      const el = document.getElementById(`gtab-count-${cat}`);
      if (el) el.textContent = n > 0 ? `${n} new` : '';
    }
    if (this.badge) {
      this.badge.textContent = String(totalUnread);
      this.badge.classList.toggle('mail-alert', totalUnread > 0);
    }
  }

  async _toggleStar(msgId) {
    const msg = this.messages.find((m) => m.id === msgId);
    if (!msg) return;
    msg.starred = !msg.starred;
    this.render();

    if (googleAuth.isSignedIn()) {
      try {
        await googleAuth.fetchJson(
          `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(msgId)}/modify`,
          {
            method: 'POST',
            body: JSON.stringify(msg.starred ? { addLabelIds: ['STARRED'] } : { removeLabelIds: ['STARRED'] }),
          }
        );
      } catch (err) {
        msg.starred = !msg.starred;
        this.render();
        showToast(`Star update failed: ${err.message}`);
      }
    }
  }

  async _toggleRead(msgId, forceRead = null) {
    const msg = this.messages.find((m) => m.id === msgId);
    if (!msg) return;
    const nextUnread = forceRead === null ? !msg.unread : !forceRead;
    if (msg.unread === nextUnread) return;
    msg.unread = nextUnread;
    if (!googleAuth.isSignedIn()) this._recomputeDemoTabCounts();
    else {
      this.tabUnreadCounts[this.category] = Math.max(
        0,
        (this.tabUnreadCounts[this.category] || 0) + (nextUnread ? 1 : -1)
      );
      this._renderTabBadges();
    }
    this.render();

    if (googleAuth.isSignedIn()) {
      try {
        await googleAuth.fetchJson(
          `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(msgId)}/modify`,
          {
            method: 'POST',
            body: JSON.stringify(nextUnread ? { addLabelIds: ['UNREAD'] } : { removeLabelIds: ['UNREAD'] }),
          }
        );
      } catch (err) {
        msg.unread = !nextUnread;
        this.render();
        showToast(`Failed to update read status: ${err.message}`);
      }
    }
  }

  async _archiveMessage(msgId) {
    const idx = this.messages.findIndex((m) => m.id === msgId);
    if (idx === -1) return;
    const removed = this.messages[idx];
    this.messages.splice(idx, 1);
    if (this.selectedId === msgId) this._closeReader();
    if (!googleAuth.isSignedIn()) this._recomputeDemoTabCounts();
    this.render();

    if (googleAuth.isSignedIn()) {
      try {
        await googleAuth.fetchJson(
          `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(msgId)}/modify`,
          {
            method: 'POST',
            body: JSON.stringify({ removeLabelIds: ['INBOX'] }),
          }
        );
        showToast('Conversation archived');
      } catch (err) {
        this.messages.splice(idx, 0, removed);
        this.render();
        showToast(`Archive failed: ${err.message}`);
      }
    } else {
      showToast('Archived (Demo Mode)');
    }
  }

  async _trashMessage(msgId) {
    const idx = this.messages.findIndex((m) => m.id === msgId);
    if (idx === -1) return;
    const removed = this.messages[idx];
    this.messages.splice(idx, 1);
    if (this.selectedId === msgId) this._closeReader();
    if (!googleAuth.isSignedIn()) this._recomputeDemoTabCounts();
    this.render();

    if (googleAuth.isSignedIn()) {
      try {
        await googleAuth.fetchJson(
          `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(msgId)}/trash`,
          { method: 'POST' }
        );
        showToast('Moved to Trash');
      } catch (err) {
        this.messages.splice(idx, 0, removed);
        this.render();
        showToast(`Delete failed: ${err.message}`);
      }
    } else {
      showToast('Moved to Trash (Demo Mode)');
    }
  }

  async _openReader(msgId) {
    const msg = this.messages.find((m) => m.id === msgId);
    if (!msg) return;
    this.selectedId = msgId;

    this.workspaceEl?.classList.add('reading');
    this.readerEl?.classList.remove('hidden');

    document.getElementById('reader-subject').textContent = msg.subject;
    document.getElementById('reader-from').textContent = msg.fromEmail && msg.fromEmail !== msg.from
      ? `${msg.from} <${msg.fromEmail}>`
      : msg.from;
    document.getElementById('reader-date').textContent = new Date(msg.date).toLocaleString([], {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
    document.getElementById('reader-open-gmail').href =
      `https://mail.google.com/mail/u/0/#inbox/${encodeURIComponent(msg.threadId || msg.id)}`;

    const bodyEl = document.getElementById('reader-body');
    if (msg.body) {
      bodyEl.textContent = msg.body;
    } else if (googleAuth.isSignedIn()) {
      bodyEl.textContent = 'Loading full message…';
      try {
        const full = await googleAuth.fetchJson(
          `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(msgId)}?format=full`
        );
        const text = extractPlainBody(full.payload) || msg.snippet;
        msg.body = text;
        if (this.selectedId === msgId) bodyEl.textContent = text;
      } catch {
        bodyEl.textContent = msg.snippet;
      }
    } else {
      bodyEl.textContent = msg.snippet;
    }

    if (msg.unread) {
      await this._toggleRead(msgId, true);
    } else {
      this.render();
    }
  }

  _closeReader() {
    this.selectedId = null;
    this.workspaceEl?.classList.remove('reading');
    this.readerEl?.classList.add('hidden');
    this.render();
  }

  render() {
    if (!googleAuth.isSignedIn()) {
      this._recomputeDemoTabCounts();
    }

    const visible = this.messages.filter((m) => {
      if (!googleAuth.isSignedIn()) {
        if (this.folder === 'inbox') {
          if (m.folder !== 'inbox' || m.category !== this.category) return false;
        } else if (this.folder === 'unread') {
          if (m.folder !== 'inbox' || !m.unread) return false;
        } else if (this.folder === 'starred') {
          if (!m.starred) return false;
        } else if (this.folder === 'sent') {
          if (m.folder !== 'sent') return false;
        }
      }
      if (this.filterText) {
        const hay = `${m.from} ${m.subject} ${m.snippet}`.toLowerCase();
        if (!hay.includes(this.filterText)) return false;
      }
      return true;
    });

    if (!visible.length) {
      this.container.innerHTML = `<div class="empty-state">${
        this.filterText
          ? 'No matching emails.'
          : `Your ${this.folder === 'inbox' ? this.category : this.folder} tab is empty.`
      }</div>`;
      return;
    }

    this.container.innerHTML = visible
      .map((m) => {
        const gmailUrl = `https://mail.google.com/mail/u/0/#inbox/${encodeURIComponent(m.threadId || m.id)}`;
        return `
          <div class="gmail-row ${m.unread ? 'unread' : ''} ${m.id === this.selectedId ? 'selected' : ''}" data-msg-id="${escapeHtml(m.id)}">
            <button type="button" class="gmail-star ${m.starred ? 'starred' : ''}" data-star="${escapeHtml(m.id)}" title="${m.starred ? 'Unstar' : 'Star'}" aria-label="Star email">${m.starred ? '★' : '☆'}</button>
            <div class="gmail-sender">${escapeHtml(m.from)}</div>
            <div class="gmail-line">
              <span class="gmail-subject">${escapeHtml(m.subject)}</span>
              <span class="gmail-snippet">– ${escapeHtml(m.snippet)}</span>
            </div>
            <div class="gmail-row-right">
              <span class="gmail-date">${escapeHtml(formatRelativeTime(m.date))}</span>
              <div class="gmail-hover-actions">
                <button type="button" class="icon-btn-xs" data-archive="${escapeHtml(m.id)}" title="Archive">
                  <svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <polyline points="21 8 21 21 3 21 3 8"></polyline>
                    <rect x="1" y="3" width="22" height="5"></rect>
                    <line x1="10" y1="12" x2="14" y2="12"></line>
                  </svg>
                </button>
                <button type="button" class="icon-btn-xs" data-trash="${escapeHtml(m.id)}" title="Delete">
                  <svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <polyline points="3 6 5 6 21 6"></polyline>
                    <path d="M19 6l-1 14H6L5 6"></path>
                    <path d="M10 11v6M14 11v6"></path>
                  </svg>
                </button>
                <button type="button" class="icon-btn-xs" data-toggle-read="${escapeHtml(m.id)}" title="${m.unread ? 'Mark as read' : 'Mark as unread'}">
                  <svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <rect x="2" y="4" width="20" height="16" rx="2"></rect>
                    <path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"></path>
                  </svg>
                </button>
                <a class="icon-btn-xs" href="${gmailUrl}" target="_blank" rel="noopener noreferrer" title="Open in Gmail">
                  <svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path>
                    <polyline points="15 3 21 3 21 9"></polyline>
                    <line x1="10" y1="14" x2="21" y2="3"></line>
                  </svg>
                </a>
              </div>
            </div>
          </div>
        `;
      })
      .join('');
  }
}
