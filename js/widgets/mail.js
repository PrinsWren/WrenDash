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

function parseFromHeader(rawFrom) {
  const emailMatch = (rawFrom || '').match(/<([^>]+)>/);
  const email = emailMatch ? emailMatch[1].trim() : (rawFrom || '').trim();
  const cleanName = (rawFrom || '').replace(/<[^>]+>/g, '').replace(/"/g, '').trim() || email;
  return { name: cleanName, email };
}

export class MailWidget {
  constructor() {
    this.folder = 'inbox'; // 'inbox' | 'unread' | 'starred' | 'sent' | 'all'
    this.category = 'primary'; // 'primary' | 'promotions' | 'social' | 'updates'
    this.threads = [];
    this.nextPageToken = null;
    this._loadingMore = false;
    this.cache = new Map(); // `${folder}:${category}` -> { threads, nextPageToken, fetchedAt }
    this.threadMetaCache = new Map(); // threadId -> raw Gmail metadata thread object
    this._fetchSeq = 0;
    this.tabUnreadCounts = {
      primary: { count: 0, more: false },
      promotions: { count: 0, more: false },
      social: { count: 0, more: false },
      updates: { count: 0, more: false },
    };
    this.selectedId = null;
    this.replyThreadId = null;
    this.filterText = '';
    this.demoMode = true;
    this.demoData = null;

    this.container = document.getElementById('mail-content');
    this.badge = document.getElementById('badge-mail');
    this.tabsBar = document.getElementById('gmail-category-tabs');
    this.folderToggle = document.getElementById('gmail-folder-toggle');
    this.workspaceEl = document.getElementById('gmail-workspace');
    this.readerEl = document.getElementById('gmail-reader');
    this.loadingBar = document.getElementById('gmail-loading-bar');

    this._bindControls();
    this._bindComposeModal();
  }

  _bindControls() {
    this.tabsBar?.addEventListener('click', async (e) => {
      const tab = e.target.closest('button[data-category]');
      if (!tab) return;
      const nextCat = tab.dataset.category;
      if (nextCat === this.category && this.folder === 'inbox') return;
      this.category = nextCat;
      this.tabsBar.querySelectorAll('.gmail-tab').forEach((b) => {
        const active = b === tab;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', String(active));
      });
      this._closeReader();
      if (googleAuth.isSignedIn()) {
        await this._loadActiveView({ forceRefresh: false });
      } else {
        this.render();
      }
    });

    this.folderToggle?.addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-folder]');
      if (!btn) return;
      const nextFolder = btn.dataset.folder;
      if (nextFolder === this.folder) return;
      this.folder = nextFolder;
      this.folderToggle.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === btn));
      this.tabsBar?.classList.toggle('hidden', this.folder !== 'inbox');
      this._closeReader();
      if (googleAuth.isSignedIn()) {
        await this._loadActiveView({ forceRefresh: false });
      } else {
        this.render();
      }
    });

    document.getElementById('gmail-refresh-btn')?.addEventListener('click', async () => {
      this.cache.clear();
      this.threadMetaCache.clear();
      await this.refresh({ demoMode: this.demoMode, demoData: this.demoData });
      showToast('Gmail refreshed');
    });

    document.getElementById('gmail-compose-btn')?.addEventListener('click', () => {
      this.openCompose();
    });

    document.getElementById('reader-close-btn')?.addEventListener('click', () => this._closeReader());

    document.getElementById('reader-reply-btn')?.addEventListener('click', () => {
      const thread = this.threads.find((t) => t.id === this.selectedId);
      if (!thread) return;
      const subj = /^re:/i.test(thread.subject) ? thread.subject : `Re: ${thread.subject}`;
      this.openCompose({
        to: thread.replyToEmail || thread.fromEmail || thread.from,
        subject: subj,
        threadId: thread.id,
      });
    });

    document.getElementById('reader-archive-btn')?.addEventListener('click', async () => {
      if (!this.selectedId) return;
      await this._archiveThread(this.selectedId);
    });

    // Expand/collapse stacked messages inside conversation reader
    document.getElementById('reader-body')?.addEventListener('click', (e) => {
      const head = e.target.closest('.thread-msg-head');
      if (!head) return;
      head.closest('.thread-msg')?.classList.toggle('collapsed');
    });

    // Row actions & opening thread in reader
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
        await this._archiveThread(archBtn.dataset.archive);
        return;
      }

      const trashBtn = e.target.closest('button[data-trash]');
      if (trashBtn) {
        e.stopPropagation();
        await this._trashThread(trashBtn.dataset.trash);
        return;
      }

      const loadMoreBtn = e.target.closest('button[data-load-more]');
      if (loadMoreBtn) {
        e.stopPropagation();
        await this._loadMoreThreads();
        return;
      }

      if (e.target.closest('a')) return;

      const row = e.target.closest('.gmail-row[data-thread-id]');
      if (row) {
        await this._openReader(row.dataset.threadId);
      }
    });
  }

  _bindComposeModal() {
    const modal = document.getElementById('compose-modal');
    const close = () => {
      this.replyThreadId = null;
      modal?.classList.add('hidden');
    };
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
      const threadId = this.replyThreadId;
      if (!to || !subject) return;
      await this._sendEmail({ to, subject, body, threadId });
      close();
    });
  }

  openCompose({ to = '', subject = '', body = '', threadId = null } = {}) {
    this.replyThreadId = threadId;
    document.getElementById('compose-title').textContent = threadId ? 'Reply' : 'New Message';
    document.getElementById('compose-to').value = to;
    document.getElementById('compose-subject').value = subject;
    document.getElementById('compose-body').value = body;
    document.getElementById('compose-modal')?.classList.remove('hidden');
    setTimeout(() => {
      (to ? document.getElementById('compose-body') : document.getElementById('compose-to'))?.focus();
    }, 30);
  }

  async _sendEmail({ to, subject, body, threadId = null }) {
    if (googleAuth.isSignedIn()) {
      try {
        const mime = [
          `To: ${to}`,
          `Subject: ${subject}`,
          'Content-Type: text/plain; charset="UTF-8"',
          '',
          body,
        ].join('\r\n');
        const payload = { raw: encodeBase64Url(mime) };
        if (threadId) payload.threadId = threadId;
        await googleAuth.fetchJson('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        showToast(threadId ? 'Reply sent in thread' : 'Email sent via Gmail');
        if (threadId && this.selectedId === threadId) {
          const t = this.threads.find((item) => item.id === threadId);
          if (t) t.fullMessages = null;
          await this._openReader(threadId);
        }
      } catch (err) {
        showToast(`Send failed: ${err.message}`);
      }
      return;
    }

    if (this.demoMode && this.demoData) {
      if (threadId) {
        const t = this.threads.find((item) => item.id === threadId);
        if (t) {
          t.messages = t.messages || [{ from: t.from, date: t.date, body: t.body || t.snippet }];
          t.messages.push({ from: 'me', date: new Date().toISOString(), body });
          t.messageCount = t.messages.length;
          t.date = new Date().toISOString();
          t.snippet = body.slice(0, 90);
          if (!t.from.includes('me')) t.from = `${t.from}, me`;
          this.render();
          await this._openReader(threadId);
          showToast('Reply added to thread (Demo Mode)');
          return;
        }
      }
      this.demoData.mail.unshift({
        id: `demo-sent-${Date.now()}`,
        category: 'primary',
        folder: 'sent',
        from: `To: ${to}`,
        fromEmail: to,
        subject,
        snippet: body.slice(0, 90),
        body,
        messageCount: 1,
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
      await Promise.all([this._loadActiveView({ forceRefresh: true }), this._fetchCategoryUnreadCounts()]);
      return;
    }

    this.cache.clear();
    this.threadMetaCache.clear();
    this._setLoading(false);

    if (demoMode && demoData) {
      this.threads = demoData.mail;
      this.nextPageToken = null;
      this._recomputeDemoTabCounts();
      this.render();
      return;
    }

    this.threads = [];
    this.nextPageToken = null;
    this.tabUnreadCounts = {
      primary: { count: 0, more: false },
      promotions: { count: 0, more: false },
      social: { count: 0, more: false },
      updates: { count: 0, more: false },
    };
    this._renderTabBadges();
    this.badge.textContent = '0';
    this.container.innerHTML =
      '<div class="empty-state">Sign in with Google to load your Gmail threads (Primary, Promotions, Social, Updates).</div>';
  }

  _viewKey(folder = this.folder, category = this.category) {
    return folder === 'inbox' ? `inbox:${category}` : folder;
  }

  _setLoading(active) {
    this.loadingBar?.classList.toggle('active', Boolean(active));
    this.container?.classList.toggle('is-loading', Boolean(active));
  }

  _buildGmailQuery(folder = this.folder, category = this.category) {
    if (folder === 'unread') return 'in:inbox is:unread';
    if (folder === 'starred') return 'is:starred';
    if (folder === 'sent') return 'in:sent';
    if (folder === 'all') return '';
    return `in:inbox category:${category}`;
  }

  async _fetchCategoryUnreadCounts() {
    try {
      const results = await Promise.all(
        CATEGORIES.map(async (cat) => {
          const params = new URLSearchParams({ q: `in:inbox is:unread category:${cat}`, maxResults: '100' });
          const res = await googleAuth.fetchJson(`https://gmail.googleapis.com/gmail/v1/users/me/threads?${params}`);
          return [cat, { count: (res.threads || []).length, more: Boolean(res.nextPageToken) }];
        })
      );
      for (const [cat, info] of results) {
        this.tabUnreadCounts[cat] = info;
      }
      this._renderTabBadges();
    } catch {
      // Non-critical badge update
    }
  }

  async _fetchThreadMetaWithBackoff(id) {
    const url = `https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(
      id
    )}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date`;
    try {
      const data = await googleAuth.fetchJson(url);
      this.threadMetaCache.set(id, data);
      return data;
    } catch (err) {
      if (err.status === 429) {
        await new Promise((r) => setTimeout(r, 1200));
        const data = await googleAuth.fetchJson(url);
        this.threadMetaCache.set(id, data);
        return data;
      }
      throw err;
    }
  }

  async _fetchThreadsFor(folder, category, pageToken = null) {
    const q = this._buildGmailQuery(folder, category);
    const params = new URLSearchParams({ maxResults: '15' });
    if (q) params.set('q', q);
    if (pageToken) params.set('pageToken', pageToken);

    const list = await googleAuth.fetchJson(`https://gmail.googleapis.com/gmail/v1/users/me/threads?${params}`);
    const ids = (list.threads || []).map((t) => t.id);
    const nextPageToken = list.nextPageToken || null;
    if (!ids.length) return { threads: [], nextPageToken: null };

    // Reuse cached thread metadata where possible and throttle new fetches in small chunks of 5
    const detailsMap = new Map();
    const toFetch = [];
    for (const id of ids) {
      if (this.threadMetaCache.has(id)) {
        detailsMap.set(id, this.threadMetaCache.get(id));
      } else {
        toFetch.push(id);
      }
    }

    const CHUNK = 5;
    for (let i = 0; i < toFetch.length; i += CHUNK) {
      const batch = toFetch.slice(i, i + CHUNK);
      const batchResults = await Promise.all(batch.map((id) => this._fetchThreadMetaWithBackoff(id)));
      batch.forEach((id, idx) => detailsMap.set(id, batchResults[idx]));
      if (i + CHUNK < toFetch.length) {
        await new Promise((r) => setTimeout(r, 140));
      }
    }

    const details = ids.map((id) => detailsMap.get(id)).filter(Boolean);
    const myEmail = (googleAuth.userEmail || '').toLowerCase();

    const threads = details.map((t) => {
      const msgs = t.messages || [];
      const first = msgs[0] || {};
      const last = msgs[msgs.length - 1] || first;
      const getH = (m, name) =>
        (m.payload?.headers || []).find((h) => h.name.toLowerCase() === name)?.value || '';

      // Build Gmail-style combined participant list (e.g. "Sam, me")
      const participants = [];
      let replyToEmail = '';
      for (const m of msgs) {
        const parsed = parseFromHeader(getH(m, 'from'));
        const isMe = myEmail && parsed.email.toLowerCase() === myEmail;
        const display = isMe ? 'me' : parsed.name.split(/\s+/)[0] || parsed.name;
        if (!isMe && parsed.email) replyToEmail = parsed.email;
        const label = msgs.length === 1 ? (isMe ? 'me' : parsed.name) : display;
        if (!participants.includes(label)) participants.push(label);
      }

      const firstFrom = parseFromHeader(getH(first, 'from'));
      const subject = getH(first, 'subject') || getH(last, 'subject') || '(No subject)';
      const date = getH(last, 'date') || new Date(Number(last.internalDate || Date.now())).toISOString();
      const unread = msgs.some((m) => (m.labelIds || []).includes('UNREAD'));
      const starred = msgs.some((m) => (m.labelIds || []).includes('STARRED'));

      return {
        id: t.id,
        category,
        folder,
        from: participants.slice(0, 3).join(', ') || firstFrom.name,
        fromEmail: firstFrom.email,
        replyToEmail: replyToEmail || firstFrom.email,
        subject,
        snippet: this._decodeEntities(last.snippet || t.snippet || ''),
        messageCount: msgs.length,
        fullMessages: null,
        date,
        unread,
        starred,
      };
    });

    return { threads, nextPageToken };
  }

  async _loadActiveView({ forceRefresh = false } = {}) {
    const folder = this.folder;
    const category = this.category;
    const key = this._viewKey(folder, category);
    const seq = ++this._fetchSeq;
    const cached = this.cache.get(key);
    this._loadingMore = false;

    if (cached && !forceRefresh) {
      // Instant render from cache — zero delay, zero layout shift!
      this.threads = cached.threads;
      this.nextPageToken = cached.nextPageToken || null;
      this.render();
      if (this.container) this.container.scrollTop = 0;
      if (Date.now() - cached.fetchedAt < 5 * 60 * 1000) {
        this._setLoading(false);
        return;
      }
      // Silently refresh stale cache in the background without wiping rows
      this._setLoading(true);
      try {
        const fresh = await this._fetchThreadsFor(folder, category);
        this.cache.set(key, { ...fresh, fetchedAt: Date.now() });
        if (seq === this._fetchSeq) {
          this.threads = fresh.threads;
          this.nextPageToken = fresh.nextPageToken;
          this.render();
        }
      } catch {
        // Keep showing cached threads
      } finally {
        if (seq === this._fetchSeq) this._setLoading(false);
      }
      return;
    }

    // Not cached yet (or forced refresh): show non-shifting loading bar and preserve height
    this._setLoading(true);
    if (!this.threads.length) {
      this.container.innerHTML = '<div class="empty-state">Loading Gmail…</div>';
    }
    try {
      const page = await this._fetchThreadsFor(folder, category);
      this.cache.set(key, { ...page, fetchedAt: Date.now() });
      if (seq === this._fetchSeq) {
        this.threads = page.threads;
        this.nextPageToken = page.nextPageToken;
        this.render();
        if (this.container) this.container.scrollTop = 0;
      }
    } catch (err) {
      if (seq === this._fetchSeq) {
        this.container.innerHTML = `<div class="empty-state">Gmail error: ${escapeHtml(err.message)}</div>`;
      }
    } finally {
      if (seq === this._fetchSeq) this._setLoading(false);
    }
  }

  async _loadMoreThreads() {
    if (!this.nextPageToken || this._loadingMore || !googleAuth.isSignedIn()) return;
    const folder = this.folder;
    const category = this.category;
    const key = this._viewKey(folder, category);
    const seq = this._fetchSeq;
    const prevScrollTop = this.container?.scrollTop || 0;

    this._loadingMore = true;
    this.loadingBar?.classList.add('active');
    const footerBtn = this.container?.querySelector('button[data-load-more]');
    if (footerBtn) {
      footerBtn.disabled = true;
      footerBtn.textContent = 'Loading more…';
    }

    try {
      const page = await this._fetchThreadsFor(folder, category, this.nextPageToken);
      if (seq !== this._fetchSeq) return;
      const existingIds = new Set(this.threads.map((t) => t.id));
      const appended = page.threads.filter((t) => !existingIds.has(t.id));
      this.threads = [...this.threads, ...appended];
      this.nextPageToken = page.nextPageToken;
      this.cache.set(key, {
        threads: this.threads,
        nextPageToken: this.nextPageToken,
        fetchedAt: Date.now(),
      });
      this.render();
      if (this.container) this.container.scrollTop = prevScrollTop;
    } catch (err) {
      if (err.status === 429 || /quota/i.test(err.message || '')) {
        showToast('Gmail rate limit reached — wait a few seconds and click Load more.');
      } else {
        showToast(`Could not load more emails: ${err.message}`);
      }
      this.render();
    } finally {
      this._loadingMore = false;
      this.loadingBar?.classList.remove('active');
    }
  }

  _decodeEntities(str) {
    const el = document.createElement('textarea');
    el.innerHTML = str;
    return el.value;
  }

  _recomputeDemoTabCounts() {
    const counts = {
      primary: { count: 0, more: false },
      promotions: { count: 0, more: false },
      social: { count: 0, more: false },
      updates: { count: 0, more: false },
    };
    for (const t of this.threads) {
      if (t.folder === 'inbox' && t.unread && counts[t.category] !== undefined) {
        counts[t.category].count++;
      }
    }
    this.tabUnreadCounts = counts;
    this._renderTabBadges();
  }

  _renderTabBadges() {
    let totalUnread = 0;
    let hasMore = false;
    for (const cat of CATEGORIES) {
      const info = this.tabUnreadCounts[cat] || { count: 0, more: false };
      const n = info.count || 0;
      totalUnread += n;
      if (info.more) hasMore = true;
      const el = document.getElementById(`gtab-count-${cat}`);
      if (el) el.textContent = n > 0 ? `${n}${info.more ? '+' : ''} unread` : '';
    }
    if (this.badge) {
      this.badge.textContent = `${totalUnread}${hasMore ? '+' : ''}`;
      this.badge.classList.toggle('mail-alert', totalUnread > 0);
    }
  }

  async _toggleStar(threadId) {
    const t = this.threads.find((item) => item.id === threadId);
    if (!t) return;
    t.starred = !t.starred;
    this.cache.delete('starred');
    this.threadMetaCache.delete(threadId);
    this.render();

    if (googleAuth.isSignedIn()) {
      try {
        await googleAuth.fetchJson(
          `https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(threadId)}/modify`,
          {
            method: 'POST',
            body: JSON.stringify(t.starred ? { addLabelIds: ['STARRED'] } : { removeLabelIds: ['STARRED'] }),
          }
        );
      } catch (err) {
        t.starred = !t.starred;
        this.render();
        showToast(`Star update failed: ${err.message}`);
      }
    }
  }

  async _toggleRead(threadId, forceRead = null) {
    const t = this.threads.find((item) => item.id === threadId);
    if (!t) return;
    const nextUnread = forceRead === null ? !t.unread : !forceRead;
    if (t.unread === nextUnread) return;
    t.unread = nextUnread;
    this.cache.delete('unread');
    this.threadMetaCache.delete(threadId);
    if (!googleAuth.isSignedIn()) this._recomputeDemoTabCounts();
    else {
      const info = this.tabUnreadCounts[this.category] || { count: 0, more: false };
      info.count = Math.max(0, (info.count || 0) + (nextUnread ? 1 : -1));
      this.tabUnreadCounts[this.category] = info;
      this._renderTabBadges();
    }
    this.render();

    if (googleAuth.isSignedIn()) {
      try {
        await googleAuth.fetchJson(
          `https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(threadId)}/modify`,
          {
            method: 'POST',
            body: JSON.stringify(nextUnread ? { addLabelIds: ['UNREAD'] } : { removeLabelIds: ['UNREAD'] }),
          }
        );
      } catch (err) {
        t.unread = !nextUnread;
        this.render();
        showToast(`Failed to update read status: ${err.message}`);
      }
    }
  }

  async _archiveThread(threadId) {
    const idx = this.threads.findIndex((item) => item.id === threadId);
    if (idx === -1) return;
    const removed = this.threads[idx];
    this.threads.splice(idx, 1);
    this.cache.delete('unread');
    this.cache.delete('all');
    this.threadMetaCache.delete(threadId);
    if (this.selectedId === threadId) this._closeReader();
    if (!googleAuth.isSignedIn()) this._recomputeDemoTabCounts();
    this.render();

    if (googleAuth.isSignedIn()) {
      try {
        await googleAuth.fetchJson(
          `https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(threadId)}/modify`,
          {
            method: 'POST',
            body: JSON.stringify({ removeLabelIds: ['INBOX'] }),
          }
        );
        showToast('Conversation archived');
      } catch (err) {
        this.threads.splice(idx, 0, removed);
        this.render();
        showToast(`Archive failed: ${err.message}`);
      }
    } else {
      showToast('Archived (Demo Mode)');
    }
  }

  async _trashThread(threadId) {
    const idx = this.threads.findIndex((item) => item.id === threadId);
    if (idx === -1) return;
    const removed = this.threads[idx];
    this.threads.splice(idx, 1);
    this.cache.delete('unread');
    this.cache.delete('all');
    this.threadMetaCache.delete(threadId);
    if (this.selectedId === threadId) this._closeReader();
    if (!googleAuth.isSignedIn()) this._recomputeDemoTabCounts();
    this.render();

    if (googleAuth.isSignedIn()) {
      try {
        await googleAuth.fetchJson(
          `https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(threadId)}/trash`,
          { method: 'POST' }
        );
        showToast('Conversation moved to Trash');
      } catch (err) {
        this.threads.splice(idx, 0, removed);
        this.render();
        showToast(`Delete failed: ${err.message}`);
      }
    } else {
      showToast('Moved to Trash (Demo Mode)');
    }
  }

  async _openReader(threadId) {
    const t = this.threads.find((item) => item.id === threadId);
    if (!t) return;
    this.selectedId = threadId;

    this.workspaceEl?.classList.add('reading');
    this.readerEl?.classList.remove('hidden');

    document.getElementById('reader-subject').textContent = t.subject;
    document.getElementById('reader-from').textContent = t.from;
    document.getElementById('reader-date').textContent =
      t.messageCount > 1 ? `${t.messageCount} messages` : formatRelativeTime(t.date);
    document.getElementById('reader-open-gmail').href =
      `https://mail.google.com/mail/u/0/#inbox/${encodeURIComponent(t.id)}`;

    const bodyEl = document.getElementById('reader-body');
    if (bodyEl) bodyEl.scrollTop = 0;

    if (googleAuth.isSignedIn()) {
      if (!t.fullMessages) {
        bodyEl.innerHTML = '<div class="empty-state">Loading conversation…</div>';
        try {
          const full = await googleAuth.fetchJson(
            `https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(threadId)}?format=full`
          );
          t.fullMessages = (full.messages || []).map((m) => {
            const getH = (name) =>
              (m.payload?.headers || []).find((h) => h.name.toLowerCase() === name)?.value || '';
            const fromParsed = parseFromHeader(getH('from'));
            return {
              from: fromParsed.name,
              date: getH('date') || new Date(Number(m.internalDate || Date.now())).toISOString(),
              snippet: this._decodeEntities(m.snippet || ''),
              body: extractPlainBody(m.payload) || this._decodeEntities(m.snippet || ''),
            };
          });
        } catch {
          t.fullMessages = [{ from: t.from, date: t.date, snippet: t.snippet, body: t.snippet }];
        }
      }
      if (this.selectedId === threadId) {
        this._renderThreadMessages(bodyEl, t.fullMessages);
      }
    } else {
      const chain = t.messages || [{ from: t.from, date: t.date, snippet: t.snippet, body: t.body || t.snippet }];
      this._renderThreadMessages(bodyEl, chain);
    }

    if (t.unread) {
      await this._toggleRead(threadId, true);
    } else {
      this.render();
    }
  }

  _renderThreadMessages(container, msgs) {
    if (!msgs || !msgs.length) {
      container.innerHTML = '<div class="empty-state">Empty conversation.</div>';
      return;
    }
    container.innerHTML = msgs
      .map((m, idx) => {
        const isLast = idx === msgs.length - 1;
        const when = new Date(m.date).toLocaleString([], {
          month: 'short',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
        });
        return `
          <div class="thread-msg ${isLast ? '' : 'collapsed'}">
            <div class="thread-msg-head" title="Click to expand or collapse">
              <strong>${escapeHtml(m.from)}</strong>
              <span class="muted tiny">${escapeHtml(when)}</span>
            </div>
            <div class="thread-msg-snippet">${escapeHtml(m.snippet || (m.body || '').slice(0, 100))}</div>
            <div class="thread-msg-body">${escapeHtml(m.body || '')}</div>
          </div>
        `;
      })
      .join('');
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

    const visible = this.threads.filter((t) => {
      if (!googleAuth.isSignedIn()) {
        if (this.folder === 'inbox') {
          if (t.folder !== 'inbox' || t.category !== this.category) return false;
        } else if (this.folder === 'unread') {
          if (t.folder !== 'inbox' || !t.unread) return false;
        } else if (this.folder === 'starred') {
          if (!t.starred) return false;
        } else if (this.folder === 'sent') {
          if (t.folder !== 'sent') return false;
        }
      }
      if (this.filterText) {
        const hay = `${t.from} ${t.subject} ${t.snippet}`.toLowerCase();
        if (!hay.includes(this.filterText)) return false;
      }
      return true;
    });

    if (!visible.length) {
      this.container.innerHTML = `<div class="empty-state">${
        this.filterText
          ? 'No matching conversations.'
          : `Your ${this.folder === 'inbox' ? this.category : this.folder} view is empty.`
      }</div>`;
      return;
    }

    const rowsHtml = visible
      .map((t) => {
        const gmailUrl = `https://mail.google.com/mail/u/0/#inbox/${encodeURIComponent(t.id)}`;
        const countBadge =
          t.messageCount > 1 ? `<span class="gmail-thread-count">${t.messageCount}</span>` : '';
        return `
          <div class="gmail-row ${t.unread ? 'unread' : ''} ${t.id === this.selectedId ? 'selected' : ''}" data-thread-id="${escapeHtml(t.id)}">
            <button type="button" class="gmail-star ${t.starred ? 'starred' : ''}" data-star="${escapeHtml(t.id)}" title="${t.starred ? 'Unstar' : 'Star'}" aria-label="Star conversation">${t.starred ? '★' : '☆'}</button>
            <div class="gmail-sender">
              <span class="gmail-sender-name">${escapeHtml(t.from)}</span>
              ${countBadge}
            </div>
            <div class="gmail-line">
              <span class="gmail-subject">${escapeHtml(t.subject)}</span>
              <span class="gmail-snippet">– ${escapeHtml(t.snippet)}</span>
            </div>
            <div class="gmail-row-right">
              <span class="gmail-date">${escapeHtml(formatRelativeTime(t.date))}</span>
              <div class="gmail-hover-actions">
                <button type="button" class="icon-btn-xs" data-archive="${escapeHtml(t.id)}" title="Archive">
                  <svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <polyline points="21 8 21 21 3 21 3 8"></polyline>
                    <rect x="1" y="3" width="22" height="5"></rect>
                    <line x1="10" y1="12" x2="14" y2="12"></line>
                  </svg>
                </button>
                <button type="button" class="icon-btn-xs" data-trash="${escapeHtml(t.id)}" title="Delete">
                  <svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <polyline points="3 6 5 6 21 6"></polyline>
                    <path d="M19 6l-1 14H6L5 6"></path>
                    <path d="M10 11v6M14 11v6"></path>
                  </svg>
                </button>
                <button type="button" class="icon-btn-xs" data-toggle-read="${escapeHtml(t.id)}" title="${t.unread ? 'Mark as read' : 'Mark as unread'}" aria-label="${t.unread ? 'Mark as read' : 'Mark as unread'}">
                  ${
                    t.unread
                      ? `<svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                          <path d="M21.2 8.4c.5.38.8.97.8 1.6v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V10a2 2 0 0 1 .8-1.6l8-6a2 2 0 0 1 2.4 0l8 6Z"></path>
                          <path d="m22 10-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 10"></path>
                        </svg>`
                      : `<svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                          <rect x="2" y="4" width="20" height="16" rx="2"></rect>
                          <path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"></path>
                          <circle cx="19" cy="5" r="3" fill="currentColor" stroke="none"></circle>
                        </svg>`
                  }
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

    const loadMoreHtml =
      googleAuth.isSignedIn() && this.nextPageToken
        ? `<div class="gmail-load-more">
            <span class="muted tiny">Showing ${visible.length} conversations</span>
            <button type="button" class="btn btn-subtle btn-xs" data-load-more>Load more</button>
          </div>`
        : '';

    this.container.innerHTML = `${rowsHtml}${loadMoreHtml}`;
  }
}
