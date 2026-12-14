import { googleAuth } from '../auth.js';
import {
  escapeHtml,
  formatTime,
  extractMeetingLink,
  safeUrl,
  loadJSON,
  saveJSON,
  showToast,
} from '../utils.js';

const CAL_VIEW_KEY = 'daily_hub_cal_view_v2';
const CAL_HIDDEN_KEY = 'daily_hub_hidden_calendars_v1';
const CAL_HIDDEN_LABELS_KEY = 'daily_hub_hidden_labels_v1';
const HOUR_HEIGHT = 52;
const COMPACT_HOUR_HEIGHT = 22;

function hasProperLabelName(lbl) {
  const n = (lbl?.name || '').trim();
  if (!n) return false;
  if (/^(?:label\s*)?\d+$/i.test(n)) return false;
  return true;
}

function contrastTextColor(hex) {
  if (!hex || typeof hex !== 'string') return '#ffffff';
  const clean = hex.replace('#', '').trim();
  if (clean.length !== 6 && clean.length !== 3) return '#ffffff';
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean;
  const r = parseInt(full.slice(0, 2), 16);
  const g = parseInt(full.slice(2, 4), 16);
  const b = parseInt(full.slice(4, 6), 16);
  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return '#ffffff';
  // Relative luminance check
  const yiq = (r * 299 + g * 587 + b * 114) / 1000;
  return yiq >= 165 ? '#111827' : '#ffffff';
}

// Official Google Calendar event colorId palette
const GOOGLE_COLOR_MAP = {
  '1': '#7986cb',
  '2': '#33b679',
  '3': '#8e24aa',
  '4': '#e67c73',
  '5': '#f6bf26',
  '6': '#f4511e',
  '7': '#039be5',
  '8': '#616161',
  '9': '#3f51b5',
  '10': '#0b8043',
  '11': '#d50000',
};

