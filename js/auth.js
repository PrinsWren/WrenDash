// Single Unified Google Sign-In (Client-Side OAuth 2.0 via Google Identity Services)
// One click opens Google's account chooser, fetches the user's account info
// (name, email, avatar) and loads Calendar, Tasks, Keep, and Gmail together.

const BASE_SCOPES = [
  'openid',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/tasks',
  'https://www.googleapis.com/auth/gmail.modify',
  'https://www.googleapis.com/auth/gmail.send',
];

const KEEP_SCOPE = 'https://www.googleapis.com/auth/keep';
const ALL_SCOPES = [...BASE_SCOPES, KEEP_SCOPE].join(' ');
const FALLBACK_SCOPES = BASE_SCOPES.join(' ');

const SESSION_KEY = 'daily_hub_google_token_v3';

class GoogleAuthManager {
  constructor() {
    this.accessToken = null;
    this.expiresAt = 0;
    this.userProfile = null; // { name, email, picture }
    this.grantedScopes = new Set();
    this.keepScopeRestricted = false;
    this.gisLoaded = false;
    this.gisLoadingPromise = null;
    this.listeners = new Set();
    this._restoreSession();
  }

  _restoreSession() {
    try {
      const raw = sessionStorage.getItem(SESSION_KEY);
      if (!raw) return;
      const data = JSON.parse(raw);
      if (data.accessToken && data.expiresAt && Date.now() < data.expiresAt - 60000) {
        this.accessToken = data.accessToken;
        this.expiresAt = data.expiresAt;
        this.userProfile = data.userProfile || null;
        this.keepScopeRestricted = Boolean(data.keepScopeRestricted);
        this.grantedScopes = new Set(data.grantedScopes || []);
      } else {
        sessionStorage.removeItem(SESSION_KEY);
      }
    } catch {
      // Ignore storage errors
    }
  }

