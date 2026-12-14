import { googleAuth } from '../auth.js';
import { escapeHtml, showToast } from '../utils.js';

export class TasksWidget {
  constructor({ onTasksChanged }) {
    this.onTasksChanged = onTasksChanged;
    this.lists = [];
    this.activeListId = null;
    this.tasks = [];
    this.showCompleted = false;
    this.filterText = '';
    this.demoMode = false;
    this.demoData = null;

    this.container = document.getElementById('tasks-content');
    this.selectEl = document.getElementById('task-list-select');
    this.badge = document.getElementById('badge-tasks');
    this.metaEl = document.getElementById('tasks-meta');
    this.form = document.getElementById('add-task-form');
    this.input = document.getElementById('add-task-input');
    this.dueInput = document.getElementById('add-task-due');
    this.completedCheckbox = document.getElementById('show-completed-tasks');

    this._bindControls();
  }

  _bindControls() {
    this.selectEl?.addEventListener('change', async () => {
      this.activeListId = this.selectEl.value;
      await this._loadActiveListTasks();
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
      this.input.value = '';
      if (this.dueInput) this.dueInput.value = '';
      await this.createTask({ title, due });
    });

    this.container?.addEventListener('change', async (e) => {
      const checkbox = e.target.closest('input.task-check');
      if (!checkbox) return;
      const taskId = checkbox.dataset.taskId;
      await this.toggleTask(taskId, checkbox.checked);
    });
  }

  getTasks() {
    return this.tasks;
  }

  setFilter(text) {
    this.filterText = text.trim().toLowerCase();
    this.render();
  }

  async refresh({ demoMode, demoData }) {
    this.demoMode = demoMode;
    this.demoData = demoData;

    if (googleAuth.isSignedIn()) {
      this.container.innerHTML = '<div class="empty-state">Loading tasks…</div>';
      try {
        const res = await googleAuth.fetchJson('https://tasks.googleapis.com/tasks/v1/users/@me/lists');
        this.lists = res.items || [];
        if (!this.activeListId || !this.lists.some((l) => l.id === this.activeListId)) {
          this.activeListId = this.lists[0]?.id || null;
        }
        this._renderListSelector();
        await this._loadActiveListTasks();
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
      await this._loadActiveListTasks();
      return;
    }

    this.lists = [];
    this.tasks = [];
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

  async _loadActiveListTasks() {
    if (!this.activeListId) {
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
      const res = await googleAuth.fetchJson(
        `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(this.activeListId)}/tasks?${params}`
      );
      this.tasks = (res.items || []).filter((t) => !t.deleted);
    } else if (this.demoMode && this.demoData) {
      this.tasks = this.demoData.tasksByList[this.activeListId] || [];
    }
    this.render();
    this.onTasksChanged?.();
  }

  async createTask({ title, due = '', notes = '' }) {
    const dueIso = due ? `${due.slice(0, 10)}T00:00:00.000Z` : undefined;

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
        this.tasks.unshift(created);
        this.render();
        this.onTasksChanged?.();
        showToast('Task added to Google Tasks');
      } catch (err) {
        showToast(`Could not add task: ${err.message}`);
      }
      return;
    }

    if (this.demoMode && this.activeListId) {
      const newTask = {
        id: `demo-task-${Date.now()}`,
        title,
        notes: notes || undefined,
        due: dueIso,
        status: 'needsAction',
      };
      this.tasks.unshift(newTask);
      this.render();
      this.onTasksChanged?.();
      showToast('Task added (Demo Mode)');
    } else {
      showToast('Sign in with Google or enable Demo Mode to add tasks.');
    }
  }

  async toggleTask(taskId, completed) {
    const task = this.tasks.find((t) => t.id === taskId);
    if (!task) return;
    const nextStatus = completed ? 'completed' : 'needsAction';
    const prevStatus = task.status;
    task.status = nextStatus;
    this.render();
    this.onTasksChanged?.();

    if (googleAuth.isSignedIn() && this.activeListId) {
      try {
        await googleAuth.fetchJson(
          `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(this.activeListId)}/tasks/${encodeURIComponent(
            taskId
          )}`,
          {
            method: 'PATCH',
            body: JSON.stringify({
              id: taskId,
              status: nextStatus,
              completed: completed ? new Date().toISOString() : null,
            }),
          }
        );
      } catch (err) {
        task.status = prevStatus;
        this.render();
        this.onTasksChanged?.();
        showToast(`Failed to update task: ${err.message}`);
      }
    }
  }

  _formatDue(dueIso) {
    if (!dueIso) return null;
    const [y, m, d] = dueIso.slice(0, 10).split('-').map(Number);
    const dueDay = new Date(y, m - 1, d);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const diffDays = Math.round((dueDay - today) / 86400000);
    if (diffDays < 0) return { label: `${Math.abs(diffDays)}d late`, overdue: true };
    if (diffDays === 0) return { label: 'Today', overdue: false };
    if (diffDays === 1) return { label: 'Tomorrow', overdue: false };
    return {
      label: dueDay.toLocaleDateString([], { month: 'short', day: 'numeric' }),
      overdue: false,
    };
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
        this.filterText ? 'No matching tasks.' : 'All caught up! Add a task above.'
      }</div>`;
      return;
    }

    this.container.innerHTML = visible
      .map((t) => {
        const done = t.status === 'completed';
        const due = this._formatDue(t.due);
        return `
          <div class="task-row ${done ? 'completed' : ''}">
            <input
              type="checkbox"
              class="task-check"
              data-task-id="${escapeHtml(t.id)}"
              ${done ? 'checked' : ''}
              aria-label="Mark ${escapeHtml(t.title)} complete"
            />
            <div class="task-body">
              <div class="task-title">${escapeHtml(t.title || '(Untitled task)')}</div>
              ${t.notes ? `<div class="task-notes">${escapeHtml(t.notes)}</div>` : ''}
            </div>
            ${
              due
                ? `<span class="task-due ${due.overdue && !done ? 'overdue' : ''}">${escapeHtml(due.label)}</span>`
                : ''
            }
          </div>
        `;
      })
      .join('');
  }
}
