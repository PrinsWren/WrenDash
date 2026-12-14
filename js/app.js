import { APP_CONFIG } from './config.js';
import { googleAuth } from './auth.js';
import { extensionBridge } from './bridge.js';
import { createDemoData } from './demo-data.js';
import { loadJSON, saveJSON, showToast } from './utils.js';
import { CalendarWidget } from './widgets/calendar.js';
import { TasksWidget } from './widgets/tasks.js';
import { MailWidget } from './widgets/mail.js';
import { KeepWidget } from './widgets/keep.js';
import { SpotifyController } from './widgets/spotify.js';

const SETTINGS_KEY = 'daily_hub_settings_v2';
const COLLAPSED_KEY = 'daily_hub_panels_v2';
const THEME_KEY = 'daily_hub_theme_v1';

const DEFAULT_SETTINGS = {
  googleClientId: '',
  spotifyClientId: '',
  demoMode: true,
};

function todayYmd() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

class DailyWorkspaceApp {
  constructor() {
    this.settings = { ...DEFAULT_SETTINGS, ...loadJSON(SETTINGS_KEY, {}) };
    this.collapsed = loadJSON(COLLAPSED_KEY, { mail: false, tasks: false, keep: false, sidebarHidden: false });
    this.demoData = createDemoData();
    this.createType = 'event';
    this.selectedEventColor = { hex: '#38bdf8', id: '7' };

    this.tasksWidget = new TasksWidget({
      onTasksChanged: () => this.calendarWidget?.render(),
    });

    this.calendarWidget = new CalendarWidget({
      getTasks: () => this.tasksWidget.getTasks(),
      onToggleTask: (id, done) => this.tasksWidget.toggleTask(id, done),
      onRequestCreate: (opts) => this.openCreateModal(opts),
    });

    this.mailWidget = new MailWidget();

    this.keepWidget = new KeepWidget({
      getClientId: () => this.getGoogleClientId(),
      openSettings: () => this.openSettingsModal(true),
    });

    this.spotify = new SpotifyController({
      getClientId: () => this.getSpotifyClientId(),
      openSettings: () => this.openSettingsModal(true),
      onAuthChange: () => this._updateSpotifySettingsUi(),
    });

    this._initTheme();
    this._initClock();
    this._initCollapsiblePanels();
    this._initSearch();
    this._initTopbar();
    this._initCreateModal();
    this._initSettingsModal();
    this._initShortcuts();

    googleAuth.subscribe(() => {
      this._updateGoogleAuthUi();
      this.refreshAll();
    });

    extensionBridge.subscribe(() => {
      this._updateExtensionStatusBox();
    });

    this._updateGoogleAuthUi();
    this.refreshAll();
    this.spotify.init();

    extensionBridge.ping();
    setTimeout(() => extensionBridge.ping(), 800);

    setInterval(() => {
      if (!document.hidden) this.refreshAll();
    }, 5 * 60 * 1000);
  }

  _initTheme() {
    const saved = localStorage.getItem(THEME_KEY) || 'dark';
    this._applyTheme(saved);
    document.getElementById('theme-toggle-btn')?.addEventListener('click', () => {
      const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      this._applyTheme(next);
      localStorage.setItem(THEME_KEY, next);
    });
  }

  _applyTheme(theme) {
    document.documentElement.dataset.theme = theme;
    document.getElementById('theme-icon-sun')?.classList.toggle('hidden', theme !== 'dark');
    document.getElementById('theme-icon-moon')?.classList.toggle('hidden', theme === 'dark');
  }

  _initClock() {
    const update = () => {
      const now = new Date();
      const iconNum = document.getElementById('brand-today-num');
      if (iconNum) iconNum.textContent = String(now.getDate());
      const clock = document.getElementById('live-clock');
      if (clock) {
        const dStr = now.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
        const tStr = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        clock.textContent = `${dStr} · ${tStr}`;
      }
    };
    update();
    setInterval(update, 15000);
  }