  _persistSession() {
    try {
      if (!this.accessToken) {
        sessionStorage.removeItem(SESSION_KEY);
        return;
      }
      sessionStorage.setItem(
        SESSION_KEY,
        JSON.stringify({
          accessToken: this.accessToken,
          expiresAt: this.expiresAt,
          userProfile: this.userProfile,
          keepScopeRestricted: this.keepScopeRestricted,
          grantedScopes: Array.from(this.grantedScopes),
        })
      );
    } catch {
      // Ignore storage errors
    }
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  _notify() {
    for (const fn of this.listeners) {
      try {
        fn(this.getStatus());
      } catch (err) {
        console.error('Auth listener error:', err);
      }
    }
  }

  isSignedIn() {
    return Boolean(this.accessToken && Date.now() < this.expiresAt - 30000);
  }

  hasScope(scope) {
    return this.isSignedIn() && this.grantedScopes.has(scope);
  }

  hasKeepScope() {
    return (
      this.hasScope('https://www.googleapis.com/auth/keep') ||
      this.hasScope('https://www.googleapis.com/auth/keep.readonly')
    );
  }

  get userEmail() {
    return this.userProfile?.email || null;
  }

  getStatus() {
    return {
      signedIn: this.isSignedIn(),
      userProfile: this.userProfile,
      userEmail: this.userEmail,
      hasKeepScope: this.hasKeepScope(),
      keepScopeRestricted: this.keepScopeRestricted,
      expiresAt: this.expiresAt,
    };
  }

  async loadGisScript() {
    if (this.gisLoaded && window.google?.accounts?.oauth2) return;
    if (this.gisLoadingPromise) return this.gisLoadingPromise;

    this.gisLoadingPromise = new Promise((resolve, reject) => {
      if (window.google?.accounts?.oauth2) {
        this.gisLoaded = true;
        resolve();
        return;
      }
      const script = document.createElement('script');
      script.src = 'https://accounts.google.com/gsi/client';
      script.async = true;
      script.defer = true;
      script.onload = () => {
        this.gisLoaded = true;
        resolve();
      };
      script.onerror = () => {
        this.gisLoadingPromise = null;
        reject(new Error('Failed to load Google Identity Services script.'));
      };
      document.head.appendChild(script);
    });

    return this.gisLoadingPromise;
  }

  async _requestToken(clientId, { scope, prompt = 'select_account' }) {
    await this.loadGisScript();
    return new Promise((resolve, reject) => {
      const tokenClient = window.google.accounts.oauth2.initTokenClient({
        client_id: clientId.trim(),
        scope,
        include_granted_scopes: true,
        callback: (resp) => {
          if (resp.error) {
            const err = new Error(resp.error_description || resp.error);
            err.code = resp.error;
            reject(err);
            return;
          }
          this.accessToken = resp.access_token;
          const expiresInSec = Number(resp.expires_in || 3600);
          this.expiresAt = Date.now() + expiresInSec * 1000;
          if (resp.scope) {
            for (const s of resp.scope.split(/\s+/)) {
              if (s) this.grantedScopes.add(s);
            }
          }
          this._persistSession();
          resolve(this.accessToken);
        },
        error_callback: (err) => {
          reject(new Error(err?.message || 'Google sign-in popup was closed or blocked.'));
        },
      });
      tokenClient.requestAccessToken({ prompt });
    });
  }

  // ONE login button: account picker -> loads Profile, Calendar, Tasks, Keep & Gmail
  async signInAll(clientId) {
    if (!clientId || !clientId.trim()) {
      const err = new Error('Site owner needs to set GOOGLE_CLIENT_ID in js/config.js (or Settings → Owner Setup).');
      err.code = 'MISSING_CLIENT_ID';
      throw err;
    }

    this.keepScopeRestricted = false;
    try {
      await this._requestToken(clientId, { scope: ALL_SCOPES, prompt: 'select_account' });
    } catch (err) {
      const msg = String(err.message || '').toLowerCase();
      const isScopeError =
        err.code === 'invalid_scope' ||
        msg.includes('invalid_scope') ||
        msg.includes('keep') ||
        msg.includes('restricted');

      if (!isScopeError) throw err;

      // Retry seamlessly without Keep scope so Calendar, Tasks & Gmail still load in one flow
      this.keepScopeRestricted = true;
      await this._requestToken(clientId, { scope: FALLBACK_SCOPES, prompt: 'select_account' });
    }

    // Fetch user's Google account info (name, email, avatar)
    try {
      const info = await this.fetchJson('https://www.googleapis.com/oauth2/v3/userinfo');
      this.userProfile = {
        name: info.name || info.given_name || info.email || 'Google Account',
        email: info.email || null,
        picture: info.picture || null,
      };
      this._persistSession();
    } catch {
      try {
        const profile = await this.fetchJson('https://gmail.googleapis.com/gmail/v1/users/me/profile');
        if (profile?.emailAddress) {
          this.userProfile = { name: profile.emailAddress, email: profile.emailAddress, picture: null };
          this._persistSession();
        }
      } catch {
        // Optional
      }
    }

    this._notify();
    return this.accessToken;
  }

  async requestKeepAccess(clientId) {
    return this.signInAll(clientId);
  }

  signOut() {
    const token = this.accessToken;
    this.accessToken = null;
    this.expiresAt = 0;
    this.userProfile = null;
    this.keepScopeRestricted = false;
    this.grantedScopes.clear();
    this._persistSession();
    if (token && window.google?.accounts?.oauth2?.revoke) {
      window.google.accounts.oauth2.revoke(token, () => {});
    }
    this._notify();
  }

  async fetchJson(url, options = {}) {
    if (!this.isSignedIn()) {
      throw new Error('Not signed in to Google.');
    }
    const headers = new Headers(options.headers || {});
    headers.set('Authorization', `Bearer ${this.accessToken}`);
    if (options.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }

    const res = await fetch(url, { ...options, headers });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text };
    }

    if (!res.ok) {
      if (res.status === 401) {
        this.accessToken = null;
        this.expiresAt = 0;
        this.userProfile = null;
        this._persistSession();
        this._notify();
      }
      const apiMsg = json?.error?.message || res.statusText || `HTTP ${res.status}`;
      const err = new Error(apiMsg);
      err.status = res.status;
      err.payload = json;
      throw err;
    }

    return json;
  }
}

export const googleAuth = new GoogleAuthManager();
