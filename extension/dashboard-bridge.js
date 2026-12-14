// Content script injected into the Daily Hub dashboard page (GitHub Pages or localhost).
// Relays messages strictly between the dashboard window and the extension service worker.

(() => {
  const APP_SOURCE = 'daily-dashboard-app';
  const EXT_SOURCE = 'daily-dashboard-extension';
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

  // Prevent duplicate listeners if programmatically injected right after install/reload
  if (window.__wrendashBridgeLoaded === VERSION) {
    postToPage('PONG', { version: VERSION });
    return;
  }
  window.__wrendashBridgeLoaded = VERSION;

  // Listen for requests from the dashboard page
  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.source !== APP_SOURCE) return;

    if (msg.type === 'PING') {
      postToPage('PONG', { version: VERSION });
      chrome.runtime.sendMessage({ type: 'DASHBOARD_HELLO' }, () => {
        void chrome.runtime.lastError;
      });
      return;
    }

    chrome.runtime.sendMessage(
      { type: msg.type, payload: msg.payload || {} },
      (response) => {
        if (chrome.runtime.lastError) return;
        if (response && response.replyType) {
          postToPage(response.replyType, response.payload);
        }
      }
    );
  });

  // Listen for push updates from the extension service worker
  chrome.runtime.onMessage.addListener((message) => {
    if (!message || !message.pushType) return;
    postToPage(message.pushType, message.payload);
  });

  // Announce availability immediately once DOM is ready
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => postToPage('PONG', { version: VERSION }));
  } else {
    postToPage('PONG', { version: VERSION });
  }
})();