  _initCollapsiblePanels() {
    const mainSplit = document.getElementById('main-split');
    mainSplit?.classList.toggle('sidebar-hidden', Boolean(this.collapsed.sidebarHidden));

    document.getElementById('toggle-sidebar-btn')?.addEventListener('click', () => {
      const hidden = !mainSplit.classList.contains('sidebar-hidden');
      mainSplit.classList.toggle('sidebar-hidden', hidden);
      this.collapsed.sidebarHidden = hidden;
      saveJSON(COLLAPSED_KEY, this.collapsed);
    });

    document.querySelectorAll('[data-panel]').forEach((panel) => {
      const id = panel.dataset.panel;
      this._setPanelCollapsed(panel, Boolean(this.collapsed[id]), false);

      const header = panel.querySelector('[data-collapse-trigger]');
      header?.addEventListener('click', (e) => {
        if (e.target.closest('[data-stop-collapse]')) return;
        const next = !panel.classList.contains('collapsed');
        this._setPanelCollapsed(panel, next, true);
      });
    });
  }

  _setPanelCollapsed(panel, collapsed, persist = true) {
    const id = panel.dataset.panel;
    panel.classList.toggle('collapsed', collapsed);
    const chevron = panel.querySelector('.collapse-chevron');
    if (chevron) chevron.setAttribute('aria-expanded', String(!collapsed));
    if (persist) {
      this.collapsed[id] = collapsed;
      saveJSON(COLLAPSED_KEY, this.collapsed);
    }
  }

  _initSearch() {
    const input = document.getElementById('global-search');
    const clearBtn = document.getElementById('clear-search');
    const apply = () => {
      const q = input.value;
      clearBtn?.classList.toggle('hidden', !q);
      this.calendarWidget.setFilter(q);
      this.tasksWidget.setFilter(q);
      this.mailWidget.setFilter(q);
      this.keepWidget.setFilter(q);
    };
    input?.addEventListener('input', apply);
    clearBtn?.addEventListener('click', () => {
      input.value = '';
      apply();
      input.focus();
    });
  }

  getGoogleClientId() {
    return (this.settings.googleClientId || APP_CONFIG.GOOGLE_CLIENT_ID || '').trim();
  }

  getSpotifyClientId() {
    return (this.settings.spotifyClientId || APP_CONFIG.SPOTIFY_CLIENT_ID || '').trim();
  }

  async _handleGoogleAuthClick() {
    if (googleAuth.isSignedIn()) {
      googleAuth.signOut();
      showToast('Signed out of Google');
      return;
    }
    const clientId = this.getGoogleClientId();
    if (!clientId) {
      showToast('One-time owner setup: set GOOGLE_CLIENT_ID in js/config.js (or Owner Setup below).');
      this.openSettingsModal(true);
      return;
    }
    try {
      await googleAuth.signInAll(clientId);
      const who = googleAuth.userProfile?.name ? ` as ${googleAuth.userProfile.name}` : '';
      showToast(
        googleAuth.keepScopeRestricted
          ? `Signed in${who} (Calendar, Tasks & Gmail loaded)`
          : `Signed in${who} — Calendar, Tasks, Keep & Gmail loaded!`
      );
    } catch (err) {
      showToast(`Google sign-in failed: ${err.message}`);
    }
  }

  _initTopbar() {
    document.getElementById('create-btn')?.addEventListener('click', () => {
      this.openCreateModal({ type: 'event', date: todayYmd() });
    });

    document.getElementById('google-auth-btn')?.addEventListener('click', () => this._handleGoogleAuthClick());

    const refreshBtn = document.getElementById('refresh-all-btn');
    refreshBtn?.addEventListener('click', async () => {
      refreshBtn.classList.add('spinning');
      await this.refreshAll();
      if (this.spotify.isConnected()) await this.spotify.syncLive();
      setTimeout(() => refreshBtn.classList.remove('spinning'), 450);
      showToast('Refreshed');
    });

    document.getElementById('settings-btn')?.addEventListener('click', () => this.openSettingsModal());
  }

  _updateGoogleAuthUi() {
    const dot = document.getElementById('google-auth-dot');
    const avatar = document.getElementById('google-auth-avatar');
    const label = document.getElementById('google-auth-label');
    const settingsBtn = document.getElementById('setting-google-signin');

    if (googleAuth.isSignedIn()) {
      const pic = googleAuth.userProfile?.picture;
      if (pic && avatar) {
        avatar.src = pic;
        avatar.classList.remove('hidden');
        dot?.classList.add('hidden');
      } else {
        avatar?.classList.add('hidden');
        dot?.classList.remove('hidden');
        dot?.classList.add('live');
      }
      if (label) {
        const who = googleAuth.userProfile?.name || googleAuth.userEmail || 'Google';
        label.textContent = `${who} · Sign out`;
      }
      if (settingsBtn) settingsBtn.textContent = 'Sign out of Google';
    } else {
      avatar?.classList.add('hidden');
      dot?.classList.remove('hidden');
      dot?.classList.remove('live');
      if (label) label.textContent = 'Sign in with Google';
      if (settingsBtn) settingsBtn.textContent = 'Sign in with Google';
    }
  }