function toYmd(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function startOfWeekMonday(date) {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const day = d.getDay();
  const diff = day === 0 ? -6 : 1 - day;
  d.setDate(d.getDate() + diff);
  return d;
}

function addDays(date, n) {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  d.setDate(d.getDate() + n);
  return d;
}

export class CalendarWidget {
  constructor({ getTasks, findTaskById, resolveTaskById, onToggleTask, onDeleteTask, onSetTaskTime, onRequestCreate }) {
    this.getTasks = getTasks;
    this.findTaskById = findTaskById;
    this.resolveTaskById = resolveTaskById;
    this.onToggleTask = onToggleTask;
    this.onDeleteTask = onDeleteTask;
    this.onSetTaskTime = onSetTaskTime;
    this.onRequestCreate = onRequestCreate;

    this.view = loadJSON(CAL_VIEW_KEY, 'week'); // 'day' | 'week' | 'month' | 'schedule'
    this.hiddenCalendars = new Set(loadJSON(CAL_HIDDEN_KEY, []));
    this.hiddenLabels = new Set(loadJSON(CAL_HIDDEN_LABELS_KEY, []));
    this.calendars = [];
    this.eventColorPalette = { ...GOOGLE_COLOR_MAP };
    this.anchorDate = new Date();
    this.showTasks = true;
    this.filterText = '';
    this.events = [];
    this.demoMode = true;
    this.demoData = null;
    this.didInitialScroll = false;

    this.viewport = document.getElementById('calendar-viewport');
    this.periodLabel = document.getElementById('cal-period-label');
    this.viewSwitcher = document.getElementById('cal-view-switcher');
    this.calBtn = document.getElementById('cal-calendars-btn');
    this.calMenu = document.getElementById('cal-calendars-menu');
    this.calListEl = document.getElementById('cal-calendars-list');
    this.calLabelsSection = document.getElementById('cal-labels-section');
    this.calLabelsListEl = document.getElementById('cal-labels-list');
    this.calDotsEl = document.getElementById('cal-dots-preview');

    this._bindControls();
    this._bindDetailModal();
    this._syncViewButtons();
  }

  _bindControls() {
    document.getElementById('cal-today-btn')?.addEventListener('click', () => {
      this.anchorDate = new Date();
      this._onRangeChanged();
    });

    document.getElementById('cal-prev-btn')?.addEventListener('click', () => this._shiftPeriod(-1));
    document.getElementById('cal-next-btn')?.addEventListener('click', () => this._shiftPeriod(1));

    this.viewSwitcher?.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-view]');
      if (!btn) return;
      this.view = btn.dataset.view;
      saveJSON(CAL_VIEW_KEY, this.view);
      this._syncViewButtons();
      this.didInitialScroll = false;
      this._onRangeChanged();
    });

    document.getElementById('cal-show-tasks-toggle')?.addEventListener('change', (e) => {
      this.showTasks = e.target.checked;
      this.render();
    });

    // Calendars (labels) dropdown
    this.calBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      const open = !this.calMenu.classList.contains('hidden');
      this.calMenu.classList.toggle('hidden', open);
      this.calBtn.setAttribute('aria-expanded', String(!open));
    });

    document.addEventListener('click', (e) => {
      if (!e.target.closest('.cal-dropdown-wrap')) {
        this.calMenu?.classList.add('hidden');
        this.calBtn?.setAttribute('aria-expanded', 'false');
      }
    });

    this.calListEl?.addEventListener('change', async (e) => {
      const cb = e.target.closest('input[data-cal-id]');
      if (!cb) return;
      const calId = cb.dataset.calId;
      if (cb.checked) this.hiddenCalendars.delete(calId);
      else this.hiddenCalendars.add(calId);
      saveJSON(CAL_HIDDEN_KEY, Array.from(this.hiddenCalendars));
      this._renderCalendarsDropdown();
      if (googleAuth.isSignedIn()) {
        await this._fetchLiveRange();
      } else {
        this.render();
      }
    });

    this.calLabelsListEl?.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-label-keys]');
      if (!btn) return;
      e.stopPropagation();
      const keys = (btn.dataset.labelKeys || '').split('|').filter(Boolean);
      if (!keys.length) return;
      // If all keys in this deduplicated group are hidden -> show them all; otherwise hide them all
      const allHidden = keys.every((k) => this.hiddenLabels.has(k));
      for (const k of keys) {
        if (allHidden) this.hiddenLabels.delete(k);
        else this.hiddenLabels.add(k);
      }
      saveJSON(CAL_HIDDEN_LABELS_KEY, Array.from(this.hiddenLabels));
      this._renderCalendarsDropdown();
      this.render();
    });

    document.getElementById('cal-labels-reset-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.hiddenLabels.clear();
      saveJSON(CAL_HIDDEN_LABELS_KEY, []);
      this._renderCalendarsDropdown();
      this.render();
    });

    // Delegated clicks inside calendar grid
    this.viewport?.addEventListener('click', async (e) => {
      const taskToggle = e.target.closest('[data-cal-task-toggle]');
      if (taskToggle) {
        e.stopPropagation();
        const host = taskToggle.closest('[data-cal-task-id], [data-event-id]');
        if (host?.dataset.calTaskId) {
          this.onToggleTask?.(
            host.dataset.calTaskId,
            host.dataset.completed !== 'true',
            host.dataset.calTaskListId || null
          );
        } else if (host?.dataset.eventId) {
          const ev = this.events.find((item) => item.id === host.dataset.eventId);
          if (ev) {
            const { taskId } = this._extractLinkedTaskInfo(ev);
            const resolved =
              this.findTaskById?.(taskId, ev) || (await this.resolveTaskById?.(taskId, ev));
            if (resolved) {
              this.onToggleTask?.(resolved.id, resolved.status !== 'completed', resolved._listId || null);
            } else {
              this._openEventDetail(ev);
            }
          }
        }
        return;
      }

      const evEl = e.target.closest('[data-event-id]');
      if (evEl) {
        e.stopPropagation();
        const ev = this.events.find((item) => item.id === evEl.dataset.eventId);
        if (ev) this._openEventDetail(ev);
        return;
      }

      const taskEl = e.target.closest('[data-cal-task-id]');
      if (taskEl) {
        e.stopPropagation();
        const task = (this.getTasks?.() || []).find((t) => t.id === taskEl.dataset.calTaskId);
        if (task) this._openTaskDetail(task);
        return;
      }

      const dayHead = e.target.closest('[data-jump-day]');
      if (dayHead) {
        const [y, m, d] = dayHead.dataset.jumpDay.split('-').map(Number);
        this.anchorDate = new Date(y, m - 1, d);
        this.view = 'day';
        saveJSON(CAL_VIEW_KEY, this.view);
        this._syncViewButtons();
        this.didInitialScroll = false;
        this._onRangeChanged();
        return;
      }

      const slot = e.target.closest('[data-slot-date]');
      if (slot) {
        const date = slot.dataset.slotDate;
        const hour = Number(slot.dataset.slotHour || 9);
        const startTime = `${String(hour).padStart(2, '0')}:00`;
        const endTime = `${String(Math.min(23, hour + 1)).padStart(2, '0')}:00`;
        this.onRequestCreate?.({ type: 'event', date, startTime, endTime });
        return;
      }

      const monthCell = e.target.closest('[data-month-date]');
      if (monthCell) {
        this.onRequestCreate?.({ type: 'event', date: monthCell.dataset.monthDate });
      }
    });
  }

  _bindDetailModal() {
    const modal = document.getElementById('event-detail-modal');
    const close = () => modal?.classList.add('hidden');
    document.getElementById('close-detail-modal')?.addEventListener('click', close);
    modal?.addEventListener('click', (e) => {
      if (e.target === modal) close();
    });
    document.getElementById('detail-complete-task-btn')?.addEventListener('click', async () => {
      if (!this._activeDetailTask) return;
      const done = this._activeDetailTask.status !== 'completed';
      await this.onToggleTask?.(this._activeDetailTask.id, done, this._activeDetailTask._listId);
      close();
    });
    document.getElementById('detail-task-time-save')?.addEventListener('click', () => {
      if (!this._activeDetailTask) return;
      const val = document.getElementById('detail-task-time-input')?.value || '';
      this.onSetTaskTime?.(this._activeDetailTask.id, val, this._activeDetailTask._listId);
      close();
    });
    document.getElementById('detail-task-time-clear')?.addEventListener('click', () => {
      if (!this._activeDetailTask) return;
      this.onSetTaskTime?.(this._activeDetailTask.id, '', this._activeDetailTask._listId);
      close();
    });
    document.getElementById('detail-delete-btn')?.addEventListener('click', async () => {
      if (this._activeDetailTask) {
        const linkedEv = this._activeDetailEvent;
        await this.onDeleteTask?.(this._activeDetailTask.id, this._activeDetailTask._listId);
        if (linkedEv) {
          const idx = this.events.findIndex((e) => e.id === linkedEv.id);
          if (idx !== -1) {
            this.events.splice(idx, 1);
            this.render();
          }
        }
        close();
        return;
      }
      if (!this._activeDetailEvent) return;
      await this.deleteEvent(this._activeDetailEvent);
      close();
    });
  }

  _syncViewButtons() {
    this.viewSwitcher?.querySelectorAll('button[data-view]').forEach((b) => {
      b.classList.toggle('active', b.dataset.view === this.view);
    });
  }

  _shiftPeriod(dir) {
    const a = this.anchorDate;
    if (this.view === 'day') this.anchorDate = addDays(a, dir);
    else if (this.view === 'week') this.anchorDate = addDays(a, dir * 7);
    else if (this.view === 'month') this.anchorDate = new Date(a.getFullYear(), a.getMonth() + dir, 1);
    else this.anchorDate = addDays(a, dir * 14);
    this._onRangeChanged();
  }

  async _onRangeChanged() {
    if (googleAuth.isSignedIn()) {
      await this._fetchLiveRange();
    } else {
      this.render();
    }
  }

  setFilter(text) {
    this.filterText = text.trim().toLowerCase();
    this.render();
  }

  getWritableCalendars() {
    return this.calendars.filter((c) => !c.accessRole || c.accessRole === 'owner' || c.accessRole === 'writer');
  }

  getLabelsForCalendar(calendarId) {
    const cal =
      this.calendars.find((c) => c.id === calendarId) ||
      this.calendars.find((c) => c.primary) ||
      this.calendars[0];
    return cal?.eventLabels || [];
  }

  _labelKey(calId, labelId) {
    return `${calId}::${labelId}`;
  }

  _allLabels() {
    const list = [];
    for (const cal of this.calendars) {
      if (this.hiddenCalendars.has(cal.id)) continue;
      for (const lbl of cal.eventLabels || []) {
        list.push({
          ...lbl,
          calendarId: cal.id,
          calendarName: cal.summary,
          key: this._labelKey(cal.id, lbl.id),
        });
      }
    }
    return list;
  }

  _renderCalendarsDropdown() {
    if (this.calDotsEl) {
      const visibleCals = this.calendars.filter((c) => !this.hiddenCalendars.has(c.id)).slice(0, 4);
      this.calDotsEl.innerHTML = visibleCals
        .map((c) => `<i style="background:${escapeHtml(c.backgroundColor || '#039be5')}"></i>`)
        .join('');
    }
    if (this.calListEl) {
      if (!this.calendars.length) {
        this.calListEl.innerHTML = '<div class="empty-state">No calendars</div>';
      } else {
        this.calListEl.innerHTML = this.calendars
          .map((c) => {
            const checked = !this.hiddenCalendars.has(c.id);
            return `
              <label class="cal-filter-row">
                <input type="checkbox" data-cal-id="${escapeHtml(c.id)}" ${checked ? 'checked' : ''} />
                <span class="cal-filter-dot" style="background:${escapeHtml(c.backgroundColor || '#039be5')}"></span>
                <span class="cal-filter-name">${escapeHtml(c.summary)}</span>
              </label>
            `;
          })
          .join('');
      }
    }

    // Render custom Google Calendar event labels section:
    // Named labels on top as rounded pills (deduplicated), unnamed color-only labels below as unique circular color swatches
    const allLabels = this._allLabels();
    const resetBtn = document.getElementById('cal-labels-reset-btn');
    if (this.calLabelsSection && this.calLabelsListEl) {
      if (!allLabels.length) {
        this.calLabelsSection.classList.add('hidden');
        this.calLabelsListEl.innerHTML = '';
        resetBtn?.classList.add('hidden');
      } else {
        this.calLabelsSection.classList.remove('hidden');
        const hasAnyHidden = allLabels.some((lbl) => this.hiddenLabels.has(lbl.key));
        resetBtn?.classList.toggle('hidden', !hasAnyHidden);

        // Deduplicate named labels by (name + color) across calendars so identical labels don't repeat
        const namedGroups = new Map();
        const colorGroups = new Map();
        const normalizeHex = (raw) => {
          const s = String(raw || '#039be5').trim().toLowerCase();
          if (/^#[0-9a-f]{3}$/.test(s)) {
            return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`;
          }
          return s;
        };

        for (const lbl of allLabels) {
          const bg = (lbl.backgroundColor || '#039be5').trim();
          const bgNorm = normalizeHex(bg);
          if (hasProperLabelName(lbl)) {
            const groupId = `${lbl.name.trim().toLowerCase()}::${bgNorm}`;
            if (!namedGroups.has(groupId)) {
              namedGroups.set(groupId, {
                name: lbl.name.trim(),
                backgroundColor: bg,
                keys: [],
                calendars: new Set(),
              });
            }
            const g = namedGroups.get(groupId);
            g.keys.push(lbl.key);
            if (lbl.calendarName) g.calendars.add(lbl.calendarName);
          } else {
            // Deduplicate color-only labels across ALL calendars by normalized hex color
            if (!colorGroups.has(bgNorm)) {
              colorGroups.set(bgNorm, {
                backgroundColor: bg,
                keys: [],
                calendars: new Set(),
              });
            }
            const g = colorGroups.get(bgNorm);
            g.keys.push(lbl.key);
            if (lbl.calendarName) g.calendars.add(lbl.calendarName);
          }
        }

        const namedList = Array.from(namedGroups.values());
        // Keep each unique unnamed color once (skip if that exact color is already shown only as a named label with no distinct unnamed events)
        const colorList = Array.from(colorGroups.values());

        const namedHtml = namedList.length
          ? `<div class="cal-label-pills">${namedList
              .map((g) => {
                const visible = !g.keys.every((k) => this.hiddenLabels.has(k));
                const tip = `${g.name} — click to ${visible ? 'hide' : 'show'}`;
                return `
                  <button
                    type="button"
                    class="cal-label-pill ${visible ? 'is-visible' : 'is-hidden'}"
                    data-label-keys="${escapeHtml(g.keys.join('|'))}"
                    aria-pressed="${visible}"
                    title="${escapeHtml(tip)}"
                  >
                    <span class="cal-label-pill-dot" style="background:${escapeHtml(g.backgroundColor)}"></span>
                    <span class="cal-label-pill-name">${escapeHtml(g.name)}</span>
                  </button>
                `;
              })
              .join('')}</div>`
          : '';

        const swatchesHtml = colorList.length
          ? `<div class="cal-color-swatches" role="group" aria-label="Color-only labels">${colorList
              .map((g) => {
                const visible = !g.keys.every((k) => this.hiddenLabels.has(k));
                const tip = `Color ${g.backgroundColor} — click to ${visible ? 'hide' : 'show'}`;
                return `
                  <button
                    type="button"
                    class="cal-color-swatch ${visible ? 'is-visible' : 'is-hidden'}"
                    data-label-keys="${escapeHtml(g.keys.join('|'))}"
                    aria-pressed="${visible}"
                    aria-label="${escapeHtml(tip)}"
                    title="${escapeHtml(tip)}"
                    style="background:${escapeHtml(g.backgroundColor)}"
                  ></button>
                `;
              })
              .join('')}</div>`
          : '';

        this.calLabelsListEl.innerHTML = `${namedHtml}${swatchesHtml}`;
      }
    }

    // Populate calendar picker inside Create Event modal
    const select = document.getElementById('create-calendar-select');
    if (select) {
      const prev = select.value;
      const writable = this.getWritableCalendars();
      const list = writable.length ? writable : [{ id: 'primary', summary: 'Primary' }];
      select.innerHTML = list
        .map(
          (c) =>
            `<option value="${escapeHtml(c.id)}" ${
              prev ? (c.id === prev ? 'selected' : '') : c.primary ? 'selected' : ''
            }>${escapeHtml(c.summary)}</option>`
        )
        .join('');
    }
  }

  _visibleBounds() {
    const a = this.anchorDate;
    if (this.view === 'day') {
      const start = new Date(a.getFullYear(), a.getMonth(), a.getDate(), 0, 0, 0);
      return { start, end: addDays(start, 1) };
    }
    if (this.view === 'week') {
      const start = startOfWeekMonday(a);
      return { start, end: addDays(start, 7) };
    }
    if (this.view === 'month') {
      const firstOfMonth = new Date(a.getFullYear(), a.getMonth(), 1);
      const start = startOfWeekMonday(firstOfMonth);
      return { start, end: addDays(start, 42) };
    }
    const start = new Date(a.getFullYear(), a.getMonth(), a.getDate(), 0, 0, 0);
    return { start, end: addDays(start, 30) };
  }

  async refresh({ demoMode, demoData }) {
    this.demoMode = demoMode;
    this.demoData = demoData;

    if (googleAuth.isSignedIn()) {
      await this._fetchCalendarList();
      await this._fetchLiveRange();
      return;
    }

    if (demoMode && demoData) {
      this.calendars = demoData.calendars || [
        { id: 'cal-personal', summary: 'Personal', backgroundColor: '#039be5', primary: true, accessRole: 'owner' },
        { id: 'cal-work', summary: 'Work', backgroundColor: '#3f51b5', primary: false, accessRole: 'owner' },
        { id: 'cal-health', summary: 'Life & Health', backgroundColor: '#33b679', primary: false, accessRole: 'owner' },
      ];
      this._renderCalendarsDropdown();
      this.events = demoData.calendar;
      this.render();
      return;
    }

    this.calendars = [];
    this.events = [];
    this._renderCalendarsDropdown();
    this.render();
  }

  async _fetchCalendarList() {
    // Also fetch official Google color palette for legacy colorId fallback
    googleAuth
      .fetchJson('https://www.googleapis.com/calendar/v3/colors')
      .then((palette) => {
        if (palette?.event) {
          for (const [id, def] of Object.entries(palette.event)) {
            if (def?.background) this.eventColorPalette[id] = def.background;
          }
        }
      })
      .catch(() => {});

    try {
      const res = await googleAuth.fetchJson(
        'https://www.googleapis.com/calendar/v3/users/me/calendarList?showHidden=false'
      );
      const rawItems = (res.items || []).map((c) => ({
        id: c.id,
        summary: c.summaryOverride || c.summary || 'Calendar',
        backgroundColor: c.backgroundColor || '#039be5',
        primary: Boolean(c.primary),
        selected: c.selected !== false,
        accessRole: c.accessRole,
        eventLabels: c.labelProperties?.eventLabels || [],
      }));

      // Fetch each calendar's metadata with eventLabelVersion=1 to load custom Google Calendar labels & custom colors
      const enriched = await Promise.all(
        rawItems.map(async (cal) => {
          try {
            const meta = await googleAuth.fetchJson(
              `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(cal.id)}?eventLabelVersion=1`
            );
            const rawLabels = meta?.labelProperties?.eventLabels || cal.eventLabels || [];
            const eventLabels = rawLabels
              .filter((l) => l && l.id)
              .map((l) => ({
                id: String(l.id),
                name: (l.name || '').trim(),
                backgroundColor: l.backgroundColor || cal.backgroundColor || '#039be5',
              }));
            return { ...cal, eventLabels };
          } catch {
            return cal;
          }
        })
      );

      // Put primary first, then alphabetical
      enriched.sort((a, b) => (a.primary !== b.primary ? (a.primary ? -1 : 1) : a.summary.localeCompare(b.summary)));
      this.calendars = enriched;
    } catch {
      // Fallback if calendar.readonly wasn't granted yet
      this.calendars = [
        {
          id: 'primary',
          summary: 'Primary',
          backgroundColor: '#039be5',
          primary: true,
          accessRole: 'owner',
          eventLabels: [],
        },
      ];
    }
    this._renderCalendarsDropdown();
  }

  async _fetchLiveRange() {
    const { start, end } = this._visibleBounds();
    const activeCals = this.calendars.filter((c) => !this.hiddenCalendars.has(c.id));
    if (!activeCals.length) {
      this.events = [];
      this.render();
      return;
    }

    try {
      const baseParams = {
        timeMin: start.toISOString(),
        timeMax: end.toISOString(),
        singleEvents: 'true',
        orderBy: 'startTime',
        maxResults: '250',
      };
      const paramsWithLabels = new URLSearchParams({ ...baseParams, eventLabelVersion: '1' });
      const paramsLegacy = new URLSearchParams(baseParams);

      const batches = await Promise.all(
        activeCals.map(async (cal) => {
          const baseUrl = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(cal.id)}/events`;
          try {
            let res;
            try {
              res = await googleAuth.fetchJson(`${baseUrl}?${paramsWithLabels}`);
            } catch {
              // Graceful fallback if a subscribed/holiday calendar doesn't support eventLabelVersion=1
              res = await googleAuth.fetchJson(`${baseUrl}?${paramsLegacy}`);
            }
            return (res.items || [])
              .filter((ev) => ev.status !== 'cancelled')
              .map((ev) => ({
                ...ev,
                _calendarId: cal.id,
                _calendarName: cal.summary,
                _calendarColor: cal.backgroundColor,
              }));
          } catch {
            return [];
          }
        })
      );

      this.events = batches.flat();
    } catch (err) {
      showToast(`Calendar sync error: ${err.message}`);
    }
    this.render();
  }

  async createEvent({ title, date, allDay, startTime, endTime, location, description, eventLabelId, calendarId }) {
    const targetCalId = calendarId || 'primary';
    const calObj = this.calendars.find((c) => c.id === targetCalId);
    const resource = {
      summary: title,
      location: location || undefined,
      description: description || undefined,
    };
    if (eventLabelId) {
      resource.eventLabelId = eventLabelId;
    }

    if (allDay) {
      const nextDay = toYmd(addDays(new Date(`${date}T00:00:00`), 1));
      resource.start = { date };
      resource.end = { date: nextDay };
    } else {
      const startDt = new Date(`${date}T${startTime || '09:00'}:00`);
      let endDt = new Date(`${date}T${endTime || '10:00'}:00`);
      if (endDt <= startDt) endDt = new Date(startDt.getTime() + 60 * 60000);
      resource.start = { dateTime: startDt.toISOString() };
      resource.end = { dateTime: endDt.toISOString() };
    }

    if (googleAuth.isSignedIn()) {
      try {
        const qs = eventLabelId ? '?eventLabelVersion=1' : '';
        const created = await googleAuth.fetchJson(
          `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(targetCalId)}/events${qs}`,
          {
            method: 'POST',
            body: JSON.stringify(resource),
          }
        );
        this.events.push({
          ...created,
          eventLabelId: created.eventLabelId || eventLabelId || undefined,
          _calendarId: targetCalId,
          _calendarName: calObj?.summary || 'Primary',
          _calendarColor: calObj?.backgroundColor || '#039be5',
        });
        this.render();
        showToast('Event added to Google Calendar');
      } catch (err) {
        showToast(`Could not create event: ${err.message}`);
      }
      return;
    }

    if (this.demoMode) {
      this.events.push({
        ...resource,
        id: `demo-ev-${Date.now()}`,
        _calendarId: targetCalId,
        _calendarName: calObj?.summary || 'Personal',
        _calendarColor: calObj?.backgroundColor || '#039be5',
      });
      this.render();
      showToast('Event added (Demo Mode)');
    } else {
      showToast('Sign in with Google to add events.');
    }
  }

  async deleteEvent(ev) {
    const idx = this.events.findIndex((e) => e.id === ev.id);
    if (idx === -1) return;

    if (googleAuth.isSignedIn()) {
      try {
        const calId = ev._calendarId || 'primary';
        await googleAuth.fetchJson(
          `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calId)}/events/${encodeURIComponent(
            ev.id
          )}`,
          { method: 'DELETE' }
        );
        this.events.splice(idx, 1);
        this.render();
        showToast('Event deleted from Google Calendar');
      } catch (err) {
        showToast(`Could not delete event: ${err.message}`);
      }
      return;
    }

    this.events.splice(idx, 1);
    this.render();
    showToast('Event deleted');
  }

  _eventLabel(ev) {
    if (!ev.eventLabelId) return null;
    const cal = this.calendars.find((c) => c.id === ev._calendarId);
    const match = cal?.eventLabels?.find((l) => String(l.id) === String(ev.eventLabelId));
    if (match) return match;
    for (const c of this.calendars) {
      const found = c.eventLabels?.find((l) => String(l.id) === String(ev.eventLabelId));
      if (found) return found;
    }
    return null;
  }

  _eventColor(ev) {
    const lbl = this._eventLabel(ev);
    if (lbl?.backgroundColor) return lbl.backgroundColor;
    if (ev.colorHex) return ev.colorHex;
    if (ev.colorId && this.eventColorPalette[ev.colorId]) return this.eventColorPalette[ev.colorId];
    if (ev._calendarColor) return ev._calendarColor;
    const cal = this.calendars.find((c) => c.id === ev._calendarId);
    return cal?.backgroundColor || '#039be5';
  }

  _isAllDay(ev) {
    return Boolean(ev.start?.date && !ev.start?.dateTime);
  }

  _eventDateYmd(ev) {
    if (ev.start?.date) return ev.start.date;
    if (ev.start?.dateTime) return toYmd(new Date(ev.start.dateTime));
    return '';
  }

  _extractLinkedTaskInfo(ev) {
    const rawDesc = ev?.description || '';
    const taskUrlMatch = rawDesc.match(/https?:\/\/tasks\.google\.com\/task\/([A-Za-z0-9_-]+)/i);
    const taskId = taskUrlMatch?.[1] || null;
    const taskUrl = taskUrlMatch?.[0] || null;

    // Strip Google Calendar's auto-injected read-only task warning boilerplate
    const cleanedDesc = rawDesc
      .replace(
        /Changes made to the title,\s*description,?\s+or attachments will not be saved\.?\s*To make edits,\s*please go to:\s*(?:<a\b[^>]*>)?https?:\/\/tasks\.google\.com\/task\/[A-Za-z0-9_-]+[^\s<]*(?:<\/a>)?/gi,
        ''
      )
      .replace(/^(?:\s|<br\s*\/?>)+|(?:\s|<br\s*\/?>)+$/gi, '')
      .trim();

    return { taskId, taskUrl, cleanedDesc };
  }

  _isTaskEvent(ev) {
    if (!ev) return false;
    if (ev.eventType === 'task') return true;
    if (this._extractLinkedTaskInfo(ev).taskId) return true;
    if (ev.source?.url && /tasks\.google\.com/i.test(ev.source.url)) return true;
    return false;
  }

  _filteredEvents() {
    return this.events.filter((ev) => {
      if (ev._calendarId && this.hiddenCalendars.has(ev._calendarId)) return false;
      if (ev.eventLabelId && ev._calendarId && this.hiddenLabels.has(this._labelKey(ev._calendarId, ev.eventLabelId))) {
        return false;
      }
      if (!this.showTasks && this._isTaskEvent(ev)) {
        return false;
      }
      if (this.filterText) {
        const lbl = this._eventLabel(ev);
        const { cleanedDesc } = this._extractLinkedTaskInfo(ev);
        const hay = `${ev.summary || ''} ${ev.location || ''} ${cleanedDesc} ${ev._calendarName || ''} ${
          lbl?.name || ''
        }`.toLowerCase();
        if (!hay.includes(this.filterText)) return false;
      }
      return true;
    });
  }

  _tasksByDateMap() {
    const map = new Map();
    if (!this.showTasks || !this.getTasks) return map;
    for (const t of this.getTasks() || []) {
      if (!t.due) continue;
      if (this.filterText && !`${t.title || ''} ${t.notes || ''}`.toLowerCase().includes(this.filterText)) continue;
      const ymd = t.due.slice(0, 10);
      if (!map.has(ymd)) map.set(ymd, []);
      map.get(ymd).push(t);
    }
    return map;
  }

  _taskMatchKey(title, ymd) {
    return `${String(title || '').trim().toLowerCase()}::${ymd || ''}`;
  }

  _collectShadowTaskSets(events) {
    const timedIds = new Set();
    const timedKeys = new Set();
    const allDayIds = new Set();
    const allDayKeys = new Set();

    // Scan all loaded calendar events so a timed task is never misclassified as all-day
    for (const ev of events) {
      if (!this._isTaskEvent(ev)) continue;
      const ymd = this._eventDateYmd(ev);
      const { taskId } = this._extractLinkedTaskInfo(ev);
      const linked = this.findTaskById?.(taskId, ev) || null;
      const key = this._taskMatchKey(ev.summary, ymd);
      const targetIds = this._isAllDay(ev) ? allDayIds : timedIds;
      const targetKeys = this._isAllDay(ev) ? allDayKeys : timedKeys;
      if (taskId) targetIds.add(taskId);
      if (linked?.id) targetIds.add(linked.id);
      if (ev.summary && ymd) targetKeys.add(key);
    }
    return { timedIds, timedKeys, allDayIds, allDayKeys };
  }

  _isTimedTask(task, ymd, shadowSets) {
    if (!task) return false;
    if (task.dueTime) return true;
    if (shadowSets.timedIds.has(task.id)) return true;
    if (task.title && ymd && shadowSets.timedKeys.has(this._taskMatchKey(task.title, ymd))) return true;
    return false;
  }

  _taskCheckIconSvg(done) {
    if (done) {
      return `<svg class="cal-task-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="6.25" stroke="currentColor" stroke-width="1.5"/><path d="M5.2 8.1l1.9 1.9 3.7-3.8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
    }
    return `<svg class="cal-task-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="6.25" stroke="currentColor" stroke-width="1.5"/></svg>`;
  }

  _formatTaskTimeLabel(timeOrDate) {
    if (timeOrDate instanceof Date) {
      return formatTime(timeOrDate);
    }
    if (typeof timeOrDate === 'string' && /^\d{1,2}:\d{2}$/.test(timeOrDate.trim())) {
      const [hh, mm] = timeOrDate.trim().split(':').map(Number);
      const d = new Date();
      d.setHours(hh || 0, mm || 0, 0, 0);
      return formatTime(d);
    }
    return String(timeOrDate || '');
  }

  _updatePeriodLabel() {
    const a = this.anchorDate;
    if (this.view === 'day') {
      this.periodLabel.textContent = a.toLocaleDateString([], {
        weekday: 'long',
        month: 'long',
        day: 'numeric',
        year: 'numeric',
      });
    } else if (this.view === 'week') {
      const start = startOfWeekMonday(a);
      const end = addDays(start, 6);
      if (start.getMonth() === end.getMonth()) {
        this.periodLabel.textContent = `${start.toLocaleDateString([], { month: 'long' })} ${start.getDate()} – ${end.getDate()}, ${end.getFullYear()}`;
      } else {
        this.periodLabel.textContent = `${start.toLocaleDateString([], { month: 'short', day: 'numeric' })} – ${end.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })}`;
      }
    } else if (this.view === 'month') {
      this.periodLabel.textContent = a.toLocaleDateString([], { month: 'long', year: 'numeric' });
    } else {
      this.periodLabel.textContent = `Schedule · ${a.toLocaleDateString([], { month: 'long', year: 'numeric' })}`;
    }
  }

  render() {
    this._updatePeriodLabel();
    if (this.view === 'day') {
      this._renderTimeGrid([new Date(this.anchorDate.getFullYear(), this.anchorDate.getMonth(), this.anchorDate.getDate())]);
    } else if (this.view === 'week') {
      const mon = startOfWeekMonday(this.anchorDate);
      this._renderTimeGrid(Array.from({ length: 7 }, (_, i) => addDays(mon, i)));
    } else if (this.view === 'month') {
      this._renderMonthGrid();
    } else {
      this._renderScheduleView();
    }
  }

  _renderTimeGrid(days) {
    const todayYmd = toYmd(new Date());
    const events = this._filteredEvents();
    const tasksByDate = this._tasksByDateMap();
    const shadowSets = this._collectShadowTaskSets(this.events);
    const colTemplate = `56px repeat(${days.length}, minmax(0, 1fr))`;

    const headerCells = days
      .map((d) => {
        const ymd = toYmd(d);
        const isToday = ymd === todayYmd;
        return `
          <div class="timegrid-day-head ${isToday ? 'is-today' : ''}" data-jump-day="${ymd}" title="Open Day view">
            <div class="day-dow">${escapeHtml(d.toLocaleDateString([], { weekday: 'short' }))}</div>
            <div class="day-num">${d.getDate()}</div>
          </div>
        `;
      })
      .join('');

    // All-day events + All-day tasks ONLY (timed tasks never appear in this bar)
    const alldayCells = days
      .map((d) => {
        const ymd = toYmd(d);
        const allDayRegularEvs = events.filter(
          (ev) => this._isAllDay(ev) && !this._isTaskEvent(ev) && this._eventDateYmd(ev) === ymd
        );
        const allDayShadowTaskEvs = events.filter(
          (ev) => this._isAllDay(ev) && this._isTaskEvent(ev) && this._eventDateYmd(ev) === ymd
        );
        const allDayApiTasks = (tasksByDate.get(ymd) || []).filter((t) => {
          if (this._isTimedTask(t, ymd, shadowSets)) return false;
          if (shadowSets.allDayIds.has(t.id)) return false;
          if (t.title && shadowSets.allDayKeys.has(this._taskMatchKey(t.title, ymd))) return false;
          return true;
        });

        const evPills = allDayRegularEvs
          .map((ev) => {
            const color = this._eventColor(ev);
            const fg = contrastTextColor(color);
            const lbl = this._eventLabel(ev);
            const tip = [ev.summary || '(Untitled)', lbl?.name ? `[${lbl.name}]` : '', ev._calendarName ? `(${ev._calendarName})` : '']
              .filter(Boolean)
              .join(' ');
            return `<div class="cal-pill" data-event-id="${escapeHtml(ev.id)}" style="background:${escapeHtml(
              color
            )};color:${fg}" title="${escapeHtml(tip)}">${escapeHtml(ev.summary || '(Untitled)')}</div>`;
          })
          .join('');

        const shadowTaskPills = allDayShadowTaskEvs
          .map((ev) => {
            const { taskId } = this._extractLinkedTaskInfo(ev);
            const linked = this.findTaskById?.(taskId, ev) || null;
            const done = linked?.status === 'completed';
            const title = ev.summary || linked?.title || '(Untitled task)';
            const taskAttrs = linked
              ? `data-cal-task-id="${escapeHtml(linked.id)}" data-cal-task-list-id="${escapeHtml(linked._listId || '')}" data-completed="${done}"`
              : `data-completed="${done}"`;
            return `<div class="cal-pill task-pill ${done ? 'completed' : ''}" data-event-id="${escapeHtml(
              ev.id
            )}" ${taskAttrs} title="${escapeHtml(title)} — click to view details">
              <span class="cal-task-check" data-cal-task-toggle title="Toggle complete">${this._taskCheckIconSvg(done)}</span>
              <span class="cal-task-title">${escapeHtml(title)}</span>
            </div>`;
          })
          .join('');

        const taskPills = allDayApiTasks
          .map((t) => {
            const done = t.status === 'completed';
            const listHint = t._listTitle ? ` (${t._listTitle})` : '';
            return `<div class="cal-pill task-pill ${done ? 'completed' : ''}" data-cal-task-id="${escapeHtml(
              t.id
            )}" data-cal-task-list-id="${escapeHtml(t._listId || '')}" data-completed="${done}" title="${escapeHtml(
              `${t.title}${listHint} — click to view details`
            )}">
              <span class="cal-task-check" data-cal-task-toggle title="Toggle complete">${this._taskCheckIconSvg(done)}</span>
              <span class="cal-task-title">${escapeHtml(t.title)}</span>
            </div>`;
          })
          .join('');

        return `<div class="allday-cell" data-month-date="${ymd}">${evPills}${shadowTaskPills}${taskPills}</div>`;
      })
      .join('');

    const now = new Date();
    const nowMinutes = now.getHours() * 60 + now.getMinutes();

    // Pre-collect timed regular events & timed tasks for every visible day so we can
    // compress hours that are completely empty across the entire view.
    const activeHours = new Array(24).fill(false);
    const dayEntries = days.map((d) => {
      const ymd = toYmd(d);
      if (ymd === todayYmd) {
        activeHours[now.getHours()] = true;
      }

      // Regular timed events (exclude Google Calendar task shadow events so timed tasks float on top cleanly)
      const timedRegular = events.filter(
        (ev) => !this._isAllDay(ev) && !this._isTaskEvent(ev) && this._eventDateYmd(ev) === ymd
      );
      for (const ev of timedRegular) {
        const s = new Date(ev.start.dateTime);
        const e = new Date(ev.end?.dateTime || s.getTime() + 3600000);
        const startMin = s.getHours() * 60 + s.getMinutes();
        const durMin = Math.max(15, (e - s) / 60000);
        const endMin = Math.min(1440, startMin + durMin);
        const hStart = Math.max(0, Math.min(23, Math.floor(startMin / 60)));
        const hEnd = Math.max(hStart, Math.min(23, Math.floor(Math.max(startMin, endMin - 0.001) / 60)));
        for (let h = hStart; h <= hEnd; h++) {
          activeHours[h] = true;
        }
      }

      // Google Calendar-style timed task pills (both Google Calendar timed task shadow events & local timed tasks)
      const timedTaskItems = [];
      const timedShadowEvs = events.filter(
        (ev) => !this._isAllDay(ev) && this._isTaskEvent(ev) && this._eventDateYmd(ev) === ymd
      );
      for (const ev of timedShadowEvs) {
        const s = new Date(ev.start.dateTime);
        const rawEnd = ev.end?.dateTime && !ev.endTimeUnspecified ? new Date(ev.end.dateTime) : null;
        const startMin = s.getHours() * 60 + s.getMinutes();
        const durMin = rawEnd && rawEnd > s ? (rawEnd - s) / 60000 : 0;
        const { taskId } = this._extractLinkedTaskInfo(ev);
        const linked = this.findTaskById?.(taskId, ev) || null;
        timedTaskItems.push({
          kind: 'shadow',
          ev,
          linked,
          startMin,
          durMin,
          title: ev.summary || linked?.title || '(Untitled task)',
          timeLabel: this._formatTaskTimeLabel(s),
          endTimeLabel: durMin > 0 ? this._formatTaskTimeLabel(rawEnd) : '',
          done: linked?.status === 'completed',
          listTitle: linked?._listTitle || '',
        });
      }

      const localTimedTasks = (tasksByDate.get(ymd) || []).filter((t) => {
        if (!t.dueTime) return false;
        if (shadowSets.timedIds.has(t.id)) return false;
        if (t.title && shadowSets.timedKeys.has(this._taskMatchKey(t.title, ymd))) return false;
        return true;
      });
      for (const t of localTimedTasks) {
        const [hh, mm] = t.dueTime.split(':').map(Number);
        const startMin = (hh || 0) * 60 + (mm || 0);
        timedTaskItems.push({
          kind: 'task',
          task: t,
          startMin,
          durMin: 0,
          title: t.title || '(Untitled task)',
          timeLabel: this._formatTaskTimeLabel(t.dueTime),
          endTimeLabel: '',
          done: t.status === 'completed',
          listTitle: t._listTitle || '',
        });
      }

      timedTaskItems.sort((a, b) => a.startMin - b.startMin);
      for (const item of timedTaskItems) {
        const spanMin = Math.max(15, item.durMin || 0);
        const endMin = Math.min(1440, item.startMin + spanMin);
        const hStart = Math.max(0, Math.min(23, Math.floor(item.startMin / 60)));
        const hEnd = Math.max(hStart, Math.min(23, Math.floor(Math.max(item.startMin, endMin - 0.001) / 60)));
        for (let h = hStart; h <= hEnd; h++) {
          activeHours[h] = true;
        }
      }

      return { d, ymd, timedRegular, timedTaskItems };
    });

    const hourHeights = activeHours.map((active) => (active ? HOUR_HEIGHT : COMPACT_HOUR_HEIGHT));
    const hourTops = [0];
    for (let h = 0; h < 24; h++) {
      hourTops.push(hourTops[h] + hourHeights[h]);
    }
    const totalGridHeight = hourTops[24];
    const minutesToPx = (totalMin) => {
      const clamped = Math.max(0, Math.min(1440, totalMin));
      if (clamped >= 1440) return totalGridHeight;
      const h = Math.floor(clamped / 60);
      const frac = (clamped - h * 60) / 60;
      return hourTops[h] + frac * hourHeights[h];
    };

    const hoursHtml = Array.from({ length: 24 }, (_, h) => {
      const label = h === 0 ? '' : `${String(h).padStart(2, '0')}:00`;
      const compactCls = activeHours[h] ? '' : ' is-compact-hour';
      return `<div class="time-label${compactCls}" style="height:${hourHeights[h]}px">${label}</div>`;
    }).join('');

    const dayColsHtml = dayEntries
      .map(({ ymd, timedRegular, timedTaskItems }) => {
        const slots = Array.from({ length: 24 }, (_, h) => {
          const compactCls = activeHours[h] ? '' : ' is-compact-hour';
          return `<div class="hour-slot${compactCls}" style="height:${hourHeights[h]}px" data-slot-date="${ymd}" data-slot-hour="${h}" title="Click to add event or task at ${String(
            h
          ).padStart(2, '0')}:00"></div>`;
        }).join('');

        const positioned = this._layoutOverlaps(timedRegular);
        const eventHeaderTops = [];
        const blocks = positioned
          .map(({ ev, leftPct, widthPct, zIndex, headerRightInsetPct }) => {
            const s = new Date(ev.start.dateTime);
            const rawEnd = ev.end?.dateTime && !ev.endTimeUnspecified ? new Date(ev.end.dateTime) : null;
            const hasDuration = Boolean(rawEnd && rawEnd > s);
            const e = hasDuration ? rawEnd : s;
            const startMin = s.getHours() * 60 + s.getMinutes();
            const durMin = hasDuration ? Math.max(25, (e - s) / 60000) : 25;
            const rawTopPx = minutesToPx(startMin);
            const bottomPx = minutesToPx(Math.min(1440, startMin + durMin));
            const heightPx = Math.max(22, bottomPx - rawTopPx - 2);
            const topPx = Math.min(rawTopPx, Math.max(0, totalGridHeight - heightPx));
            eventHeaderTops.push(topPx);
            const color = this._eventColor(ev);
            const fg = contrastTextColor(color);
            const lbl = this._eventLabel(ev);
            const timeRangeTxt = hasDuration ? `${formatTime(s)} – ${formatTime(e)}` : formatTime(s);
            const tipParts = [ev.summary || '(Untitled)', timeRangeTxt];
            if (lbl?.name) tipParts.push(`[${lbl.name}]`);
            if (ev._calendarName) tipParts.push(`(${ev._calendarName})`);
            const compact = !hasDuration || heightPx < 36;
            const insetStyle = headerRightInsetPct > 0 ? `;padding-right:calc(${headerRightInsetPct}% + 6px)` : '';

            return `
              <div
                class="cal-event-block ${compact ? 'is-compact' : ''}"
                data-event-id="${escapeHtml(ev.id)}"
                style="top:${topPx}px;height:${heightPx}px;left:calc(${leftPct}% + 2px);width:calc(${widthPct}% - 4px);z-index:${zIndex};background:${escapeHtml(color)};color:${fg}${insetStyle}"
                title="${escapeHtml(tipParts.join(' '))}"
              >
                <div class="cal-event-block-title">${escapeHtml(ev.summary || '(Untitled)')}${
                  compact ? `<span class="cal-event-block-inline-time">, ${escapeHtml(formatTime(s))}</span>` : ''
                }</div>
                ${
                  !compact
                    ? `<div class="cal-event-block-time">${escapeHtml(timeRangeTxt)}${
                        lbl?.name ? ` · ${escapeHtml(lbl.name)}` : ''
                      }</div>`
                    : ''
                }
              </div>
            `;
          })
          .join('');

        // Layout simultaneous timed tasks so they never obscure each other, while floating cleanly over long events
        const positionedTasks = this._layoutTimedTasks(timedTaskItems, eventHeaderTops, minutesToPx);
        const taskBlocks = positionedTasks
          .map(({ item, topPx: rawTopPx, leftCss, widthCss, zIndex }) => {
            const done = item.done;
            const listHint = item.listTitle ? ` (${item.listTitle})` : '';
            const hasDur = (item.durMin || 0) > 0;
            const bottomPx = hasDur ? minutesToPx(Math.min(1440, item.startMin + item.durMin)) : rawTopPx + 22;
            const heightPx = Math.max(22, hasDur ? bottomPx - rawTopPx - 2 : 22);
            const topPx = Math.min(rawTopPx, Math.max(0, totalGridHeight - heightPx));
            const timeDisplay = hasDur && item.endTimeLabel ? `${item.timeLabel} – ${item.endTimeLabel}` : item.timeLabel;
            const tip = `${item.title}, ${timeDisplay}${listHint} — click to view details`;
            const dataAttrs =
              item.kind === 'shadow'
                ? `data-event-id="${escapeHtml(item.ev.id)}"${
                    item.linked
                      ? ` data-cal-task-id="${escapeHtml(item.linked.id)}" data-cal-task-list-id="${escapeHtml(
                          item.linked._listId || ''
                        )}"`
                      : ''
                  } data-completed="${done}"`
                : `data-cal-task-id="${escapeHtml(item.task.id)}" data-cal-task-list-id="${escapeHtml(
                    item.task._listId || ''
                  )}" data-completed="${done}"`;

            return `
              <div
                class="cal-task-block ${done ? 'completed' : ''} ${heightPx >= 38 ? 'is-tall' : ''}"
                ${dataAttrs}
                style="top:${topPx}px;height:${heightPx}px;left:${leftCss};width:${widthCss};z-index:${zIndex}"
                title="${escapeHtml(tip)}"
              >
                <span class="cal-task-check" data-cal-task-toggle title="Toggle complete">${this._taskCheckIconSvg(done)}</span>
                <span class="cal-task-label"><span class="cal-task-title">${escapeHtml(
                  item.title
                )}</span><span class="cal-task-time">, ${escapeHtml(timeDisplay)}</span></span>
              </div>
            `;
          })
          .join('');

        const nowLine =
          ymd === todayYmd ? `<div class="now-line" style="top:${minutesToPx(nowMinutes)}px"></div>` : '';

        return `<div class="day-col">${slots}${blocks}${taskBlocks}${nowLine}</div>`;
      })
      .join('');

    const prevScroll = document.getElementById('cal-timegrid-scroll')?.scrollTop ?? null;

    this.viewport.innerHTML = `
      <div class="timegrid-header" style="grid-template-columns:${colTemplate}">
        <div class="timegrid-gutter-head">GMT${now.getTimezoneOffset() <= 0 ? '+' : '-'}${Math.abs(Math.round(now.getTimezoneOffset() / 60))}</div>
        ${headerCells}
      </div>
      <div class="allday-row" style="grid-template-columns:${colTemplate}">
        <div class="allday-gutter">All day<br/>/ Tasks</div>
        ${alldayCells}
      </div>
      <div class="timegrid-scroll" id="cal-timegrid-scroll">
        <div class="timegrid-body" style="grid-template-columns:${colTemplate};min-height:${totalGridHeight}px">
          <div class="time-gutter">${hoursHtml}</div>
          ${dayColsHtml}
        </div>
      </div>
    `;

    const scrollEl = document.getElementById('cal-timegrid-scroll');
    if (scrollEl) {
      if (this.didInitialScroll && prevScroll !== null) {
        scrollEl.scrollTop = prevScroll;
      } else {
        const firstActiveHour = activeHours.findIndex(Boolean);
        const targetTop = firstActiveHour >= 0 ? Math.max(0, hourTops[firstActiveHour] - 28) : hourTops[7];
        scrollEl.scrollTop = targetTop;
        this.didInitialScroll = true;
      }
    }
  }

  _layoutOverlaps(events) {
    if (!events.length) return [];

    // Sort by start time ascending, then duration descending (longer events sit wider underneath,
    // shorter overlapping events cascade neatly on top to the right — matching Google Calendar)
    const items = events
      .map((ev) => {
        const startMs = new Date(ev.start.dateTime).getTime();
        const rawEndMs = new Date(ev.end?.dateTime || startMs + 3600000).getTime();
        const endMs = Math.max(rawEndMs, startMs + 15 * 60000);
        const visEndMs = Math.max(endMs, startMs + 28 * 60000);
        return { ev, startMs, endMs, visEndMs, durMs: endMs - startMs };
      })
      .sort((a, b) => a.startMs - b.startMs || b.durMs - a.durMs);

    // Partition into connected overlap clusters
    const clusters = [];
    let current = [];
    let clusterEnd = -Infinity;
    for (const item of items) {
      if (current.length && item.startMs >= clusterEnd) {
        clusters.push(current);
        current = [];
        clusterEnd = -Infinity;
      }
      current.push(item);
      clusterEnd = Math.max(clusterEnd, item.visEndMs);
    }
    if (current.length) clusters.push(current);

    const SAME_BAND_MS = 35 * 60000;
    const result = [];

    for (const cluster of clusters) {
      // Assign greedy columns within cluster
      const colEnds = [];
      for (const entry of cluster) {
        let col = colEnds.findIndex((endTime) => endTime <= entry.startMs);
        if (col === -1) {
          col = colEnds.length;
          colEnds.push(entry.visEndMs);
        } else {
          colEnds[col] = entry.visEndMs;
        }
        entry.col = col;
      }

      const totalCols = colEnds.length;

      cluster.forEach((entry, idx) => {
        if (totalCols === 1) {
          result.push({
            ev: entry.ev,
            leftPct: 0,
            widthPct: 98,
            zIndex: 6,
            headerRightInsetPct: 0,
          });
          return;
        }

        const overlapping = cluster.filter(
          (other) => other !== entry && other.startMs < entry.visEndMs && other.visEndMs > entry.startMs
        );
        const leftOverlaps = overlapping.filter((other) => other.col < entry.col);
        const rightOverlaps = overlapping.filter((other) => other.col > entry.col);

        const sharesHeaderWithLeft = leftOverlaps.some(
          (other) => Math.abs(entry.startMs - other.startMs) < SAME_BAND_MS
        );
        const rightSharesHeader = rightOverlaps.some(
          (other) => Math.abs(other.startMs - entry.startMs) < SAME_BAND_MS
        );

        let leftPct = 0;
        let widthPct = 98;

        if (entry.col === 0) {
          leftPct = 0;
          if (!rightOverlaps.length) {
            widthPct = 98;
          } else if (rightSharesHeader) {
            // Wide underneath, letting the cascaded right event overlap cleanly like Google Calendar
            widthPct = totalCols === 2 ? 82 : 76;
          } else {
            // Overlapping event starts noticeably later below our header — stay nearly full width
            widthPct = 96;
          }
        } else if (sharesHeaderWithLeft) {
          if (totalCols === 2) {
            leftPct = 46;
            widthPct = 52;
          } else {
            const step = Math.min(28, 54 / (totalCols - 1));
            leftPct = Math.round(entry.col * step * 10) / 10;
            widthPct =
              entry.col === totalCols - 1
                ? Math.round((98 - leftPct) * 10) / 10
                : Math.round(Math.min(98 - leftPct, Math.max(48, 98 - leftPct - (totalCols - 1 - entry.col) * 8)) * 10) / 10;
          }
        } else {
          // Staggered start time (left event's header is already visible above) — small Google-style indent
          const step = Math.min(14, 34 / Math.max(1, totalCols - 1));
          leftPct = Math.min(36, Math.round(entry.col * step * 10) / 10);
          widthPct = Math.round((98 - leftPct) * 10) / 10;
        }

        // Later-starting / shorter events stack cleanly on top of earlier / longer events
        const zIndex = 6 + Math.min(10, idx);
        let headerRightInsetPct = 0;
        if (rightSharesHeader) {
          const nextLeft =
            totalCols === 2
              ? 46
              : Math.round((entry.col + 1) * Math.min(28, 54 / (totalCols - 1)) * 10) / 10;
          const covered = leftPct + widthPct - nextLeft;
          if (covered > 0 && widthPct > 0) {
            headerRightInsetPct = Math.min(52, Math.round((covered / widthPct) * 100));
          }
        }
        result.push({ ev: entry.ev, leftPct, widthPct, zIndex, headerRightInsetPct });
      });
    }

    return result;
  }

  _layoutTimedTasks(timedTaskItems, eventHeaderTops, minutesToPx = (m) => (m / 60) * HOUR_HEIGHT) {
    if (!timedTaskItems.length) return [];

    // Group tasks that start within 22 minutes of each other so simultaneous tasks never cover each other
    const groups = [];
    let current = [];
    let groupEndMin = -Infinity;
    for (const item of timedTaskItems) {
      if (current.length && item.startMin >= groupEndMin) {
        groups.push(current);
        current = [];
        groupEndMin = -Infinity;
      }
      current.push(item);
      groupEndMin = Math.max(groupEndMin, item.startMin + 24);
    }
    if (current.length) groups.push(current);

    const out = [];
    for (const group of groups) {
      const count = group.length;
      group.forEach((item, idx) => {
        const topPx = minutesToPx(item.startMin);
        if (count === 1) {
          // If a regular event starts at nearly the exact same minute, cascade the task pill right
          // so the regular event's title remains readable on the left; otherwise float cleanly full-width
          const collidesEventHeader = eventHeaderTops.some(
            (evTop) => topPx >= evTop - 16 && topPx <= evTop + 20
          );
          if (collidesEventHeader) {
            out.push({
              item,
              topPx,
              leftCss: '46%',
              widthCss: 'calc(54% - 4px)',
              zIndex: 18,
            });
          } else {
            out.push({
              item,
              topPx,
              leftCss: '3px',
              widthCss: 'calc(100% - 7px)',
              zIndex: 18,
            });
          }
        } else {
          const wPct = 100 / count;
          out.push({
            item,
            topPx,
            leftCss: `calc(${(idx * wPct).toFixed(2)}% + 3px)`,
            widthCss: `calc(${wPct.toFixed(2)}% - 6px)`,
            zIndex: 18 + idx,
          });
        }
      });
    }
    return out;
  }

  _renderMonthGrid() {
    const a = this.anchorDate;
    const first = new Date(a.getFullYear(), a.getMonth(), 1);
    const gridStart = startOfWeekMonday(first);
    const todayYmd = toYmd(new Date());
    const events = this._filteredEvents();
    const tasksByDate = this._tasksByDateMap();
    const shadowSets = this._collectShadowTaskSets(events);

    const weekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((w) => `<div>${w}</div>`).join('');

    const cells = Array.from({ length: 42 }, (_, i) => {
      const d = addDays(gridStart, i);
      const ymd = toYmd(d);
      const otherMonth = d.getMonth() !== a.getMonth();
      const isToday = ymd === todayYmd;

      const dayEvs = events.filter((ev) => this._eventDateYmd(ev) === ymd);
      const dayTasks = (tasksByDate.get(ymd) || []).filter((t) => {
        if (shadowSets.timedIds.has(t.id) || shadowSets.allDayIds.has(t.id)) return false;
        const key = this._taskMatchKey(t.title, ymd);
        if (t.title && (shadowSets.timedKeys.has(key) || shadowSets.allDayKeys.has(key))) return false;
        return true;
      });
      const combined = [
        ...dayEvs.map((ev) => ({ kind: 'event', ev })),
        ...dayTasks.map((t) => ({ kind: 'task', t })),
      ];

      const maxShow = 3;
      const shownHtml = combined
        .slice(0, maxShow)
        .map((item) => {
          if (item.kind === 'event') {
            const ev = item.ev;
            if (this._isTaskEvent(ev)) {
              const { taskId } = this._extractLinkedTaskInfo(ev);
              const linked = this.findTaskById?.(taskId, ev) || null;
              const done = linked?.status === 'completed';
              const title = ev.summary || linked?.title || '(Untitled task)';
              const timeSuffix = this._isAllDay(ev) ? '' : `, ${this._formatTaskTimeLabel(new Date(ev.start.dateTime))}`;
              const taskAttrs = linked
                ? `data-cal-task-id="${escapeHtml(linked.id)}" data-cal-task-list-id="${escapeHtml(linked._listId || '')}" data-completed="${done}"`
                : `data-completed="${done}"`;
              return `<div class="cal-pill task-pill ${done ? 'completed' : ''}" data-event-id="${escapeHtml(
                ev.id
              )}" ${taskAttrs} title="${escapeHtml(`${title}${timeSuffix}`)} — click to view details">
                <span class="cal-task-check" data-cal-task-toggle title="Toggle complete">${this._taskCheckIconSvg(done)}</span>
                <span class="cal-task-label"><span class="cal-task-title">${escapeHtml(title)}</span>${
                  timeSuffix ? `<span class="cal-task-time">${escapeHtml(timeSuffix)}</span>` : ''
                }</span>
              </div>`;
            }
            const color = this._eventColor(ev);
            const fg = contrastTextColor(color);
            const lbl = this._eventLabel(ev);
            const prefix = this._isAllDay(ev) ? '' : `${formatTime(ev.start.dateTime)} `;
            const tip = [ev.summary || '(Untitled)', lbl?.name ? `[${lbl.name}]` : '', ev._calendarName ? `(${ev._calendarName})` : '']
              .filter(Boolean)
              .join(' ');
            return `<div class="cal-pill" data-event-id="${escapeHtml(ev.id)}" style="background:${escapeHtml(
              color
            )};color:${fg}" title="${escapeHtml(tip)}">${escapeHtml(prefix + (ev.summary || '(Untitled)'))}</div>`;
          }
          const t = item.t;
          const done = t.status === 'completed';
          const timeSuffix = t.dueTime ? `, ${this._formatTaskTimeLabel(t.dueTime)}` : '';
          return `<div class="cal-pill task-pill ${done ? 'completed' : ''}" data-cal-task-id="${escapeHtml(
            t.id
          )}" data-cal-task-list-id="${escapeHtml(t._listId || '')}" data-completed="${done}" title="${escapeHtml(
            `${t.title}${timeSuffix}`
          )} — click to view details">
            <span class="cal-task-check" data-cal-task-toggle title="Toggle complete">${this._taskCheckIconSvg(done)}</span>
            <span class="cal-task-label"><span class="cal-task-title">${escapeHtml(t.title)}</span>${
              timeSuffix ? `<span class="cal-task-time">${escapeHtml(timeSuffix)}</span>` : ''
            }</span>
          </div>`;
        })
        .join('');

      const extra = combined.length > maxShow ? `<div class="month-more">+${combined.length - maxShow} more</div>` : '';

      return `
        <div class="month-cell ${otherMonth ? 'other-month' : ''} ${isToday ? 'is-today' : ''}" data-month-date="${ymd}">
          <span class="month-day-num">${d.getDate()}</span>
          ${shownHtml}
          ${extra}
        </div>
      `;
    }).join('');

    this.viewport.innerHTML = `
      <div class="month-weekdays">${weekdays}</div>
      <div class="month-grid">${cells}</div>
    `;
  }

  _renderScheduleView() {
    const todayYmd = toYmd(new Date());
    const events = this._filteredEvents()
      .slice()
      .sort((a, b) => {
        const da = new Date(a.start?.dateTime || `${a.start?.date}T00:00:00`);
        const db = new Date(b.start?.dateTime || `${b.start?.date}T00:00:00`);
        return da - db;
      });
    const tasksByDate = this._tasksByDateMap();
    const shadowSets = this._collectShadowTaskSets(events);

    const groups = new Map();
    for (const ev of events) {
      const ymd = this._eventDateYmd(ev);
      if (!ymd) continue;
      if (!groups.has(ymd)) groups.set(ymd, { events: [], tasks: [] });
      groups.get(ymd).events.push(ev);
    }
    for (const [ymd, list] of tasksByDate.entries()) {
      const deduped = list.filter((t) => {
        if (shadowSets.timedIds.has(t.id) || shadowSets.allDayIds.has(t.id)) return false;
        const key = this._taskMatchKey(t.title, ymd);
        if (t.title && (shadowSets.timedKeys.has(key) || shadowSets.allDayKeys.has(key))) return false;
        return true;
      });
      if (!deduped.length) continue;
      if (!groups.has(ymd)) groups.set(ymd, { events: [], tasks: [] });
      groups.get(ymd).tasks.push(...deduped);
    }

    const sortedDays = Array.from(groups.keys()).sort();
    if (!sortedDays.length) {
      this.viewport.innerHTML = '<div class="empty-state">No upcoming events or tasks in this range.</div>';
      return;
    }

    const html = sortedDays
      .map((ymd) => {
        const [y, m, d] = ymd.split('-').map(Number);
        const dt = new Date(y, m - 1, d);
        const label = dt.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
        const { events: dayEvs, tasks: dayTasks } = groups.get(ymd);

        const evRows = dayEvs
          .map((ev) => {
            let timeTxt = 'All day';
            if (!this._isAllDay(ev)) {
              const s = new Date(ev.start.dateTime);
              const rawEnd = ev.end?.dateTime && !ev.endTimeUnspecified ? new Date(ev.end.dateTime) : null;
              timeTxt = rawEnd && rawEnd > s ? `${formatTime(s)} – ${formatTime(rawEnd)}` : formatTime(s);
            }
            const color = this._eventColor(ev);
            const lbl = this._eventLabel(ev);
            return `
              <div class="schedule-row" data-event-id="${escapeHtml(ev.id)}">
                <span class="schedule-dot" style="background:${escapeHtml(color)}"></span>
                <span class="schedule-time">${escapeHtml(timeTxt)}</span>
                <span class="schedule-title">${escapeHtml(ev.summary || '(Untitled)')}</span>
                ${
                  lbl?.name
                    ? `<span class="schedule-label-pill"><i style="background:${escapeHtml(lbl.backgroundColor || color)}"></i>${escapeHtml(lbl.name)}</span>`
                    : ''
                }
                ${ev._calendarName ? `<span class="muted tiny">${escapeHtml(ev._calendarName)}</span>` : ''}
              </div>
            `;
          })
          .join('');

        const taskRows = dayTasks
          .map((t) => {
            const done = t.status === 'completed';
            return `
              <div class="schedule-row" data-cal-task-id="${escapeHtml(t.id)}" data-cal-task-list-id="${escapeHtml(
                t._listId || ''
              )}" data-completed="${done}">
                <span class="schedule-dot" style="background:var(--c-tasks)"></span>
                <span class="schedule-time">${t.dueTime ? escapeHtml(this._formatTaskTimeLabel(t.dueTime)) : 'Task'}</span>
                <span class="schedule-title" style="${done ? 'text-decoration:line-through;opacity:0.55' : ''}"><span class="cal-task-check" data-cal-task-toggle title="Toggle complete">${this._taskCheckIconSvg(done)}</span> ${escapeHtml(t.title)}</span>
                ${t._listTitle ? `<span class="muted tiny">${escapeHtml(t._listTitle)}</span>` : ''}
              </div>
            `;
          })
          .join('');

        return `
          <div class="schedule-day-group">
            <div class="schedule-day-col ${ymd === todayYmd ? 'is-today' : ''}">
              ${escapeHtml(label)}${ymd === todayYmd ? ' · Today' : ''}
            </div>
            <div class="schedule-items">${evRows}${taskRows}</div>
          </div>
        `;
      })
      .join('');

    this.viewport.innerHTML = `<div class="schedule-list">${html}</div>`;
  }

  _openTaskDetail(task) {
    this._activeDetailEvent = null;
    this._activeDetailTask = task;
    const modal = document.getElementById('event-detail-modal');
    const done = task.status === 'completed';

    document.getElementById('detail-title').textContent = task.title || '(Untitled task)';
    document.getElementById('detail-color-dot').style.background = 'var(--c-tasks)';

    const calBadge = document.getElementById('detail-calendar-badge');
    if (calBadge) {
      const listLabel = task._listTitle ? `Tasks · ${task._listTitle}` : 'Google Tasks';
      calBadge.innerHTML = `<span class="cal-filter-dot" style="background:var(--c-tasks)"></span><span>${escapeHtml(
        listLabel
      )}${done ? ' · Completed' : ''}</span>`;
      calBadge.classList.remove('hidden');
    }
    document.getElementById('detail-label-badge')?.classList.add('hidden');

    const timeEl = document.getElementById('detail-time');
    if (task.due) {
      const [y, m, d] = task.due.slice(0, 10).split('-').map(Number);
      const dueDate = new Date(y, m - 1, d);
      const dateTxt = dueDate.toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' });
      timeEl.textContent = task.dueTime ? `${dateTxt} · ${task.dueTime}` : `${dateTxt} · All-day task`;
    } else {
      timeEl.textContent = 'No due date';
    }

    const timeRow = document.getElementById('detail-task-time-row');
    const timeInput = document.getElementById('detail-task-time-input');
    if (timeRow && timeInput) {
      timeInput.value = task.dueTime || '';
      timeRow.classList.remove('hidden');
    }

    document.getElementById('detail-location')?.classList.add('hidden');

    const descEl = document.getElementById('detail-description');
    const notes = (task.notes || '').trim();
    if (descEl) {
      if (notes) {
        descEl.textContent = notes;
        descEl.classList.remove('hidden');
      } else {
        descEl.textContent = '';
        descEl.classList.add('hidden');
      }
    }

    document.getElementById('detail-join-btn')?.classList.add('hidden');

    const completeBtn = document.getElementById('detail-complete-task-btn');
    if (completeBtn) {
      completeBtn.textContent = done ? 'Mark incomplete' : 'Mark completed';
      completeBtn.classList.remove('hidden');
    }

    const gcalBtn = document.getElementById('detail-gcal-link');
    if (gcalBtn) {
      gcalBtn.href = 'https://tasks.google.com';
      gcalBtn.textContent = 'Open in Google Tasks';
      gcalBtn.classList.remove('hidden');
    }

    modal?.classList.remove('hidden');
  }

  _openEventDetail(ev) {
    const { taskId, taskUrl, cleanedDesc } = this._extractLinkedTaskInfo(ev);
    const linkedTask = taskId ? this.findTaskById?.(taskId, ev) || null : null;

    this._activeDetailTask = linkedTask;
    this._activeDetailEvent = ev;
    const modal = document.getElementById('event-detail-modal');
    const color = this._eventColor(ev);
    document.getElementById('detail-title').textContent = ev.summary || linkedTask?.title || '(Untitled event)';
    document.getElementById('detail-color-dot').style.background = color;

    const completeBtn = document.getElementById('detail-complete-task-btn');
    if (completeBtn) {
      if (linkedTask) {
        completeBtn.textContent = linkedTask.status === 'completed' ? 'Mark incomplete' : 'Mark completed';
        completeBtn.classList.remove('hidden');
      } else {
        completeBtn.classList.add('hidden');
      }
    }

    const calBadge = document.getElementById('detail-calendar-badge');
    if (calBadge) {
      if (ev._calendarName) {
        const calColor = ev._calendarColor || color;
        calBadge.innerHTML = `<span class="cal-filter-dot" style="background:${escapeHtml(calColor)}"></span><span>${escapeHtml(
          ev._calendarName
        )}</span>`;
        calBadge.classList.remove('hidden');
      } else {
        calBadge.classList.add('hidden');
      }
    }

    const labelBadge = document.getElementById('detail-label-badge');
    const lbl = this._eventLabel(ev);
    if (labelBadge) {
      if (lbl?.name) {
        labelBadge.innerHTML = `<span class="cal-filter-dot cal-label-dot" style="background:${escapeHtml(
          lbl.backgroundColor || color
        )}"></span><span>${escapeHtml(lbl.name)}</span>`;
        labelBadge.classList.remove('hidden');
      } else {
        labelBadge.classList.add('hidden');
      }
    }

    const timeEl = document.getElementById('detail-time');
    document.getElementById('detail-task-time-row')?.classList.add('hidden');
    if (this._isAllDay(ev)) {
      timeEl.textContent = `All day · ${ev.start.date}`;
    } else {
      const s = new Date(ev.start.dateTime);
      const rawEnd = ev.end?.dateTime && !ev.endTimeUnspecified ? new Date(ev.end.dateTime) : null;
      const rangeTxt = rawEnd && rawEnd > s ? `${formatTime(s)} – ${formatTime(rawEnd)}` : formatTime(s);
      timeEl.textContent = `${s.toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' })} · ${rangeTxt}`;
    }

    const locEl = document.getElementById('detail-location');
    if (ev.location) {
      locEl.textContent = `Location: ${ev.location}`;
      locEl.classList.remove('hidden');
    } else {
      locEl.classList.add('hidden');
    }

    const descEl = document.getElementById('detail-description');
    const desc = (linkedTask?.notes || '').trim() || cleanedDesc;
    if (descEl) {
      if (desc) {
        descEl.textContent = desc;
        descEl.classList.remove('hidden');
      } else {
        descEl.textContent = '';
        descEl.classList.add('hidden');
      }
    }

    const joinBtn = document.getElementById('detail-join-btn');
    const meetingUrl = extractMeetingLink({ ...ev, description: desc });
    if (meetingUrl) {
      joinBtn.href = meetingUrl;
      joinBtn.classList.remove('hidden');
    } else {
      joinBtn.classList.add('hidden');
    }

    const gcalBtn = document.getElementById('detail-gcal-link');
    const linkTarget = taskUrl ? safeUrl(linkedTask?.webViewLink || taskUrl) : safeUrl(ev.htmlLink);
    if (gcalBtn && linkTarget) {
      gcalBtn.href = linkTarget;
      gcalBtn.textContent = taskUrl ? 'Open in Google Tasks' : 'Open in Google Calendar';
      gcalBtn.classList.remove('hidden');
    } else {
      gcalBtn?.classList.add('hidden');
    }

    modal?.classList.remove('hidden');

    // If this calendar event is a Google Tasks shadow event whose task wasn't in the active list yet,
    // resolve the real Google Task across all task lists so its notes & completion controls appear cleanly.
    if (taskId && !linkedTask && this.resolveTaskById) {
      this.resolveTaskById(taskId, ev).then((resolved) => {
        if (!resolved || this._activeDetailEvent !== ev || modal?.classList.contains('hidden')) return;
        this._activeDetailTask = resolved;
        const resolvedNotes = (resolved.notes || '').trim() || cleanedDesc;
        if (descEl && resolvedNotes) {
          descEl.textContent = resolvedNotes;
          descEl.classList.remove('hidden');
        }
        if (completeBtn) {
          completeBtn.textContent = resolved.status === 'completed' ? 'Mark incomplete' : 'Mark completed';
          completeBtn.classList.remove('hidden');
        }
        if (gcalBtn && resolved.webViewLink) {
          const safeLink = safeUrl(resolved.webViewLink);
          if (safeLink) gcalBtn.href = safeLink;
        }
      });
    }
  }
}
