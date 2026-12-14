// Content script injected into the Daily Hub dashboard page (GitHub Pages or localhost).
// Relays messages strictly between the dashboard window and the extension service worker.

(() => {
  const APP_SOURCE = 'daily-dashboard-app';
  const EXT_SOURCE = 'daily-dashboard-extension';

  function isContextValid() {
    try {
      return Boolean(chrome?.runtime?.id);
    } catch {
      return false;
    }
  }

  if (!isContextValid()) return;
  const VERSION = chrome.runtime.getManifest().version;

  function postToPage(type, payload = {}) {
    window.postMessage(
      {
        source: EXT_SOURCE,
        version: VERSION,
        type,
        payload,
      },
      '*'
    );
  }

  // Prevent duplicate listeners within the same extension instance
  if (window.__wrendashBridgeInstanceId === chrome.runtime.id) {
    postToPage('PONG', { version: VERSION });
    return;
  }
  window.__wrendashBridgeInstanceId = chrome.runtime.id;

  function onPageMessage(event) {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.source !== APP_SOURCE) return;

    // If this extension was reloaded/updated, silently detach this stale listener instead of throwing
    if (!isContextValid()) {
      window.removeEventListener('message', onPageMessage);
      return;
    }

    if (msg.type === 'PING') {
      postToPage('PONG', { version: VERSION });
      try {
        chrome.runtime.sendMessage({ type: 'DASHBOARD_HELLO' }, () => {
          void chrome.runtime.lastError;
        });
      } catch {
        window.removeEventListener('message', onPageMessage);
      }
      return;
    }

    try {
      chrome.runtime.sendMessage(
        { type: msg.type, payload: msg.payload || {} },
        (response) => {
          if (chrome.runtime.lastError) return;
          if (response && response.replyType) {
            postToPage(response.replyType, response.payload);
          }
        }
      );
    } catch {
      window.removeEventListener('message', onPageMessage);
    }
  }

  window.addEventListener('message', onPageMessage);

  // Listen for push updates from the extension service worker
  try {
    chrome.runtime.onMessage.addListener((message) => {
      if (!isContextValid()) return;
      if (!message || !message.pushType) return;
      postToPage(message.pushType, message.payload);
    });
  } catch {
    // Ignore if context already invalidated
  }

  // Announce availability immediately once DOM is ready
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      if (isContextValid()) postToPage('PONG', { version: VERSION });
    });
  } else {
    postToPage('PONG', { version: VERSION });
  }
})();
