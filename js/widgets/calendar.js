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
const HOUR_HEIGHT = 52;

const GOOGLE_COLOR_MAP = {
  '1': '#7986cb',
  '2': '#10b981',
  '3': '#a855f7',
  '4': '#f472b6',
  '5': '#f59e0b',
  '6': '#f97316',
  '7': '#38bdf8',
  '8': '#64748b',
  '9': '#6366f1',
  '10': '#059669',
  '11': '#f43f5e',
};

function toYmd(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function startOfWeekMonday(date) {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const day = d.getDay(); // 0=Sun..6=Sat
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
  constructor({ getTasks, onToggleTask, onRequestCreate }) {
    this.getTasks = getTasks;
    this.onToggleTask = onToggleTask;
    this.onRequestCreate = onRequestCreate;

    this.view = loadJSON(CAL_VIEW_KEY, 'week'); // 'day' | 'week' | 'month' | 'schedule'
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

    this._bindControls();
    this._bindDetailModal();
    this._syncViewButtons();
  }

  _bindControls() {
    document.getElementById('cal-today-btn')?.addEventListener('click', () => {
      this.anchorDate = new Date();
      this._onRangeChanged();
    });

    document.getElementById('cal-prev-btn')?.addEventListener('click', () => {
      this._shiftPeriod(-1);
    });

    document.getElementById('cal-next-btn')?.addEventListener('click', () => {
      this._shiftPeriod(1);
    });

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

    // Delegated clicks inside calendar grid
    this.viewport?.addEventListener('click', (e) => {
      // 1. Click a task pill on calendar -> toggle completion
      const taskPill = e.target.closest('[data-cal-task-id]');
      if (taskPill) {
        e.stopPropagation();
        const id = taskPill.dataset.calTaskId;
        const done = taskPill.dataset.completed === 'true';
        this.onToggleTask?.(id, !done);
        return;
      }

      // 2. Click an event block or pill -> open detail modal
      const evEl = e.target.closest('[data-event-id]');
      if (evEl) {
        e.stopPropagation();
        const ev = this.events.find((item) => item.id === evEl.dataset.eventId);
        if (ev) this._openEventDetail(ev);
        return;
      }

      // 3. Click a day header in week view -> switch to day view for that date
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

      // 4. Click an empty hour slot -> create event at that date + hour
      const slot = e.target.closest('[data-slot-date]');
      if (slot) {
        const date = slot.dataset.slotDate;
        const hour = Number(slot.dataset.slotHour || 9);
        const startTime = `${String(hour).padStart(2, '0')}:00`;
        const endTime = `${String(Math.min(23, hour + 1)).padStart(2, '0')}:00`;
        this.onRequestCreate?.({ type: 'event', date, startTime, endTime });
        return;
      }

      // 5. Click an empty month day cell -> create event on that date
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

    document.getElementById('detail-delete-btn')?.addEventListener('click', async () => {
      if (!this._activeDetailEvent) return;
      await this.deleteEvent(this._activeDetailEvent.id);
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
    if (this.view === 'day') {
      this.anchorDate = addDays(a, dir);
    } else if (this.view === 'week') {
      this.anchorDate = addDays(a, dir * 7);
    } else if (this.view === 'month') {
      this.anchorDate = new Date(a.getFullYear(), a.getMonth() + dir, 1);
    } else {
      this.anchorDate = addDays(a, dir * 14);
    }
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

  _visibleBounds() {
    const a = this.anchorDate;
    if (this.view === 'day') {
      const start = new Date(a.getFullYear(), a.getMonth(), a.getDate(), 0, 0, 0);
      const end = addDays(start, 1);
      return { start, end };
    }
    if (this.view === 'week') {
      const start = startOfWeekMonday(a);
      const end = addDays(start, 7);
      return { start, end };
    }
    if (this.view === 'month') {
      const firstOfMonth = new Date(a.getFullYear(), a.getMonth(), 1);
      const start = startOfWeekMonday(firstOfMonth);
      const end = addDays(start, 42);
      return { start, end };
    }
    // schedule: 30 days from anchor
    const start = new Date(a.getFullYear(), a.getMonth(), a.getDate(), 0, 0, 0);
    const end = addDays(start, 30);
    return { start, end };
  }

  async refresh({ demoMode, demoData }) {
    this.demoMode = demoMode;
    this.demoData = demoData;

    if (googleAuth.isSignedIn()) {
      await this._fetchLiveRange();
      return;
    }

    if (demoMode && demoData) {
      this.events = demoData.calendar;
      this.render();
      return;
    }

    this.events = [];
    this.render();
  }

  async _fetchLiveRange() {
    const { start, end } = this._visibleBounds();
    try {
      const params = new URLSearchParams({
        timeMin: start.toISOString(),
        timeMax: end.toISOString(),
        singleEvents: 'true',
        orderBy: 'startTime',
        maxResults: '250',
      });
      const res = await googleAuth.fetchJson(
        `https://www.googleapis.com/calendar/v3/calendars/primary/events?${params}`
      );
      this.events = (res.items || []).filter((ev) => ev.status !== 'cancelled');
    } catch (err) {
      showToast(`Calendar sync error: ${err.message}`);
    }
    this.render();
  }

  async createEvent({ title, date, allDay, startTime, endTime, location, description, colorHex, colorId }) {
    const resource = {
      summary: title,
      location: location || undefined,
      description: description || undefined,
      colorId: colorId || undefined,
    };

    if (allDay) {
      const nextDay = toYmd(addDays(new Date(`${date}T00:00:00`), 1));
      resource.start = { date };
      resource.end = { date: nextDay };
    } else {
      const startDt = new Date(`${date}T${startTime || '09:00'}:00`);
      let endDt = new Date(`${date}T${endTime || '10:00'}:00`);
      if (endDt <= startDt) {
        endDt = new Date(startDt.getTime() + 60 * 60000);
      }
      resource.start = { dateTime: startDt.toISOString() };
      resource.end = { dateTime: endDt.toISOString() };
    }

    if (googleAuth.isSignedIn()) {
      try {
        const created = await googleAuth.fetchJson(
          'https://www.googleapis.com/calendar/v3/calendars/primary/events',
          {
            method: 'POST',
            body: JSON.stringify(resource),
          }
        );
        this.events.push(created);
        this.render();
        showToast('Event added to Google Calendar');
      } catch (err) {
        showToast(`Could not create event: ${err.message}`);
      }
      return;
    }

    if (this.demoMode) {
      const localEv = {
        ...resource,
        id: `demo-ev-${Date.now()}`,
        colorHex: colorHex || '#38bdf8',
      };
      this.events.push(localEv);
      this.render();
      showToast('Event added (Demo Mode)');
    } else {
      showToast('Sign in with Google or enable Demo Mode to add events.');
    }
  }

  async deleteEvent(eventId) {
    const idx = this.events.findIndex((e) => e.id === eventId);
    if (idx === -1) return;

    if (googleAuth.isSignedIn()) {
      try {
        await googleAuth.fetchJson(
          `https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(eventId)}`,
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

  _eventColor(ev) {
    return ev.colorHex || GOOGLE_COLOR_MAP[ev.colorId] || '#3b82f6';
  }

  _isAllDay(ev) {
    return Boolean(ev.start?.date && !ev.start?.dateTime);
  }

  _eventDateYmd(ev) {
    if (ev.start?.date) return ev.start.date;
    if (ev.start?.dateTime) return toYmd(new Date(ev.start.dateTime));
    return '';
  }

  _filteredEvents() {
    if (!this.filterText) return this.events;
    return this.events.filter((ev) => {
      const hay = `${ev.summary || ''} ${ev.location || ''} ${ev.description || ''}`.toLowerCase();
      return hay.includes(this.filterText);
    });
  }

  _tasksByDateMap() {
    const map = new Map();
    if (!this.showTasks || !this.getTasks) return map;
    const tasks = this.getTasks() || [];
    for (const t of tasks) {
      if (!t.due) continue;
      if (this.filterText && !`${t.title || ''} ${t.notes || ''}`.toLowerCase().includes(this.filterText)) {
        continue;
      }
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
      const days = Array.from({ length: 7 }, (_, i) => addDays(mon, i));
      this._renderTimeGrid(days);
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
    const colTemplate = `56px repeat(${days.length}, minmax(0, 1fr))`;

    // 1. Header row (Mon 14, Tue 15, ...)
    const headerCells = days
      .map((d) => {
        const ymd = toYmd(d);
        const isToday = ymd === todayYmd;
        const dow = d.toLocaleDateString([], { weekday: 'short' });
        return `
          <div class="timegrid-day-head ${isToday ? 'is-today' : ''}" data-jump-day="${ymd}" title="Open Day view">
            <div class="day-dow">${escapeHtml(dow)}</div>
            <div class="day-num">${d.getDate()}</div>
          </div>
        `;
      })
      .join('');

    // 2. All-day events + due tasks row
    const alldayCells = days
      .map((d) => {
        const ymd = toYmd(d);
        const allDayEvs = events.filter((ev) => this._isAllDay(ev) && this._eventDateYmd(ev) === ymd);
        const dayTasks = tasksByDate.get(ymd) || [];
        const evPills = allDayEvs
          .map(
            (ev) =>
              `<div class="cal-pill" data-event-id="${escapeHtml(ev.id)}" style="background:${escapeHtml(
                this._eventColor(ev)
              )}">${escapeHtml(ev.summary || '(Untitled)')}</div>`
          )
          .join('');
        const taskPills = dayTasks
          .map((t) => {
            const done = t.status === 'completed';
            return `<div class="cal-pill task-pill ${done ? 'completed' : ''}" data-cal-task-id="${escapeHtml(
              t.id
            )}" data-completed="${done}" title="Click to toggle task">
              <span>${done ? '✓' : '○'}</span>
              <span>${escapeHtml(t.title)}</span>
            </div>`;
          })
          .join('');
        return `<div class="allday-cell" data-month-date="${ymd}">${evPills}${taskPills}</div>`;
      })
      .join('');

    // 3. Time gutter labels (00:00 - 23:00)
    const hoursHtml = Array.from({ length: 24 }, (_, h) => {
      const label = h === 0 ? '' : `${String(h).padStart(2, '0')}:00`;
      return `<div class="time-label">${label}</div>`;
    }).join('');

    // 4. Day columns with clickable hourly slots + positioned timed events + live red now line
    const now = new Date();
    const nowMinutes = now.getHours() * 60 + now.getMinutes();

    const dayColsHtml = days
      .map((d) => {
        const ymd = toYmd(d);
        const slots = Array.from(
          { length: 24 },
          (_, h) => `<div class="hour-slot" data-slot-date="${ymd}" data-slot-hour="${h}" title="Click to add event at ${String(h).padStart(2, '0')}:00"></div>`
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

            return `
              <div
                class="cal-event-block"
                data-event-id="${escapeHtml(ev.id)}"
                style="top:${topPx}px;height:${heightPx}px;left:calc(${leftPct}% + 2px);width:calc(${widthPct}% - 4px);background:${escapeHtml(color)}"
              >
                <div class="cal-event-block-title">${escapeHtml(ev.summary || '(Untitled)')}</div>
                ${heightPx >= 34 ? `<div class="cal-event-block-time">${escapeHtml(formatTime(s))} – ${escapeHtml(formatTime(e))}</div>` : ''}
              </div>
            `;
          })
          .join('');

        const nowLine =
          ymd === todayYmd
            ? `<div class="now-line" style="top:${(nowMinutes / 60) * HOUR_HEIGHT}px"></div>`
            : '';

        return `<div class="day-col">${slots}${blocks}${nowLine}</div>`;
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

    // Preserve scroll position on updates, or start around 08:00 on fresh view load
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
      for (const a of active) {
        a.totalCols = Math.max(a.totalCols, maxCol);
      }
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

    const weekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
      .map((w) => `<div>${w}</div>`)
      .join('');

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
            const prefix = this._isAllDay(ev) ? '' : `${formatTime(ev.start.dateTime)} `;
            return `<div class="cal-pill" data-event-id="${escapeHtml(ev.id)}" style="background:${escapeHtml(
              this._eventColor(ev)
            )}">${escapeHtml(prefix + (ev.summary || '(Untitled)'))}</div>`;
          }
          const t = item.t;
          const done = t.status === 'completed';
          return `<div class="cal-pill task-pill ${done ? 'completed' : ''}" data-cal-task-id="${escapeHtml(
            t.id
          )}" data-completed="${done}">
            <span>${done ? '✓' : '○'}</span><span>${escapeHtml(t.title)}</span>
          </div>`;
        })
        .join('');

      const extra =
        combined.length > maxShow ? `<div class="month-more">+${combined.length - maxShow} more</div>` : '';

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
            return `
              <div class="schedule-row" data-event-id="${escapeHtml(ev.id)}">
                <span class="schedule-dot" style="background:${escapeHtml(this._eventColor(ev))}"></span>
                <span class="schedule-time">${escapeHtml(timeTxt)}</span>
                <span class="schedule-title">${escapeHtml(ev.summary || '(Untitled)')}</span>
                ${ev.location ? `<span class="muted tiny">${escapeHtml(ev.location)}</span>` : ''}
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
                <span class="schedule-time">Task</span>
                <span class="schedule-title" style="${done ? 'text-decoration:line-through;opacity:0.55' : ''}">${done ? '✓ ' : '○ '}${escapeHtml(t.title)}</span>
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

  _openEventDetail(ev) {
    this._activeDetailEvent = ev;
    const modal = document.getElementById('event-detail-modal');
    document.getElementById('detail-title').textContent = ev.summary || '(Untitled event)';
    document.getElementById('detail-color-dot').style.background = this._eventColor(ev);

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
    if (ev.description) {
      descEl.textContent = ev.description;
      descEl.classList.remove('hidden');
    } else {
      descEl.classList.add('hidden');
    }

    const joinBtn = document.getElementById('detail-join-btn');
    const meetingUrl = extractMeetingLink(ev);
    if (meetingUrl) {
      joinBtn.href = meetingUrl;
      joinBtn.classList.remove('hidden');
    } else {
      joinBtn.classList.add('hidden');
    }

    const gcalBtn = document.getElementById('detail-gcal-link');
    const gcalUrl = safeUrl(ev.htmlLink);
    if (gcalUrl) {
      gcalBtn.href = gcalUrl;
      gcalBtn.classList.remove('hidden');
    } else {
      gcalBtn.classList.add('hidden');
    }

    modal?.classList.remove('hidden');
  }
}
