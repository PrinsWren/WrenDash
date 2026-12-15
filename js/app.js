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
const LAYOUT_SIZES_KEY = 'daily_hub_layout_sizes_v1';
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
    this.layoutSizes = {
      gmailRatio: null,
      sidebarWidth: null,
      tasksRatio: null,
      ...loadJSON(LAYOUT_SIZES_KEY, {}),
    };
    this.demoData = createDemoData();
    this.createType = 'event';
    this.selectedEventLabelId = '';

    this.tasksWidget = new TasksWidget({
      onTasksChanged: () => this.calendarWidget?.render(),
    });

    this.calendarWidget = new CalendarWidget({
      getTasks: () => this.tasksWidget.getAllTasks(),
      findTaskById: (taskId, ev) => this.tasksWidget.findTaskById(taskId, ev),
      resolveTaskById: (taskId, ev) => this.tasksWidget.resolveTaskById(taskId, ev),
      onToggleTask: (id, done, listId) => this.tasksWidget.toggleTask(id, done, listId),
      onDeleteTask: (id, listId) => this.tasksWidget.deleteTask(id, listId),
      onSetTaskTime: (id, dueTime, listId) => this.tasksWidget.setTaskTime(id, dueTime, listId),
      onRequestCreate: (opts) => this.openCreateModal(opts),
    });

    this.mailWidget = new MailWidget();

    this.keepWidget = new KeepWidget({
      getClientId: () => this.getGoogleClientId(),
      openSettings: () => this.openSettingsModal(true),
      openKeepSetup: () => this.openKeepSetupModal(),
    });

    this.spotify = new SpotifyController({
      getClientId: () => this.getSpotifyClientId(),
      openSettings: () => this.openSettingsModal(true),
      onAuthChange: () => this._updateSpotifySettingsUi(),
    });

    this._initTheme();
    this._initClock();
    this._initCollapsiblePanels();
    this._initResizers();
    this._initSearch();
    this._initTopbar();
    this._initCreateModal();
    this._initKeepSetupModal();
    this._initSettingsModal();
    this._initShortcuts();

    googleAuth.subscribe(() => {
      this._updateGoogleAuthUi();
      this.refreshAll();
    });

    extensionBridge.subscribe(() => {
      this._updateExtensionStatusBox();
      this._updateKeepSetupStatus();
    });

    this._updateGoogleAuthUi();
    this.refreshAll();
    this.spotify.init();

    extensionBridge.ping();
    setTimeout(() => extensionBridge.ping(), 800);

    setInterval(() => {
      if (!document.hidden) this.refreshAll({ backgroundOnly: true });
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
    // Ensure right sidebar stays visible now that the top-right action opens Google Calendar
    const mainSplit = document.getElementById('main-split');
    mainSplit?.classList.remove('sidebar-hidden');
    if (this.collapsed.sidebarHidden) {
      this.collapsed.sidebarHidden = false;
      saveJSON(COLLAPSED_KEY, this.collapsed);
    }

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
    this._syncSplitterVisibility();
    this._applyLayoutSizes();
  }

  _syncSplitterVisibility() {
    const mailCollapsed = document.getElementById('panel-mail')?.classList.contains('collapsed');
    const tasksCollapsed = document.getElementById('panel-tasks')?.classList.contains('collapsed');
    const keepCollapsed = document.getElementById('panel-keep')?.classList.contains('collapsed');

    document.getElementById('resize-main-mail')?.classList.toggle('hidden-splitter', Boolean(mailCollapsed));
    document
      .getElementById('resize-tasks-keep')
      ?.classList.toggle('hidden-splitter', Boolean(tasksCollapsed || keepCollapsed));
    document
      .getElementById('right-sidebar')
      ?.classList.toggle('has-collapsed-side', Boolean(tasksCollapsed || keepCollapsed));
  }

  _getVerticalResizeMetrics() {
    const shell = document.querySelector('.workspace-shell');
    const topbar = document.querySelector('.topbar');
    if (!shell || !topbar) return null;
    const shellRect = shell.getBoundingClientRect();
    const shellStyle = getComputedStyle(shell);
    const topbarStyle = getComputedStyle(topbar);
    const padTop = parseFloat(shellStyle.paddingTop) || 0;
    const padBottom = parseFloat(shellStyle.paddingBottom) || 0;
    const topbarH = topbar.getBoundingClientRect().height + (parseFloat(topbarStyle.marginBottom) || 0);
    const splitterH = 10;
    const avail = Math.max(300, shellRect.height - padTop - padBottom - topbarH - splitterH);
    return {
      shell,
      avail,
      bottomEdge: shellRect.bottom - padBottom,
    };
  }

  _applyLayoutSizes() {
    const shell = document.querySelector('.workspace-shell');
    const mainSplit = document.getElementById('main-split');
    const rightSidebar = document.getElementById('right-sidebar');
    const mailPanel = document.getElementById('panel-mail');
    if (!shell || !mainSplit || !rightSidebar) return;

    if (window.innerWidth <= 1060) {
      shell.style.removeProperty('--gmail-height');
      mainSplit.style.removeProperty('--sidebar-width');
      rightSidebar.style.removeProperty('--tasks-flex');
      rightSidebar.style.removeProperty('--keep-flex');
      return;
    }

    // 1. Gmail height vs Calendar + Sidebar height
    if (
      typeof this.layoutSizes.gmailRatio === 'number' &&
      Number.isFinite(this.layoutSizes.gmailRatio) &&
      !mailPanel?.classList.contains('collapsed')
    ) {
      const m = this._getVerticalResizeMetrics();
      if (m) {
        const minGmail = 135;
        const minMain = 220;
        const maxGmail = Math.max(minGmail, m.avail - minMain);
        const px = Math.round(Math.max(minGmail, Math.min(maxGmail, this.layoutSizes.gmailRatio * m.avail)));
        shell.style.setProperty('--gmail-height', `${px}px`);
      }
    } else {
      shell.style.removeProperty('--gmail-height');
    }

    // 2. Right Sidebar width vs Calendar width
    if (typeof this.layoutSizes.sidebarWidth === 'number' && Number.isFinite(this.layoutSizes.sidebarWidth)) {
      const splitW = mainSplit.getBoundingClientRect().width;
      const minW = 240;
      const maxW = Math.max(minW, Math.min(640, Math.floor(splitW * 0.5)));
      const px = Math.round(Math.max(minW, Math.min(maxW, this.layoutSizes.sidebarWidth)));
      mainSplit.style.setProperty('--sidebar-width', `${px}px`);
    } else {
      mainSplit.style.removeProperty('--sidebar-width');
    }

    // 3. Tasks vs Keep split inside Right Sidebar
    if (typeof this.layoutSizes.tasksRatio === 'number' && Number.isFinite(this.layoutSizes.tasksRatio)) {
      const sbH = Math.max(240, rightSidebar.getBoundingClientRect().height - 10);
      const minFrac = Math.min(0.4, 115 / sbH);
      const ratio = Math.max(minFrac, Math.min(1 - minFrac, this.layoutSizes.tasksRatio));
      rightSidebar.style.setProperty('--tasks-flex', (ratio * 100).toFixed(3));
      rightSidebar.style.setProperty('--keep-flex', ((1 - ratio) * 100).toFixed(3));
    } else {
      rightSidebar.style.removeProperty('--tasks-flex');
      rightSidebar.style.removeProperty('--keep-flex');
    }
  }

  _initResizers() {
    this._syncSplitterVisibility();
    this._applyLayoutSizes();

    const bindDrag = (handle, axis, onMove, onReset, onStep) => {
      if (!handle) return;
      const bodyCls = axis === 'row' ? 'is-resizing-row' : 'is-resizing-col';

      handle.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || window.innerWidth <= 1060) return;
        e.preventDefault();
        handle.setPointerCapture(e.pointerId);
        handle.classList.add('dragging');
        document.body.classList.add(bodyCls);
      });

      handle.addEventListener('pointermove', (e) => {
        if (!handle.classList.contains('dragging')) return;
        onMove(e);
      });

      const finish = (e) => {
        if (!handle.classList.contains('dragging')) return;
        handle.classList.remove('dragging');
        document.body.classList.remove(bodyCls);
        if (e.pointerId != null && handle.hasPointerCapture(e.pointerId)) {
          handle.releasePointerCapture(e.pointerId);
        }
        saveJSON(LAYOUT_SIZES_KEY, this.layoutSizes);
      };

      handle.addEventListener('pointerup', finish);
      handle.addEventListener('pointercancel', finish);

      handle.addEventListener('dblclick', () => {
        onReset();
        saveJSON(LAYOUT_SIZES_KEY, this.layoutSizes);
        this._applyLayoutSizes();
      });

      handle.addEventListener('keydown', (e) => {
        if (window.innerWidth <= 1060) return;
        const delta =
          axis === 'row'
            ? e.key === 'ArrowUp'
              ? -1
              : e.key === 'ArrowDown'
                ? 1
                : 0
            : e.key === 'ArrowLeft'
              ? -1
              : e.key === 'ArrowRight'
                ? 1
                : 0;
        if (!delta) return;
        e.preventDefault();
        onStep(delta);
        saveJSON(LAYOUT_SIZES_KEY, this.layoutSizes);
        this._applyLayoutSizes();
      });
    };

    // 1. Horizontal bar between Upper Workspace (Calendar + Sidebar) and Gmail
    bindDrag(
      document.getElementById('resize-main-mail'),
      'row',
      (e) => {
        const m = this._getVerticalResizeMetrics();
        if (!m) return;
        const minGmail = 135;
        const minMain = 220;
        const maxGmail = Math.max(minGmail, m.avail - minMain);
        const desired = m.bottomEdge - e.clientY - 5;
        const clamped = Math.max(minGmail, Math.min(maxGmail, desired));
        this.layoutSizes.gmailRatio = clamped / m.avail;
        m.shell.style.setProperty('--gmail-height', `${Math.round(clamped)}px`);
      },
      () => {
        this.layoutSizes.gmailRatio = null;
        showToast('Reset Gmail height');
      },
      (delta) => {
        const cur = typeof this.layoutSizes.gmailRatio === 'number' ? this.layoutSizes.gmailRatio : 0.28;
        this.layoutSizes.gmailRatio = Math.max(0.15, Math.min(0.75, cur - delta * 0.03));
      }
    );

    // 2. Vertical bar between Calendar and Right Sidebar (Tasks + Keep)
    bindDrag(
      document.getElementById('resize-cal-sidebar'),
      'col',
      (e) => {
        const mainSplit = document.getElementById('main-split');
        if (!mainSplit) return;
        const rect = mainSplit.getBoundingClientRect();
        const minW = 240;
        const maxW = Math.max(minW, Math.min(640, Math.floor(rect.width * 0.5)));
        const desired = rect.right - e.clientX - 5;
        const clamped = Math.round(Math.max(minW, Math.min(maxW, desired)));
        this.layoutSizes.sidebarWidth = clamped;
        mainSplit.style.setProperty('--sidebar-width', `${clamped}px`);
      },
      () => {
        this.layoutSizes.sidebarWidth = null;
        showToast('Reset sidebar width');
      },
      (delta) => {
        const sb = document.getElementById('right-sidebar');
        const cur =
          typeof this.layoutSizes.sidebarWidth === 'number'
            ? this.layoutSizes.sidebarWidth
            : sb?.getBoundingClientRect().width || 340;
        this.layoutSizes.sidebarWidth = Math.round(cur - delta * 24);
      }
    );

    // 3. Horizontal bar between Tasks and Keep inside Right Sidebar
    bindDrag(
      document.getElementById('resize-tasks-keep'),
      'row',
      (e) => {
        const sb = document.getElementById('right-sidebar');
        if (!sb) return;
        const rect = sb.getBoundingClientRect();
        const avail = Math.max(240, rect.height - 10);
        const minH = Math.min(115, avail * 0.4);
        const desired = e.clientY - rect.top - 5;
        const clamped = Math.max(minH, Math.min(avail - minH, desired));
        const ratio = clamped / avail;
        this.layoutSizes.tasksRatio = ratio;
        sb.style.setProperty('--tasks-flex', (ratio * 100).toFixed(3));
        sb.style.setProperty('--keep-flex', ((1 - ratio) * 100).toFixed(3));
      },
      () => {
        this.layoutSizes.tasksRatio = null;
        showToast('Reset Tasks & Keep split');
      },
      (delta) => {
        const cur = typeof this.layoutSizes.tasksRatio === 'number' ? this.layoutSizes.tasksRatio : 0.465;
        this.layoutSizes.tasksRatio = Math.max(0.2, Math.min(0.8, cur + delta * 0.04));
      }
    );

    window.addEventListener('resize', () => this._applyLayoutSizes());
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

  async _handleGoogleSignIn() {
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

  _handleGoogleSignOut() {
    this._closeAccountMenu();
    googleAuth.signOut();
    showToast('Signed out of Google');
  }

  async _handleGoogleAuthClick() {
    if (googleAuth.isSignedIn()) {
      this._handleGoogleSignOut();
      return;
    }
    await this._handleGoogleSignIn();
  }

  _toggleAccountMenu(forceOpen) {
    const menu = document.getElementById('google-account-menu');
    const btn = document.getElementById('google-auth-btn');
    if (!menu || !btn) return;
    const willOpen = typeof forceOpen === 'boolean' ? forceOpen : menu.classList.contains('hidden');
    menu.classList.toggle('hidden', !willOpen);
    btn.setAttribute('aria-expanded', String(willOpen));
  }

  _closeAccountMenu() {
    this._toggleAccountMenu(false);
  }

  _initTopbar() {
    document.getElementById('create-btn')?.addEventListener('click', () => {
      this.openCreateModal({ type: 'event', date: todayYmd() });
    });

    const authBtn = document.getElementById('google-auth-btn');
    const accountWrap = document.getElementById('google-account-wrap');
    const accountMenu = document.getElementById('google-account-menu');

    authBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (googleAuth.isSignedIn()) {
        this._toggleAccountMenu();
      } else {
        this._handleGoogleSignIn();
      }
    });

    document.getElementById('google-logout-btn')?.addEventListener('click', () => {
      this._handleGoogleSignOut();
    });

    accountMenu?.addEventListener('click', (e) => {
      if (e.target.closest('a.account-menu-item')) {
        this._closeAccountMenu();
      }
    });

    document.addEventListener('click', (e) => {
      if (accountWrap && !accountWrap.contains(e.target)) {
        this._closeAccountMenu();
      }
    });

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
    const caret = document.getElementById('google-auth-caret');
    const settingsBtn = document.getElementById('setting-google-signin');
    const menuName = document.getElementById('account-menu-name');
    const menuEmail = document.getElementById('account-menu-email');

    const isDemo = !googleAuth.isSignedIn() && Boolean(this.settings.demoMode);
    document.documentElement.classList.toggle('is-demo-mode', isDemo);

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
      const who = googleAuth.userProfile?.name || googleAuth.userEmail || 'Google';
      const email = googleAuth.userEmail || googleAuth.userProfile?.email || '';
      if (label) label.textContent = who;
      caret?.classList.remove('hidden');
      if (menuName) menuName.textContent = who;
      if (menuEmail) menuEmail.textContent = email;

      // Deep-link Google apps with ?authuser=<email> so they open the exact signed-in account
      const suffix = email ? `?authuser=${encodeURIComponent(email)}` : '';
      const calLink = document.getElementById('account-link-calendar');
      const tasksLink = document.getElementById('account-link-tasks');
      const keepLink = document.getElementById('account-link-keep');
      const gmailLink = document.getElementById('account-link-gmail');
      if (calLink) calLink.href = `https://calendar.google.com/calendar/u/0/r${suffix}`;
      if (tasksLink) tasksLink.href = `https://tasks.google.com/${suffix}`;
      if (keepLink) keepLink.href = `https://keep.google.com/${suffix}`;
      if (gmailLink) gmailLink.href = `https://mail.google.com/mail/u/0/${suffix}`;

      if (settingsBtn) settingsBtn.textContent = 'Sign out of Google';
    } else {
      this._closeAccountMenu();
      avatar?.classList.add('hidden');
      dot?.classList.remove('hidden');
      dot?.classList.remove('live');
      caret?.classList.add('hidden');
      if (label) label.textContent = 'Sign in with Google';
      if (settingsBtn) settingsBtn.textContent = 'Sign in with Google';
    }
  }

  _renderCreateLabelPicker(calendarId) {
    const picker = document.getElementById('create-label-picker');
    if (!picker) return;
    const labels = this.calendarWidget.getLabelsForCalendar(calendarId);
    const cal = this.calendarWidget.calendars.find((c) => c.id === calendarId);
    const defaultDotColor = cal?.backgroundColor || '#039be5';

    // Reset selection if current label doesn't belong to this calendar
    if (this.selectedEventLabelId && !labels.some((l) => String(l.id) === String(this.selectedEventLabelId))) {
      this.selectedEventLabelId = '';
    }

    const esc = (s) =>
      String(s || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');

    const hasProperName = (lbl) => {
      const n = (lbl?.name || '').trim();
      return Boolean(n) && !/^(?:label\s*)?\d+$/i.test(n);
    };

    const namedLabels = labels.filter(hasProperName);
    const colorOnlyLabels = labels.filter((l) => !hasProperName(l));

    const namedHtml = namedLabels.length
      ? `<div class="cal-label-pills">${namedLabels
          .map((lbl) => {
            const active = String(lbl.id) === String(this.selectedEventLabelId);
            const bg = lbl.backgroundColor || defaultDotColor;
            return `
              <button type="button" class="cal-label-pill ${active ? 'active' : ''}" data-label-id="${esc(lbl.id)}">
                ${
                  active
                    ? `<span class="cal-label-pill-check" aria-hidden="true">✓</span>`
                    : `<span class="cal-label-pill-dot" style="background:${esc(bg)}"></span>`
                }
                <span class="cal-label-pill-name">${esc(lbl.name.trim())}</span>
              </button>
            `;
          })
          .join('')}</div>`
      : '';

    const swatchesHtml = colorOnlyLabels.length
      ? `<div class="cal-color-swatches" role="group" aria-label="Color labels">${colorOnlyLabels
          .map((lbl) => {
            const active = String(lbl.id) === String(this.selectedEventLabelId);
            const bg = lbl.backgroundColor || defaultDotColor;
            return `
              <button
                type="button"
                class="cal-color-swatch ${active ? 'active' : ''}"
                data-label-id="${esc(lbl.id)}"
                title="${esc(`Color ${bg}`)}"
                aria-label="${esc(`Color ${bg}`)}"
                style="background:${esc(bg)}"
              >${active ? '<span class="cal-swatch-check" aria-hidden="true">✓</span>' : ''}</button>
            `;
          })
          .join('')}</div>`
      : '';

    const defaultBtn = `
      <button type="button" class="cal-label-default-btn ${!this.selectedEventLabelId ? 'active' : ''}" data-label-id="">
        <span class="cal-label-default-ring" style="border-color:${esc(defaultDotColor)}"></span>
        <span>Default</span>
      </button>
    `;

    if (!labels.length) {
      picker.innerHTML = `${defaultBtn}<span class="muted tiny label-empty-hint">No labels set on this calendar yet</span>`;
      return;
    }

    picker.innerHTML = `${namedHtml}${swatchesHtml}${defaultBtn}`;
  }

  _initCreateModal() {
    const modal = document.getElementById('create-modal');
    const tabs = document.getElementById('create-type-tabs');
    const eventFields = document.getElementById('create-event-fields');
    const alldayCb = document.getElementById('create-allday');
    const timeRow = document.getElementById('create-time-row');
    const startLabel = document.getElementById('create-start-label');
    const endWrap = document.getElementById('create-end-wrap');
    const submitBtn = document.getElementById('submit-create-btn');
    const calSelect = document.getElementById('create-calendar-select');
    const labelPicker = document.getElementById('create-label-picker');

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
      endWrap?.classList.toggle('hidden', !isEvent);
      if (startLabel) startLabel.textContent = isEvent ? 'Start' : 'Time';
      timeRow?.classList.toggle('hidden', Boolean(alldayCb?.checked));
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

    calSelect?.addEventListener('change', () => {
      this.selectedEventLabelId = '';
      this._renderCreateLabelPicker(calSelect.value);
    });

    labelPicker?.addEventListener('click', (e) => {
      const chip = e.target.closest('button[data-label-id]');
      if (!chip) return;
      this.selectedEventLabelId = chip.dataset.labelId || '';
      this._renderCreateLabelPicker(calSelect?.value || 'primary');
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
          calendarId: calSelect?.value || 'primary',
          eventLabelId: this.selectedEventLabelId || undefined,
        });
      } else {
        const dueTime = alldayCb.checked ? '' : document.getElementById('create-start-time').value || '';
        await this.tasksWidget.createTask({ title, due: date, dueTime, notes });
      }
      close();
    });

    this._syncCreateTypeUi = syncTypeUi;
  }

  openCreateModal({ type = 'event', date = todayYmd(), startTime = '09:00', endTime = '10:00', allDay = false } = {}) {
    this.createType = type;

    const titleInput = document.getElementById('create-title');
    titleInput.value = '';
    document.getElementById('create-date').value = date;
    const alldayCb = document.getElementById('create-allday');
    if (alldayCb) alldayCb.checked = Boolean(allDay);
    document.getElementById('create-start-time').value = startTime;
    document.getElementById('create-end-time').value = endTime;
    document.getElementById('create-location').value = '';
    document.getElementById('create-notes').value = '';

    // Populate pre-existing Google Calendar labels for the currently selected calendar
    this.selectedEventLabelId = '';
    const calSelect = document.getElementById('create-calendar-select');
    this._renderCreateLabelPicker(calSelect?.value || 'primary');

    this._syncCreateTypeUi?.();

    document.getElementById('create-modal')?.classList.remove('hidden');
    setTimeout(() => titleInput.focus(), 30);
  }

  _initKeepSetupModal() {
    const modal = document.getElementById('keep-setup-modal');
    const close = () => modal?.classList.add('hidden');

    document.getElementById('close-keep-setup-modal')?.addEventListener('click', close);
    document.getElementById('done-keep-setup-btn')?.addEventListener('click', close);
    modal?.addEventListener('click', (e) => {
      if (e.target === modal) close();
    });

    document.getElementById('copy-chrome-ext-url')?.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText('chrome://extensions');
        showToast('Copied chrome://extensions — paste it in your address bar');
      } catch {
        showToast('Open chrome://extensions in a new browser tab');
      }
    });

    document.getElementById('keep-setup-recheck')?.addEventListener('click', () => {
      extensionBridge.ping();
      const box = document.getElementById('keep-setup-live-status');
      if (box && !extensionBridge.connected) {
        box.textContent = 'Checking for Keep Sync extension…';
      }
      setTimeout(() => {
        this._updateKeepSetupStatus();
        if (extensionBridge.connected) {
          extensionBridge.syncKeep({ background: true, email: googleAuth.userEmail || '' });
          showToast('Keep Sync extension connected — syncing notes!');
        } else {
          showToast('Extension not detected yet — load the unzipped folder in chrome://extensions.');
        }
      }, 450);
    });
  }

  openKeepSetupModal() {
    extensionBridge.ping();
    this._updateKeepSetupStatus();
    document.getElementById('keep-setup-modal')?.classList.remove('hidden');
  }

  _updateKeepSetupStatus() {
    const box = document.getElementById('keep-setup-live-status');
    if (!box) return;
    if (extensionBridge.connected) {
      box.textContent = `Connected! Keep Sync Extension (v${extensionBridge.version || '1.0'}) is active.`;
      box.style.borderColor = 'rgba(51, 182, 121, 0.55)';
      box.style.color = '#81c995';
    } else {
      box.textContent = 'Not installed yet — follow the 3 quick steps below (takes ~30 seconds).';
      box.style.borderColor = '';
      box.style.color = '';
    }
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
      this.layoutSizes = { gmailRatio: null, sidebarWidth: null, tasksRatio: null };
      saveJSON(LAYOUT_SIZES_KEY, this.layoutSizes);
      document.getElementById('main-split')?.classList.remove('sidebar-hidden');
      document.querySelectorAll('[data-panel]').forEach((p) => this._setPanelCollapsed(p, false, false));
      this._syncSplitterVisibility();
      this._applyLayoutSizes();
      showToast('All panels & sizes reset');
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
    const needsUpgrade = this.spotify.needsScopeUpgrade();
    const connectBtn = document.getElementById('setting-spotify-connect');
    if (connectBtn) {
      connectBtn.classList.toggle('hidden', connected && !needsUpgrade);
      connectBtn.textContent = !connected
        ? 'Connect Spotify'
        : !this.spotify.hasStreamingScope()
          ? 'Enable Browser Audio'
          : 'Sync Liked Songs';
    }
    document.getElementById('setting-spotify-disconnect')?.classList.toggle('hidden', !connected);
    const status = document.getElementById('setting-spotify-status');
    if (status) {
      status.textContent = this.spotify.getStatusSummary();
    }
  }

  _updateExtensionStatusBox() {
    const el = document.getElementById('settings-extension-status');
    if (!el) return;
    if (extensionBridge.connected) {
      el.textContent = `Connected to WrenDash Keep Companion (v${extensionBridge.version || '1.0'}).`;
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
        this._closeAccountMenu();
        document.getElementById('create-modal')?.classList.add('hidden');
        document.getElementById('event-detail-modal')?.classList.add('hidden');
        document.getElementById('compose-modal')?.classList.add('hidden');
        document.getElementById('keep-setup-modal')?.classList.add('hidden');
        document.getElementById('settings-modal')?.classList.add('hidden');
        document.getElementById('sp-playlist-menu')?.classList.add('hidden');
        document.getElementById('sp-device-menu')?.classList.add('hidden');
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

  async refreshAll({ backgroundOnly = false } = {}) {
    const ctx = {
      demoMode: this.settings.demoMode,
      demoData: this.demoData,
      backgroundOnly,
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
