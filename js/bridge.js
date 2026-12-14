// Lightweight bridge between Daily Hub (GitHub Pages) and the optional Companion Extension
// Used only for background Google Keep sync if Google restricts Keep REST API on personal accounts.

const APP_SOURCE = 'daily-dashboard-app';
const EXT_SOURCE = 'daily-dashboard-extension';

class ExtensionBridge {
  constructor() {
    this.connected = false;
    this.version = null;
    this.lastKeep = null;
    this.listeners = new Set();

    window.addEventListener('message', (event) => {
      if (event.source !== window) return;
      const msg = event.data;
      if (!msg || msg.source !== EXT_SOURCE) return;

      this.connected = true;
      if (msg.version) this.version = msg.version;
      if (msg.type === 'KEEP_DATA') this.lastKeep = msg.payload;

      for (const fn of this.listeners) {
        try {
          fn(msg);
        } catch (err) {
          console.error('Bridge listener error:', err);
        }
      }
    });
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  send(type, payload = {}) {
    window.postMessage({ source: APP_SOURCE, type, payload }, '*');
  }

  ping() {
    this.send('PING');
  }

  syncKeep({ background = true, email = '', label = '', deep = false, allowTabFallback = true } = {}) {
    this.send('SYNC_KEEP', { background, email, label, deep, allowTabFallback });
  }

  openKeepNote({ keepId = null, isChecklist = false, title = '', snippet = '', email = '' } = {}) {
    this.send('OPEN_KEEP_NOTE', { keepId, isChecklist, title, snippet, email });
  }

  createKeepNote({ title = '', body = '', checklist = false, label = '', email = '' } = {}) {
    this.send('CREATE_KEEP_NOTE', { title, body, checklist, label, email });
  }
}

export const extensionBridge = new ExtensionBridge();
