import { googleAuth } from '../auth.js';
import { escapeHtml, loadJSON, saveJSON, showToast } from '../utils.js';

const TASK_TIMES_KEY = 'daily_hub_task_times_v1';

export class TasksWidget {
  constructor({ onTasksChanged }) {
    this.onTasksChanged = onTasksChanged;
    this.lists = [];
    this.activeListId = null;
    this.tasks = [];
    this.taskTimes = loadJSON(TASK_TIMES_KEY, {}); // { [taskId]: "14:30" }
    this.resolvedTasksCache = new Map(); // taskId -> task | null
    this.allTasksByList = new Map(); // listId -> tasks[]
    this.expandedTaskIds = new Set();
    this.showCompleted = false;
    this.filterText = '';
    this.demoMode = false;
    this.demoData = null;

    this.container = document.getElementById('tasks-content');
    this.selectEl = document.getElementById('task-list-select');
    this.badge = document.getElementById('badge-tasks');
    this.metaEl = document.getElementById('tasks-meta');
    this.addTriggerBtn = document.getElementById('tasks-add-trigger');
    this.form = document.getElementById('add-task-form');
    this.cancelAddBtn = document.getElementById('cancel-add-task');
    this.input = document.getElementById('add-task-input');
    this.dueInput = document.getElementById('add-task-due');
    this.timeInput = document.getElementById('add-task-time');
    this.completedCheckbox = document.getElementById('show-completed-tasks');

    this._bindControls();
  }