  _initCreateModal() {
    const modal = document.getElementById('create-modal');
    const tabs = document.getElementById('create-type-tabs');
    const eventFields = document.getElementById('create-event-fields');
    const alldayWrap = document.getElementById('create-allday-wrap');
    const alldayCb = document.getElementById('create-allday');
    const timeRow = document.getElementById('create-time-row');
    const submitBtn = document.getElementById('submit-create-btn');
    const colorPicker = document.getElementById('create-event-color');

    const close = () => modal?.classList.add('hidden');
    document.getElementById('close-create-modal')?.addEventListener('click', close);
    document.getElementById('cancel-create-btn')?.addEventListener('click', close);
    modal?.addEventListener('click', (e) => {
      if (e.target === modal) close();
    });

    const syncTypeUi = () => {
      const isEvent = this.createType === 'event';
      tabs?.querySelectorAll('button').forEach((b) => {
        b.classList.toggle('active', b.dataset.createType === this.createType);
      });
      eventFields?.classList.toggle('hidden', !isEvent);
      alldayWrap?.classList.toggle('hidden', !isEvent);
      if (submitBtn) submitBtn.textContent = isEvent ? 'Save Event' : 'Save Task';
    };

    tabs?.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-create-type]');
      if (!btn) return;
      this.createType = btn.dataset.createType;
      syncTypeUi();
    });

    alldayCb?.addEventListener('change', () => {
      timeRow?.classList.toggle('hidden', alldayCb.checked);
    });

    colorPicker?.addEventListener('click', (e) => {
      const sw = e.target.closest('button[data-color]');
      if (!sw) return;
      this.selectedEventColor = { hex: sw.dataset.color, id: sw.dataset.colorId };
      colorPicker.querySelectorAll('.swatch').forEach((s) => s.classList.toggle('active', s === sw));
    });

    document.getElementById('create-item-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const title = document.getElementById('create-title').value.trim();
      const date = document.getElementById('create-date').value || todayYmd();
      const notes = document.getElementById('create-notes').value.trim();
      if (!title) return;

      if (this.createType === 'event') {
        await this.calendarWidget.createEvent({
          title,
          date,
          allDay: alldayCb.checked,
          startTime: document.getElementById('create-start-time').value,
          endTime: document.getElementById('create-end-time').value,
          location: document.getElementById('create-location').value.trim(),
          description: notes,
          colorHex: this.selectedEventColor.hex,
          colorId: this.selectedEventColor.id,
        });
      } else {
        await this.tasksWidget.createTask({ title, due: date, notes });
      }
      close();
    });

    this._syncCreateTypeUi = syncTypeUi;
  }

  openCreateModal({ type = 'event', date = todayYmd(), startTime = '09:00', endTime = '10:00' } = {}) {
    this.createType = type;
    this._syncCreateTypeUi?.();

    const titleInput = document.getElementById('create-title');
    titleInput.value = '';
    document.getElementById('create-date').value = date;
    document.getElementById('create-allday').checked = false;
    document.getElementById('create-time-row')?.classList.remove('hidden');
    document.getElementById('create-start-time').value = startTime;
    document.getElementById('create-end-time').value = endTime;
    document.getElementById('create-location').value = '';
    document.getElementById('create-notes').value = '';

    document.getElementById('create-modal')?.classList.remove('hidden');
    setTimeout(() => titleInput.focus(), 30);
  }

  _initSettingsModal() {
    const modal = document.getElementById('settings-modal');
    const close = () => modal?.classList.add('hidden');

    document.getElementById('close-settings-btn')?.addEventListener('click', close);
    document.getElementById('cancel-settings-btn')?.addEventListener('click', close);
    modal?.addEventListener('click', (e) => {
      if (e.target === modal) close();
    });

    document.getElementById('setting-google-signin')?.addEventListener('click', async () => {
      const typed = document.getElementById('setting-google-client-id').value.trim();
      if (typed) {
        this.settings.googleClientId = typed;
        saveJSON(SETTINGS_KEY, this.settings);
      }
      close();
      await this._handleGoogleAuthClick();
    });

    document.getElementById('setting-spotify-connect')?.addEventListener('click', () => {
      const typed = document.getElementById('setting-spotify-client-id').value.trim();
      if (typed) {
        this.settings.spotifyClientId = typed;
        saveJSON(SETTINGS_KEY, this.settings);
      }
      this.spotify.connect();
    });

    document.getElementById('setting-spotify-disconnect')?.addEventListener('click', () => {
      this.spotify.disconnect();
      this._updateSpotifySettingsUi();
    });

    document.getElementById('save-settings-btn')?.addEventListener('click', () => {
      this.settings.googleClientId = document.getElementById('setting-google-client-id').value.trim();
      this.settings.spotifyClientId = document.getElementById('setting-spotify-client-id').value.trim();
      this.settings.demoMode = document.getElementById('setting-demo-mode').checked;
      saveJSON(SETTINGS_KEY, this.settings);
      this._updateGoogleAuthUi();
      this.refreshAll();
      close();
      showToast('Settings saved');
    });

    document.getElementById('reset-layout-btn')?.addEventListener('click', () => {
      this.collapsed = { mail: false, tasks: false, keep: false, sidebarHidden: false };
      saveJSON(COLLAPSED_KEY, this.collapsed);
      document.getElementById('main-split')?.classList.remove('sidebar-hidden');
      document.querySelectorAll('[data-panel]').forEach((p) => this._setPanelCollapsed(p, false, false));
      showToast('All panels expanded');
    });
  }

  openSettingsModal(expandOwnerSetup = false) {
    document.getElementById('setting-google-client-id').value = this.getGoogleClientId();
    document.getElementById('setting-spotify-client-id').value = this.getSpotifyClientId();
    document.getElementById('setting-demo-mode').checked = Boolean(this.settings.demoMode);
    const details = document.getElementById('owner-oauth-details');
    if (details) details.open = Boolean(expandOwnerSetup);
    const hint = document.getElementById('spotify-redirect-hint');
    if (hint) hint.textContent = this.spotify.getRedirectUri();
    this._updateGoogleAuthUi();
    this._updateSpotifySettingsUi();
    this._updateExtensionStatusBox();
    document.getElementById('settings-modal')?.classList.remove('hidden');
  }

  _updateSpotifySettingsUi() {
    const connected = this.spotify.isConnected();
    document.getElementById('setting-spotify-connect')?.classList.toggle('hidden', connected);
    document.getElementById('setting-spotify-disconnect')?.classList.toggle('hidden', !connected);
    const status = document.getElementById('setting-spotify-status');
    if (status) {
      status.textContent = connected ? 'Connected to Spotify Web API' : 'Not connected (using Demo Player)';
    }
  }

  _updateExtensionStatusBox() {
    const el = document.getElementById('settings-extension-status');
    if (!el) return;
    if (extensionBridge.connected) {
      el.textContent = `Connected to Daily Hub Companion Extension (v${extensionBridge.version || '1.0'}).`;
      el.style.borderColor = 'rgba(34, 197, 94, 0.45)';
    } else {
      el.textContent = 'Extension not detected. Load daily-dashboard/extension in chrome://extensions if needed.';
      el.style.borderColor = '';
    }
  }

  _initShortcuts() {
    document.addEventListener('keydown', (e) => {
      const tag = document.activeElement?.tagName;
      const isTyping = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';

      if (e.key === 'Escape') {
        document.getElementById('create-modal')?.classList.add('hidden');
        document.getElementById('event-detail-modal')?.classList.add('hidden');
        document.getElementById('compose-modal')?.classList.add('hidden');
        document.getElementById('settings-modal')?.classList.add('hidden');
        if (isTyping) document.activeElement.blur();
        return;
      }

      if (isTyping || e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.key === '/') {
        e.preventDefault();
        document.getElementById('global-search')?.focus();
      } else if (e.key.toLowerCase() === 'n') {
        e.preventDefault();
        this.openCreateModal({ type: 'event', date: todayYmd() });
      } else if (e.key.toLowerCase() === 'r') {
        e.preventDefault();
        this.refreshAll();
        showToast('Refreshed');
      }
    });
  }

  async refreshAll() {
    const ctx = {
      demoMode: this.settings.demoMode,
      demoData: this.demoData,
    };
    await this.tasksWidget.refresh(ctx);
    await Promise.all([
      this.calendarWidget.refresh(ctx),
      this.mailWidget.refresh(ctx),
      this.keepWidget.refresh(ctx),
    ]);
  }
}

window.addEventListener('DOMContentLoaded', () => {
  window.__dailyHub = new DailyWorkspaceApp();
});
