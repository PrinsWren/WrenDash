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
  constructor({ getTasks, findTaskById, resolveTaskById, onToggleTask, onDeleteTask, onRequestCreate }) {
    this.getTasks = getTasks;
    this.findTaskById = findTaskById;
    this.resolveTaskById = resolveTaskById;
    this.onToggleTask = onToggleTask;
    this.onDeleteTask = onDeleteTask;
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

    this.calLabelsListEl?.addEventListener('change', (e) => {
      const cb = e.target.closest('input[data-label-key]');
      if (!cb) return;
      const key = cb.dataset.labelKey;
      if (cb.checked) this.hiddenLabels.delete(key);
      else this.hiddenLabels.add(key);
      saveJSON(CAL_HIDDEN_LABELS_KEY, Array.from(this.hiddenLabels));
      this.render();
    });

    // Delegated clicks inside calendar grid
    this.viewport?.addEventListener('click', (e) => {
      const taskToggle = e.target.closest('[data-cal-task-toggle]');
      if (taskToggle) {
        e.stopPropagation();
        const host = taskToggle.closest('[data-cal-task-id]');
        if (host) {
          this.onToggleTask?.(host.dataset.calTaskId, host.dataset.completed !== 'true');
        }
        return;
      }

      const taskEl = e.target.closest('[data-cal-task-id]');
      if (taskEl) {
        e.stopPropagation();
        const task = (this.getTasks?.() || []).find((t) => t.id === taskEl.dataset.calTaskId);
        if (task) this._openTaskDetail(task);
        return;
      }

      const evEl = e.target.closest('[data-event-id]');
      if (evEl) {
        e.stopPropagation();
        const ev = this.events.find((item) => item.id === evEl.dataset.eventId);
        if (ev) this._openEventDetail(ev);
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

    // Render custom Google Calendar event labels section
    const allLabels = this._allLabels();
    if (this.calLabelsSection && this.calLabelsListEl) {
      if (!allLabels.length) {
        this.calLabelsSection.classList.add('hidden');
        this.calLabelsListEl.innerHTML = '';
      } else {
        this.calLabelsSection.classList.remove('hidden');
        const showCalHint = this.calendars.filter((c) => (c.eventLabels || []).length > 0).length > 1;
        this.calLabelsListEl.innerHTML = allLabels
          .map((lbl) => {
            const checked = !this.hiddenLabels.has(lbl.key);
            const displayName = lbl.name || `Label ${lbl.id}`;
            return `
              <label class="cal-filter-row" title="${escapeHtml(`${displayName} (${lbl.calendarName})`)}">
                <input type="checkbox" data-label-key="${escapeHtml(lbl.key)}" ${checked ? 'checked' : ''} />
                <span class="cal-filter-dot cal-label-dot" style="background:${escapeHtml(lbl.backgroundColor || '#039be5')}"></span>
                <span class="cal-filter-name">${escapeHtml(displayName)}</span>
                ${showCalHint ? `<span class="cal-filter-sub">${escapeHtml(lbl.calendarName)}</span>` : ''}
              </label>
            `;
          })
          .join('');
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

  _filteredEvents({ includeAllDayTasks = false } = {}) {
    return this.events.filter((ev) => {
      if (ev._calendarId && this.hiddenCalendars.has(ev._calendarId)) return false;
      if (ev.eventLabelId && ev._calendarId && this.hiddenLabels.has(this._labelKey(ev._calendarId, ev.eventLabelId))) {
        return false;
      }
      if (!this.showTasks && this._isTaskEvent(ev)) {
        if (!(includeAllDayTasks && this._isAllDay(ev))) return false;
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

  _tasksByDateMap({ includeHidden = false } = {}) {
    const map = new Map();
    if ((!includeHidden && !this.showTasks) || !this.getTasks) return map;
    for (const t of this.getTasks() || []) {
      if (!t.due) continue;
      if (this.filterText && !`${t.title || ''} ${t.notes || ''}`.toLowerCase().includes(this.filterText)) continue;
      const ymd = t.due.slice(0, 10);
      if (!map.has(ymd)) map.set(ymd, []);
      map.get(ymd).push(t);
    }
    return map;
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
    const allDayEvents = this._filteredEvents({ includeAllDayTasks: true });
    const events = this._filteredEvents({ includeAllDayTasks: false });
    // Keep all-day tasks in the All day / Tasks bar even when the calendar-grid Tasks toggle is off
    const allDayTasksByDate = this._tasksByDateMap({ includeHidden: true });
    const timedTasksByDate = this._tasksByDateMap({ includeHidden: false });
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

    // All-day events + All-day tasks (tasks WITHOUT a specific time)
    const alldayCells = days
      .map((d) => {
        const ymd = toYmd(d);
        const allDayEvs = allDayEvents.filter((ev) => this._isAllDay(ev) && this._eventDateYmd(ev) === ymd);
        const allDayTasks = (allDayTasksByDate.get(ymd) || []).filter((t) => !t.dueTime);

        const evPills = allDayEvs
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

        const taskPills = allDayTasks
          .map((t) => {
            const done = t.status === 'completed';
            return `<div class="cal-pill task-pill ${done ? 'completed' : ''}" data-cal-task-id="${escapeHtml(
              t.id
            )}" data-completed="${done}" title="${escapeHtml(t.title)} — click to view details">
              <span class="cal-task-check" data-cal-task-toggle title="Toggle complete">${done ? '✓' : '○'}</span><span>${escapeHtml(t.title)}</span>
            </div>`;
          })
          .join('');

        return `<div class="allday-cell" data-month-date="${ymd}">${evPills}${taskPills}</div>`;
      })
      .join('');

    const hoursHtml = Array.from({ length: 24 }, (_, h) => {
      const label = h === 0 ? '' : `${String(h).padStart(2, '0')}:00`;
      return `<div class="time-label">${label}</div>`;
    }).join('');

    const now = new Date();
    const nowMinutes = now.getHours() * 60 + now.getMinutes();

    const dayColsHtml = days
      .map((d) => {
        const ymd = toYmd(d);
        const slots = Array.from(
          { length: 24 },
          (_, h) =>
            `<div class="hour-slot" data-slot-date="${ymd}" data-slot-hour="${h}" title="Click to add event or task at ${String(
              h
            ).padStart(2, '0')}:00"></div>`
        ).join('');

        const timed = events
          .filter((ev) => !this._isAllDay(ev) && this._eventDateYmd(ev) === ymd)
          .sort((a, b) => new Date(a.start.dateTime) - new Date(b.start.dateTime));

        const positioned = this._layoutOverlaps(timed);
        const blocks = positioned
          .map(({ ev, col, totalCols }) => {
            const s = new Date(ev.start.dateTime);
            const e = new Date(ev.end?.dateTime || s.getTime() + 3600000);
            const startMin = s.getHours() * 60 + s.getMinutes();
            const durMin = Math.max(25, (e - s) / 60000);
            const topPx = (startMin / 60) * HOUR_HEIGHT;
            const heightPx = Math.max(22, (durMin / 60) * HOUR_HEIGHT - 2);
            const widthPct = 100 / totalCols;
            const leftPct = col * widthPct;
            const color = this._eventColor(ev);
            const fg = contrastTextColor(color);
            const lbl = this._eventLabel(ev);
            const tipParts = [ev.summary || '(Untitled)'];
            if (lbl?.name) tipParts.push(`[${lbl.name}]`);
            if (ev._calendarName) tipParts.push(`(${ev._calendarName})`);

            return `
              <div
                class="cal-event-block"
                data-event-id="${escapeHtml(ev.id)}"
                style="top:${topPx}px;height:${heightPx}px;left:calc(${leftPct}% + 2px);width:calc(${widthPct}% - 4px);background:${escapeHtml(color)};color:${fg}"
                title="${escapeHtml(tipParts.join(' '))}"
              >
                <div class="cal-event-block-title">${escapeHtml(ev.summary || '(Untitled)')}</div>
                ${
                  heightPx >= 34
                    ? `<div class="cal-event-block-time">${escapeHtml(formatTime(s))} – ${escapeHtml(formatTime(e))}${
                        lbl?.name ? ` · ${escapeHtml(lbl.name)}` : ''
                      }</div>`
                    : ''
                }
              </div>
            `;
          })
          .join('');

        // Timed tasks placed directly at their scheduled time on the hourly grid (controlled by Tasks toggle)
        const timedTasks = (timedTasksByDate.get(ymd) || []).filter((t) => Boolean(t.dueTime));
        const taskBlocks = timedTasks
          .map((t) => {
            const [hh, mm] = t.dueTime.split(':').map(Number);
            const startMin = (hh || 0) * 60 + (mm || 0);
            const topPx = (startMin / 60) * HOUR_HEIGHT;
            const done = t.status === 'completed';
            return `
              <div
                class="cal-task-block ${done ? 'completed' : ''}"
                data-cal-task-id="${escapeHtml(t.id)}"
                data-completed="${done}"
                style="top:${topPx}px;height:24px"
                title="${escapeHtml(t.title)} (${escapeHtml(t.dueTime)}) — click to view details"
              >
                <span class="cal-task-check" data-cal-task-toggle title="Toggle complete">${done ? '✓' : '○'}</span>
                <span>${escapeHtml(t.dueTime)} ${escapeHtml(t.title)}</span>
              </div>
            `;
          })
          .join('');

        const nowLine =
          ymd === todayYmd ? `<div class="now-line" style="top:${(nowMinutes / 60) * HOUR_HEIGHT}px"></div>` : '';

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
        <div class="timegrid-body" style="grid-template-columns:${colTemplate}">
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
        scrollEl.scrollTop = 7.5 * HOUR_HEIGHT;
        this.didInitialScroll = true;
      }
    }
  }

  _layoutOverlaps(sortedEvents) {
    const placed = [];
    const active = [];
    for (const ev of sortedEvents) {
      const startMs = new Date(ev.start.dateTime).getTime();
      const endMs = new Date(ev.end?.dateTime || startMs + 3600000).getTime();
      for (let i = active.length - 1; i >= 0; i--) {
        if (active[i].endMs <= startMs) active.splice(i, 1);
      }
      const usedCols = new Set(active.map((a) => a.col));
      let col = 0;
      while (usedCols.has(col)) col++;
      const entry = { ev, startMs, endMs, col, totalCols: 1 };
      active.push(entry);
      placed.push(entry);
      const maxCol = Math.max(...active.map((a) => a.col)) + 1;
      for (const a of active) a.totalCols = Math.max(a.totalCols, maxCol);
    }
    return placed;
  }

  _renderMonthGrid() {
    const a = this.anchorDate;
    const first = new Date(a.getFullYear(), a.getMonth(), 1);
    const gridStart = startOfWeekMonday(first);
    const todayYmd = toYmd(new Date());
    const events = this._filteredEvents();
    const tasksByDate = this._tasksByDateMap();

    const weekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((w) => `<div>${w}</div>`).join('');

    const cells = Array.from({ length: 42 }, (_, i) => {
      const d = addDays(gridStart, i);
      const ymd = toYmd(d);
      const otherMonth = d.getMonth() !== a.getMonth();
      const isToday = ymd === todayYmd;

      const dayEvs = events.filter((ev) => this._eventDateYmd(ev) === ymd);
      const dayTasks = tasksByDate.get(ymd) || [];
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
          const prefix = t.dueTime ? `${t.dueTime} ` : '';
          return `<div class="cal-pill task-pill ${done ? 'completed' : ''}" data-cal-task-id="${escapeHtml(
            t.id
          )}" data-completed="${done}" title="${escapeHtml(t.title)} — click to view details">
            <span class="cal-task-check" data-cal-task-toggle title="Toggle complete">${done ? '✓' : '○'}</span><span>${escapeHtml(prefix + t.title)}</span>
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

    const groups = new Map();
    for (const ev of events) {
      const ymd = this._eventDateYmd(ev);
      if (!ymd) continue;
      if (!groups.has(ymd)) groups.set(ymd, { events: [], tasks: [] });
      groups.get(ymd).events.push(ev);
    }
    for (const [ymd, list] of tasksByDate.entries()) {
      if (!groups.has(ymd)) groups.set(ymd, { events: [], tasks: [] });
      groups.get(ymd).tasks.push(...list);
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
            const timeTxt = this._isAllDay(ev)
              ? 'All day'
              : `${formatTime(ev.start.dateTime)} – ${formatTime(ev.end?.dateTime || ev.start.dateTime)}`;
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
              <div class="schedule-row" data-cal-task-id="${escapeHtml(t.id)}" data-completed="${done}">
                <span class="schedule-dot" style="background:var(--c-tasks)"></span>
                <span class="schedule-time">${t.dueTime ? escapeHtml(t.dueTime) : 'Task'}</span>
                <span class="schedule-title" style="${done ? 'text-decoration:line-through;opacity:0.55' : ''}"><span class="cal-task-check" data-cal-task-toggle title="Toggle complete">${done ? '✓' : '○'}</span> ${escapeHtml(t.title)}</span>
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
      calBadge.innerHTML = `<span class="cal-filter-dot" style="background:var(--c-tasks)"></span><span>Google Tasks${
        done ? ' · Completed' : ''
      }</span>`;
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
    if (this._isAllDay(ev)) {
      timeEl.textContent = `All day · ${ev.start.date}`;
    } else {
      const s = new Date(ev.start.dateTime);
      const e = new Date(ev.end?.dateTime || s.getTime() + 3600000);
      timeEl.textContent = `${s.toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' })} · ${formatTime(s)} – ${formatTime(e)}`;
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