  _bindControls() {
    this.addTriggerBtn?.addEventListener('click', () => {
      this._showAddForm(true);
    });

    this.cancelAddBtn?.addEventListener('click', () => {
      this._showAddForm(false);
    });

    this.input?.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') this._showAddForm(false);
    });

    this.selectEl?.addEventListener('change', async () => {
      this.activeListId = this.selectEl.value;
      if (this.allTasksByList.has(this.activeListId)) {
        this.tasks = this.allTasksByList.get(this.activeListId) || [];
        this.render();
      } else {
        await this._loadActiveListTasks();
      }
    });

    this.completedCheckbox?.addEventListener('change', () => {
      this.showCompleted = this.completedCheckbox.checked;
      this.render();
    });

    this.form?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const title = this.input.value.trim();
      if (!title) return;
      const due = this.dueInput?.value || '';
      const dueTime = this.timeInput?.value || '';
      this._showAddForm(false);
      await this.createTask({ title, due, dueTime });
    });

    this.container?.addEventListener('change', async (e) => {
      const checkbox = e.target.closest('input.task-check');
      if (!checkbox) return;
      await this.toggleTask(checkbox.dataset.taskId, checkbox.checked);
    });

    // Click to expand/collapse long task descriptions
    this.container?.addEventListener('click', (e) => {
      if (e.target.closest('input.task-check')) return;
      const expandable = e.target.closest('[data-expand-task]');
      if (!expandable) return;
      const id = expandable.dataset.expandTask;
      if (this.expandedTaskIds.has(id)) this.expandedTaskIds.delete(id);
      else this.expandedTaskIds.add(id);
      this.render();
    });
  }

  _showAddForm(show) {
    this.form?.classList.toggle('hidden', !show);
    this.addTriggerBtn?.classList.toggle('hidden', show);
    if (show) {
      this.input?.focus();
    } else {
      if (this.input) this.input.value = '';
      if (this.dueInput) this.dueInput.value = '';
      if (this.timeInput) this.timeInput.value = '';
    }
  }

  _extractTimeFromDue(due) {
    if (!due || typeof due !== 'string') return '';
    // Google Tasks API normally sets T00:00:00.000Z for date-only tasks; preserve any non-midnight time
    const m = due.match(/T(\d{2}):(\d{2})(?::\d{2})?/);
    if (!m) return '';
    if (m[1] === '00' && m[2] === '00') return '';
    const d = new Date(due);
    if (Number.isNaN(d.getTime())) return `${m[1]}:${m[2]}`;
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  _extractTimeFromNotes(notes) {
    if (!notes || typeof notes !== 'string') return '';
    // Supports "@11:30", "⏰ 11:30", "@2:30pm", "⏰ 8:30am" inside Google Tasks notes
    const m = notes.match(/(?:^|[\s(])(?:⏰\s*|@)(\d{1,2}):(\d{2})(?:\s*(am|pm))?\b/i);
    if (!m) return '';
    let hh = parseInt(m[1], 10);
    const mm = parseInt(m[2], 10);
    if (Number.isNaN(hh) || Number.isNaN(mm) || mm > 59) return '';
    const mer = (m[3] || '').toLowerCase();
    if (mer === 'pm' && hh < 12) hh += 12;
    else if (mer === 'am' && hh === 12) hh = 0;
    if (hh > 23) return '';
    return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
  }

  _hydrateTimes(list, listMeta = null) {
    return list.map((t) => ({
      ...t,
      dueTime: t.dueTime || this.taskTimes[t.id] || this._extractTimeFromDue(t.due) || this._extractTimeFromNotes(t.notes) || '',
      _listId: listMeta?.id ?? t._listId ?? this.activeListId,
      _listTitle: listMeta?.title ?? t._listTitle ?? '',
    }));
  }

  getTasks() {
    return this.tasks;
  }

  getAllTasks() {
    if (!this.allTasksByList.size) return this.tasks;
    const all = [];
    for (const items of this.allTasksByList.values()) {
      if (Array.isArray(items) && items.length) all.push(...items);
    }
    return all;
  }

  _matchTaskInList(list, taskId, ev) {
    if (!Array.isArray(list) || !list.length) return null;
    if (taskId) {
      const byId = list.find(
        (t) => t.id === taskId || (t.webViewLink && t.webViewLink.includes(`/task/${taskId}`))
      );
      if (byId) return byId;
    }
    if (ev?.summary) {
      const evTitle = ev.summary.trim().toLowerCase();
      const evYmd = ev.start?.date || (ev.start?.dateTime ? ev.start.dateTime.slice(0, 10) : '');
      const byTitleDate = list.find((t) => {
        if ((t.title || '').trim().toLowerCase() !== evTitle) return false;
        if (!evYmd || !t.due) return true;
        return t.due.slice(0, 10) === evYmd;
      });
      if (byTitleDate) return byTitleDate;
    }
    return null;
  }

  findTaskById(taskId, ev = null) {
    const activeMatch = this._matchTaskInList(this.tasks, taskId, ev);
    if (activeMatch) {
      return { ...activeMatch, _listId: activeMatch._listId || this.activeListId };
    }
    for (const [listId, items] of this.allTasksByList.entries()) {
      if (listId === this.activeListId) continue;
      const m = this._matchTaskInList(items, taskId, ev);
      if (m) return { ...m, _listId: m._listId || listId };
    }
    if (taskId && this.resolvedTasksCache.has(taskId)) {
      return this.resolvedTasksCache.get(taskId);
    }
    return null;
  }

  async resolveTaskById(taskId, ev = null) {
    const existing = this.findTaskById(taskId, ev);
    if (existing) return existing;
    if (taskId && this.resolvedTasksCache.has(taskId)) return null;
    if (!googleAuth.isSignedIn() || !this.lists.length) return null;

    // Try direct task GET across lists (when taskId matches API task.id)
    if (taskId) {
      for (const list of this.lists) {
        try {
          const t = await googleAuth.fetchJson(
            `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(list.id)}/tasks/${encodeURIComponent(taskId)}`
          );
          if (t && !t.deleted) {
            const hydrated = {
              ...t,
              dueTime: this.taskTimes[t.id] || '',
              _listId: list.id,
              _listTitle: list.title || '',
            };
            this.resolvedTasksCache.set(taskId, hydrated);
            return hydrated;
          }
        } catch {
          // Not in this list (404) or legacy ID format — continue
        }
      }
    }

    if (taskId) this.resolvedTasksCache.set(taskId, null);
    return null;
  }

  setFilter(text) {
    this.filterText = text.trim().toLowerCase();
    this.render();
  }

  async refresh({ demoMode, demoData }) {
    this.demoMode = demoMode;
    this.demoData = demoData;
    this.resolvedTasksCache.clear();
    this.allTasksByList.clear();

    if (googleAuth.isSignedIn()) {
      this.container.innerHTML = '<div class="empty-state">Loading tasks…</div>';
      try {
        const res = await googleAuth.fetchJson('https://tasks.googleapis.com/tasks/v1/users/@me/lists');
        this.lists = res.items || [];
        if (!this.activeListId || !this.lists.some((l) => l.id === this.activeListId)) {
          this.activeListId = this.lists[0]?.id || null;
        }
        this._renderListSelector();
        await this._loadAllListsTasks();
      } catch (err) {
        this.container.innerHTML = `<div class="empty-state">Tasks error: ${escapeHtml(err.message)}</div>`;
      }
      return;
    }

    if (demoMode && demoData) {
      this.lists = demoData.taskLists;
      if (!this.activeListId || !this.lists.some((l) => l.id === this.activeListId)) {
        this.activeListId = this.lists[0]?.id || null;
      }
      this._renderListSelector();
      await this._loadAllListsTasks();
      return;
    }

    this.lists = [];
    this.tasks = [];
    this.allTasksByList.clear();
    this._renderListSelector();
    this.badge.textContent = '0';
    this.container.innerHTML = '<div class="empty-state">Sign in with Google to view and add tasks.</div>';
    this.onTasksChanged?.();
  }

  _renderListSelector() {
    if (!this.selectEl) return;
    if (!this.lists.length) {
      this.selectEl.innerHTML = '<option value="">No lists</option>';
      return;
    }
    this.selectEl.innerHTML = this.lists
      .map(
        (l) =>
          `<option value="${escapeHtml(l.id)}" ${l.id === this.activeListId ? 'selected' : ''}>${escapeHtml(
            l.title
          )}</option>`
      )
      .join('');
  }

  async _loadAllListsTasks() {
    this.allTasksByList.clear();
    if (!this.lists.length) {
      this.tasks = [];
      this.render();
      this.onTasksChanged?.();
      return;
    }

    if (googleAuth.isSignedIn()) {
      const params = new URLSearchParams({
        showCompleted: 'true',
        showHidden: 'true',
        maxResults: '100',
      });
      await Promise.all(
        this.lists.map(async (list) => {
          try {
            const res = await googleAuth.fetchJson(
              `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(list.id)}/tasks?${params}`
            );
            const hydrated = this._hydrateTimes((res.items || []).filter((t) => !t.deleted), list);
            this.allTasksByList.set(list.id, hydrated);
          } catch {
            this.allTasksByList.set(list.id, []);
          }
        })
      );
    } else if (this.demoMode && this.demoData) {
      for (const list of this.lists) {
        const hydrated = this._hydrateTimes(this.demoData.tasksByList[list.id] || [], list);
        this.allTasksByList.set(list.id, hydrated);
      }
    }

    this.tasks = this.allTasksByList.get(this.activeListId) || [];
    this.render();
    this.onTasksChanged?.();
  }

  async _loadActiveListTasks() {
    if (!this.activeListId) {
      this.tasks = [];
      this.render();
      this.onTasksChanged?.();
      return;
    }

    const activeMeta = this.lists.find((l) => l.id === this.activeListId) || { id: this.activeListId, title: '' };
    if (googleAuth.isSignedIn()) {
      const params = new URLSearchParams({
        showCompleted: 'true',
        showHidden: 'true',
        maxResults: '100',
      });
      const res = await googleAuth.fetchJson(
        `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(this.activeListId)}/tasks?${params}`
      );
      const hydrated = this._hydrateTimes((res.items || []).filter((t) => !t.deleted), activeMeta);
      this.allTasksByList.set(this.activeListId, hydrated);
      this.tasks = hydrated;
    } else if (this.demoMode && this.demoData) {
      const hydrated = this._hydrateTimes(this.demoData.tasksByList[this.activeListId] || [], activeMeta);
      this.allTasksByList.set(this.activeListId, hydrated);
      this.tasks = hydrated;
    }
    this.render();
    this.onTasksChanged?.();
  }

  async createTask({ title, due = '', dueTime = '', notes = '' }) {
    // If a time was chosen without a date, default to today
    let datePart = due;
    if (dueTime && !datePart) {
      const d = new Date();
      datePart = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    }
    const dueIso = datePart ? `${datePart.slice(0, 10)}T00:00:00.000Z` : undefined;

    if (googleAuth.isSignedIn() && this.activeListId) {
      try {
        const body = { title };
        if (dueIso) body.due = dueIso;
        if (notes) body.notes = notes;
        const created = await googleAuth.fetchJson(
          `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(this.activeListId)}/tasks`,
          {
            method: 'POST',
            body: JSON.stringify(body),
          }
        );
        if (dueTime && created.id) {
          this.taskTimes[created.id] = dueTime;
          saveJSON(TASK_TIMES_KEY, this.taskTimes);
        }
        const activeMeta = this.lists.find((l) => l.id === this.activeListId);
        const createdTask = {
          ...created,
          dueTime,
          _listId: this.activeListId,
          _listTitle: activeMeta?.title || '',
        };
        this.tasks.unshift(createdTask);
        if (!this.allTasksByList.has(this.activeListId)) {
          this.allTasksByList.set(this.activeListId, this.tasks);
        }
        this.render();
        this.onTasksChanged?.();
        showToast(dueTime ? `Task scheduled for ${dueTime}` : 'Task added to Google Tasks');
      } catch (err) {
        showToast(`Could not add task: ${err.message}`);
      }
      return;
    }

    if (this.demoMode && this.activeListId) {
      const id = `demo-task-${Date.now()}`;
      if (dueTime) {
        this.taskTimes[id] = dueTime;
        saveJSON(TASK_TIMES_KEY, this.taskTimes);
      }
      const activeMeta = this.lists.find((l) => l.id === this.activeListId);
      const newTask = {
        id,
        title,
        notes: notes || undefined,
        due: dueIso,
        dueTime,
        status: 'needsAction',
        _listId: this.activeListId,
        _listTitle: activeMeta?.title || '',
      };
      this.tasks.unshift(newTask);
      if (!this.allTasksByList.has(this.activeListId)) {
        this.allTasksByList.set(this.activeListId, this.tasks);
      }
      this.render();
      this.onTasksChanged?.();
      showToast(dueTime ? `Task scheduled for ${dueTime} (Demo)` : 'Task added (Demo Mode)');
    } else {
      showToast('Sign in with Google to add tasks.');
    }
  }

  _locateTask(taskId, listId = null) {
    if (listId && this.allTasksByList.has(listId)) {
      const items = this.allTasksByList.get(listId);
      const idx = items.findIndex((t) => t.id === taskId);
      if (idx !== -1) return { listId, items, idx, task: items[idx] };
    }
    const activeIdx = this.tasks.findIndex((t) => t.id === taskId);
    if (activeIdx !== -1) {
      return { listId: this.activeListId, items: this.tasks, idx: activeIdx, task: this.tasks[activeIdx] };
    }
    for (const [lid, items] of this.allTasksByList.entries()) {
      const idx = items.findIndex((t) => t.id === taskId);
      if (idx !== -1) return { listId: lid, items, idx, task: items[idx] };
    }
    return null;
  }

  setTaskTime(taskId, dueTime = '', listId = null) {
    const clean = typeof dueTime === 'string' && /^\d{1,2}:\d{2}$/.test(dueTime.trim()) ? dueTime.trim() : '';
    if (clean) {
      this.taskTimes[taskId] = clean;
    } else {
      delete this.taskTimes[taskId];
    }
    saveJSON(TASK_TIMES_KEY, this.taskTimes);

    const located = this._locateTask(taskId, listId);
    if (located) {
      located.task.dueTime = clean;
      if (located.listId === this.activeListId) {
        const activeMatch = this.tasks.find((t) => t.id === taskId);
        if (activeMatch) activeMatch.dueTime = clean;
      }
    }
    this.render();
    this.onTasksChanged?.();
    showToast(clean ? `Task moved to ${clean}` : 'Task moved to All day');
  }

  async toggleTask(taskId, completed, listId = null) {
    const located = this._locateTask(taskId, listId);
    const targetListId = located?.listId || listId || this.activeListId;
    const cachedResolved = this.resolvedTasksCache.get(taskId);
    const targetTask = located?.task || cachedResolved;
    if (!targetTask && !googleAuth.isSignedIn()) return;

    const nextStatus = completed ? 'completed' : 'needsAction';
    const prevStatus = targetTask?.status;
    if (located?.task) located.task.status = nextStatus;
    if (cachedResolved) cachedResolved.status = nextStatus;

    const inActive = targetListId === this.activeListId;
    if (inActive) this.render();
    this.onTasksChanged?.();

    if (googleAuth.isSignedIn() && targetListId) {
      try {
        const body = completed
          ? { status: 'completed' }
          : { status: 'needsAction', completed: null };
        await googleAuth.fetchJson(
          `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(targetListId)}/tasks/${encodeURIComponent(
            taskId
          )}`,
          {
            method: 'PATCH',
            body: JSON.stringify(body),
          }
        );
        if (!inActive) showToast(completed ? 'Task marked completed' : 'Task marked incomplete');
      } catch (err) {
        if (located?.task) located.task.status = prevStatus;
        if (cachedResolved) cachedResolved.status = prevStatus;
        if (inActive) this.render();
        this.onTasksChanged?.();
        showToast(`Failed to update task: ${err.message}`);
      }
    }
  }

  async deleteTask(taskId, listId = null) {
    const located = this._locateTask(taskId, listId);
    const targetListId = located?.listId || listId || this.activeListId;
    const removed = located?.task || null;
    if (located) {
      located.items.splice(located.idx, 1);
      delete this.taskTimes[taskId];
      saveJSON(TASK_TIMES_KEY, this.taskTimes);
      if (targetListId === this.activeListId) this.render();
      this.onTasksChanged?.();
    }
    this.resolvedTasksCache.delete(taskId);

    if (googleAuth.isSignedIn() && targetListId) {
      try {
        await googleAuth.fetchJson(
          `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(targetListId)}/tasks/${encodeURIComponent(
            taskId
          )}`,
          { method: 'DELETE' }
        );
        showToast('Task deleted');
      } catch (err) {
        if (removed && located) {
          located.items.splice(located.idx, 0, removed);
          if (targetListId === this.activeListId) this.render();
          this.onTasksChanged?.();
        }
        showToast(`Failed to delete task: ${err.message}`);
      }
    } else if (removed) {
      showToast('Task deleted');
    }
  }

  _formatDue(dueIso, dueTime) {
    if (!dueIso) return null;
    const [y, m, d] = dueIso.slice(0, 10).split('-').map(Number);
    const dueDay = new Date(y, m - 1, d);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const diffDays = Math.round((dueDay - today) / 86400000);
    let label = '';
    let overdue = false;
    if (diffDays < 0) {
      label = `${Math.abs(diffDays)}d late`;
      overdue = true;
    } else if (diffDays === 0) {
      label = 'Today';
    } else if (diffDays === 1) {
      label = 'Tomorrow';
    } else {
      label = dueDay.toLocaleDateString([], { month: 'short', day: 'numeric' });
    }
    if (dueTime) label = `${label} · ${dueTime}`;
    return { label, overdue };
  }

  render() {
    const openCount = this.tasks.filter((t) => t.status !== 'completed').length;
    const completedCount = this.tasks.length - openCount;
    this.badge.textContent = String(openCount);
    if (this.metaEl) {
      this.metaEl.textContent = completedCount > 0 ? `${completedCount} done` : '';
    }

    const visible = this.tasks.filter((t) => {
      if (!this.showCompleted && t.status === 'completed') return false;
      if (this.filterText) {
        const hay = `${t.title || ''} ${t.notes || ''}`.toLowerCase();
        if (!hay.includes(this.filterText)) return false;
      }
      return true;
    });

    if (!visible.length) {
      this.container.innerHTML = `<div class="empty-state">${
        this.filterText ? 'No matching tasks.' : 'All caught up!'
      }</div>`;
      return;
    }

    // Keep all uncompleted tasks first and place completed tasks below the last uncompleted task
    const openTasks = visible.filter((t) => t.status !== 'completed');
    const doneTasks = visible.filter((t) => t.status === 'completed');

    const renderRow = (t) => {
      const done = t.status === 'completed';
      const due = this._formatDue(t.due, t.dueTime);
      const notes = t.notes || '';
      const isLong = notes.length > 85 || notes.includes('\n');
      const isExpanded = this.expandedTaskIds.has(t.id);
      return `
        <div class="task-row ${done ? 'completed' : ''} ${isLong ? 'has-expandable' : ''}">
          <input
            type="checkbox"
            class="task-check"
            data-task-id="${escapeHtml(t.id)}"
            ${done ? 'checked' : ''}
            aria-label="Mark ${escapeHtml(t.title)} complete"
          />
          <div class="task-body" ${isLong ? `data-expand-task="${escapeHtml(t.id)}" title="${isExpanded ? 'Click to collapse' : 'Click to expand description'}"` : ''}>
            <div class="task-title">${escapeHtml(t.title || '(Untitled task)')}</div>
            ${
              notes
                ? `<div class="task-notes ${isLong ? 'expandable' : ''} ${isExpanded ? 'expanded' : ''}">${escapeHtml(notes)}</div>${
                    isLong ? `<span class="task-expand-cue">${isExpanded ? 'Show less' : 'Show more'}</span>` : ''
                  }`
                : ''
            }
          </div>
          ${
            due
              ? `<span class="task-due ${due.overdue && !done ? 'overdue' : ''}">${escapeHtml(due.label)}</span>`
              : ''
          }
        </div>
      `;
    };

    const completedSection = doneTasks.length
      ? `<div class="tasks-completed-divider">Completed (${doneTasks.length})</div>${doneTasks.map(renderRow).join('')}`
      : '';

    this.container.innerHTML = `${openTasks.map(renderRow).join('')}${completedSection}`;
  }
}
