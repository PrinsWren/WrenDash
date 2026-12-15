import { escapeHtml, loadJSON, saveJSON, showToast } from '../utils.js';

const TOKEN_KEY = 'daily_hub_spotify_token_v2';
const PKCE_VERIFIER_KEY = 'daily_hub_spotify_pkce_verifier';
const SCOPES = [
  'user-read-playback-state',
  'user-modify-playback-state',
  'user-read-currently-playing',
  'playlist-read-private',
  'playlist-read-collaborative',
].join(' ');

const DEMO_PLAYLISTS = [
  {
    id: 'demo-pl-1',
    name: 'Lofi Beats',
    uri: 'spotify:playlist:37i9dQZF1DWWQRwui0ExPn',
    trackCount: 3,
    tracks: [
      { title: 'Midnight Study', artist: 'Kupla' },
      { title: 'Rain on Glass', artist: 'Jinsang' },
      { title: 'Warm Espresso', artist: 'Idealism' },
    ],
  },
  {
    id: 'demo-pl-2',
    name: 'Deep Focus',
    uri: 'spotify:playlist:37i9dQZF1DWZeKCadgRdKQ',
    trackCount: 3,
    tracks: [
      { title: 'Quiet Horizon', artist: 'Helios' },
      { title: 'Still Water', artist: 'Nils Frahm' },
      { title: 'North Star', artist: 'Ólafur Arnalds' },
    ],
  },
  {
    id: 'demo-pl-3',
    name: 'Jazz Vibes',
    uri: 'spotify:playlist:37i9dQZF1DX0SM0LYsmbMT',
    trackCount: 3,
    tracks: [
      { title: 'Blue in Green', artist: 'Miles Davis' },
      { title: 'Autumn Leaves', artist: 'Bill Evans' },
      { title: 'Take Five', artist: 'Dave Brubeck' },
    ],
  },
  {
    id: 'demo-pl-4',
    name: 'Coding Synthwave',
    uri: 'spotify:playlist:37i9dQZF1DXdLEN7aqioXM',
    trackCount: 3,
    tracks: [
      { title: 'Sunset Drive', artist: 'The Midnight' },
      { title: 'Nightcall', artist: 'Kavinsky' },
      { title: 'Resonance', artist: 'HOME' },
    ],
  },
];

function randomString(len = 64) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  return Array.from(bytes, (b) => chars[b % chars.length]).join('');
}

async function sha256Base64Url(plain) {
  const data = new TextEncoder().encode(plain);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

export class SpotifyController {
  constructor({ getClientId, openSettings, onAuthChange }) {
    this.getClientId = getClientId;
    this.openSettings = openSettings;
    this.onAuthChange = onAuthChange;

    this.tokenData = loadJSON(TOKEN_KEY, null);
    this.isPlaying = false;
    this.shuffle = false;
    this.trackTitle = DEMO_PLAYLISTS[0].tracks[0].title;
    this.trackArtist = DEMO_PLAYLISTS[0].tracks[0].artist;
    this.playlists = DEMO_PLAYLISTS;
    this.activePlaylistId = DEMO_PLAYLISTS[0].id;
    this.demoTrackIdx = 0;
    this.pollTimer = null;

    this.dotEl = document.getElementById('spotify-status-dot');
    this.titleEl = document.getElementById('spotify-track-title');
    this.artistEl = document.getElementById('spotify-track-artist');
    this.shuffleBtn = document.getElementById('sp-shuffle-btn');
    this.prevBtn = document.getElementById('sp-prev-btn');
    this.playBtn = document.getElementById('sp-play-btn');
    this.iconPlay = document.getElementById('sp-icon-play');
    this.iconPause = document.getElementById('sp-icon-pause');
    this.nextBtn = document.getElementById('sp-next-btn');
    this.playlistBtn = document.getElementById('sp-playlist-btn');
    this.playlistLabel = document.getElementById('sp-playlist-label');
    this.playlistMenu = document.getElementById('sp-playlist-menu');
    this.playlistList = document.getElementById('sp-playlist-list');
    this.connectInlineBtn = document.getElementById('sp-connect-inline');
    this.connectQuickBtn = document.getElementById('sp-connect-quick');

    this._bindControls();
    this._listenPopupAuth();
    this.render();
  }

  _listenPopupAuth() {
    window.addEventListener('message', async (e) => {
      if (e.origin !== window.location.origin) return;
      if (e.data?.type === 'DAILY_HUB_SPOTIFY_AUTH_DONE') {
        this.tokenData = loadJSON(TOKEN_KEY, null);
        if (this.isConnected()) {
          await this.syncLive();
          this._startPolling();
          this.onAuthChange?.(true);
          this.render();
          showToast('Connected to Spotify!');
        }
      }
    });
  }

  getRedirectUri() {
    const cleanPath = window.location.pathname.replace(/\/index\.html$/i, '/');
    return `${window.location.origin}${cleanPath}`;
  }

  isConnected() {
    return Boolean(this.tokenData?.access_token);
  }

  async init() {
    // Handle PKCE OAuth redirect callback (?code=...)
    const params = new URLSearchParams(window.location.search);
    const code = params.get('code');
    const state = params.get('state');
    const error = params.get('error');

    if (state === 'daily_hub_spotify') {
      window.history.replaceState({}, document.title, this.getRedirectUri());
      if (error) {
        showToast(`Spotify login cancelled: ${error}`);
      } else if (code) {
        await this._exchangeCodeForToken(code);
        // If opened in a login tab/popup from the dashboard, notify opener and close automatically
        if (window.opener && !window.opener.closed) {
          try {
            window.opener.postMessage({ type: 'DAILY_HUB_SPOTIFY_AUTH_DONE' }, window.location.origin);
            window.close();
            return;
          } catch {
            // Continue in same tab if opener isn't reachable
          }
        }
      }
    }

    if (this.isConnected()) {
      await this.syncLive();
      this._startPolling();
    }
    this.onAuthChange?.(this.isConnected());
    this.render();
  }

  _bindControls() {
    this.playBtn?.addEventListener('click', () => this.togglePlayPause());
    this.nextBtn?.addEventListener('click', () => this.skipNext());
    this.prevBtn?.addEventListener('click', () => this.skipPrev());
    this.shuffleBtn?.addEventListener('click', () => this.toggleShuffle());

    this.playlistBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      const open = !this.playlistMenu.classList.contains('hidden');
      this.playlistMenu.classList.toggle('hidden', open);
      this.playlistBtn.setAttribute('aria-expanded', String(!open));
    });

    document.addEventListener('click', (e) => {
      if (!e.target.closest('.spotify-dropdown-wrap')) {
        this.playlistMenu?.classList.add('hidden');
        this.playlistBtn?.setAttribute('aria-expanded', 'false');
      }
    });

    this.playlistList?.addEventListener('click', async (e) => {
      const item = e.target.closest('button[data-playlist-id]');
      if (!item) return;
      const pl = this.playlists.find((p) => p.id === item.dataset.playlistId);
      this.playlistMenu?.classList.add('hidden');
      this.playlistBtn?.setAttribute('aria-expanded', 'false');
      if (pl) await this.selectPlaylist(pl);
    });

    this.connectInlineBtn?.addEventListener('click', () => {
      this.playlistMenu?.classList.add('hidden');
      if (this.isConnected()) {
        this.disconnect();
      } else {
        this.connect();
      }
    });

    this.connectQuickBtn?.addEventListener('click', () => {
      this.connect();
    });
  }

  async connect() {
    const clientId = this.getClientId?.()?.trim();
    if (!clientId) {
      showToast('Site owner: add SPOTIFY_CLIENT_ID in js/config.js (or Settings → Owner Setup) once.');
      this.openSettings?.();
      return;
    }

    const verifier = randomString(64);
    const challenge = await sha256Base64Url(verifier);
    localStorage.setItem(PKCE_VERIFIER_KEY, verifier);

    const authParams = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      scope: SCOPES,
      code_challenge_method: 'S256',
      code_challenge: challenge,
      redirect_uri: this.getRedirectUri(),
      state: 'daily_hub_spotify',
    });

    const authUrl = `https://accounts.spotify.com/authorize?${authParams}`;
    // Open Spotify login in a new tab/popup so the user clicks Agree and lands right back logged in
    const popup = window.open(authUrl, 'daily_hub_spotify_auth', 'width=520,height=720');
    if (!popup) {
      window.location.href = authUrl;
    }
  }

  disconnect() {
    this.tokenData = null;
    localStorage.removeItem(TOKEN_KEY);
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.playlists = DEMO_PLAYLISTS;
    this.activePlaylistId = DEMO_PLAYLISTS[0].id;
    this.demoTrackIdx = 0;
    this.isPlaying = false;
    this.trackTitle = DEMO_PLAYLISTS[0].tracks[0].title;
    this.trackArtist = DEMO_PLAYLISTS[0].tracks[0].artist;
    this.onAuthChange?.(false);
    this.render();
    showToast('Disconnected Spotify');
  }

  async _exchangeCodeForToken(code) {
    const clientId = this.getClientId?.()?.trim();
    const verifier = localStorage.getItem(PKCE_VERIFIER_KEY) || sessionStorage.getItem(PKCE_VERIFIER_KEY);
    localStorage.removeItem(PKCE_VERIFIER_KEY);
    sessionStorage.removeItem(PKCE_VERIFIER_KEY);
    if (!clientId || !verifier) return;

    try {
      const res = await fetch('https://accounts.spotify.com/api/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: clientId,
          grant_type: 'authorization_code',
          code,
          redirect_uri: this.getRedirectUri(),
          code_verifier: verifier,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.access_token) {
        throw new Error(json.error_description || json.error || 'Token exchange failed');
      }
      this._saveToken(json);
      showToast('Connected to Spotify');
    } catch (err) {
      showToast(`Spotify auth failed: ${err.message}`);
    }
  }

  _saveToken(json) {
    this.tokenData = {
      access_token: json.access_token,
      refresh_token: json.refresh_token || this.tokenData?.refresh_token,
      expires_at: Date.now() + Number(json.expires_in || 3600) * 1000,
    };
    saveJSON(TOKEN_KEY, this.tokenData);
  }

  async _ensureFreshToken() {
    if (!this.tokenData) return null;
    if (Date.now() < (this.tokenData.expires_at || 0) - 60000) {
      return this.tokenData.access_token;
    }
    const clientId = this.getClientId?.()?.trim();
    if (!this.tokenData.refresh_token || !clientId) {
      this.disconnect();
      return null;
    }
    try {
      const res = await fetch('https://accounts.spotify.com/api/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: this.tokenData.refresh_token,
          client_id: clientId,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.access_token) throw new Error('Refresh failed');
      this._saveToken(json);
      return this.tokenData.access_token;
    } catch {
      this.disconnect();
      return null;
    }
  }

  async _api(path, options = {}) {
    const token = await this._ensureFreshToken();
    if (!token) throw new Error('Not connected to Spotify');
    const headers = new Headers(options.headers || {});
    headers.set('Authorization', `Bearer ${token}`);
    if (options.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    const res = await fetch(`https://api.spotify.com/v1${path}`, { ...options, headers });
    if (res.status === 204) return null;
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) {
      const msg = json?.error?.message || res.statusText || `HTTP ${res.status}`;
      const err = new Error(msg);
      err.status = res.status;
      throw err;
    }
    return json;
  }

  _startPolling() {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = setInterval(() => {
      if (!document.hidden && this.isConnected()) {
        this._fetchPlaybackState();
      }
    }, 8000);
  }

  async syncLive() {
    if (!this.isConnected()) return;
    await Promise.all([this._fetchPlaylists(), this._fetchPlaybackState()]);
  }

  async _fetchPlaylists() {
    try {
      const data = await this._api('/me/playlists?limit=50');
      const items = (data?.items || []).filter(Boolean).map((p) => ({
        id: p.id,
        name: p.name,
        uri: p.uri,
        trackCount: p.tracks?.total ?? p.items?.total ?? 0,
      }));
      if (items.length) {
        this.playlists = items;
        if (!this.playlists.some((p) => p.id === this.activePlaylistId)) {
          this.activePlaylistId = items[0].id;
        }
      }
      this.render();
    } catch (err) {
      console.warn('Spotify playlists error:', err.message);
    }
  }

  async _fetchPlaybackState() {
    try {
      const state = await this._api('/me/player');
      if (!state) {
        this.isPlaying = false;
        this.trackTitle = 'No active device';
        this.trackArtist = 'Open Spotify app to play';
        this.render();
        return;
      }
      this.isPlaying = Boolean(state.is_playing);
      this.shuffle = Boolean(state.shuffle_state);
      if (state.item) {
        this.trackTitle = state.item.name || 'Playing';
        this.trackArtist = (state.item.artists || []).map((a) => a.name).join(', ') || '';
      }
      if (state.context?.uri) {
        const matched = this.playlists.find((p) => p.uri === state.context.uri);
        if (matched) this.activePlaylistId = matched.id;
      }
      this.render();
    } catch (err) {
      console.warn('Spotify player state error:', err.message);
    }
  }

  async togglePlayPause() {
    if (this.isConnected()) {
      try {
        if (this.isPlaying) {
          await this._api('/me/player/pause', { method: 'PUT' });
          this.isPlaying = false;
        } else {
          await this._api('/me/player/play', { method: 'PUT' });
          this.isPlaying = true;
        }
        this.render();
        setTimeout(() => this._fetchPlaybackState(), 500);
      } catch (err) {
        showToast(`Spotify: ${err.message}`);
      }
      return;
    }

    this.isPlaying = !this.isPlaying;
    this.render();
  }

  async skipNext() {
    if (this.isConnected()) {
      try {
        await this._api('/me/player/next', { method: 'POST' });
        setTimeout(() => this._fetchPlaybackState(), 500);
      } catch (err) {
        showToast(`Spotify: ${err.message}`);
      }
      return;
    }

    const pl = this.playlists.find((p) => p.id === this.activePlaylistId) || DEMO_PLAYLISTS[0];
    const tracks = pl.tracks || [];
    if (!tracks.length) return;
    this.demoTrackIdx = this.shuffle
      ? Math.floor(Math.random() * tracks.length)
      : (this.demoTrackIdx + 1) % tracks.length;
    this.trackTitle = tracks[this.demoTrackIdx].title;
    this.trackArtist = tracks[this.demoTrackIdx].artist;
    this.isPlaying = true;
    this.render();
  }

  async skipPrev() {
    if (this.isConnected()) {
      try {
        await this._api('/me/player/previous', { method: 'POST' });
        setTimeout(() => this._fetchPlaybackState(), 500);
      } catch (err) {
        showToast(`Spotify: ${err.message}`);
      }
      return;
    }

    const pl = this.playlists.find((p) => p.id === this.activePlaylistId) || DEMO_PLAYLISTS[0];
    const tracks = pl.tracks || [];
    if (!tracks.length) return;
    this.demoTrackIdx = (this.demoTrackIdx - 1 + tracks.length) % tracks.length;
    this.trackTitle = tracks[this.demoTrackIdx].title;
    this.trackArtist = tracks[this.demoTrackIdx].artist;
    this.isPlaying = true;
    this.render();
  }

  async toggleShuffle() {
    const next = !this.shuffle;
    if (this.isConnected()) {
      try {
        await this._api(`/me/player/shuffle?state=${next}`, { method: 'PUT' });
        this.shuffle = next;
        this.render();
        showToast(`Shuffle ${next ? 'ON' : 'OFF'}`);
      } catch (err) {
        showToast(`Spotify: ${err.message}`);
      }
      return;
    }

    this.shuffle = next;
    this.render();
    showToast(`Shuffle ${next ? 'ON' : 'OFF'} (Demo)`);
  }

  async selectPlaylist(playlist) {
    this.activePlaylistId = playlist.id;

    if (this.isConnected()) {
      try {
        await this._api('/me/player/play', {
          method: 'PUT',
          body: JSON.stringify({ context_uri: playlist.uri }),
        });
        this.isPlaying = true;
        this.render();
        showToast(`Playing "${playlist.name}"`);
        setTimeout(() => this._fetchPlaybackState(), 600);
      } catch (err) {
        showToast(`Spotify: ${err.message}`);
      }
      return;
    }

    this.demoTrackIdx = 0;
    const first = playlist.tracks?.[0];
    if (first) {
      this.trackTitle = first.title;
      this.trackArtist = first.artist;
    }
    this.isPlaying = true;
    this.render();
    showToast(`Switched playlist to "${playlist.name}" (Demo)`);
  }

  render() {
    if (this.titleEl) this.titleEl.textContent = this.trackTitle;
    if (this.artistEl) {
      this.artistEl.textContent = this.isConnected() ? this.trackArtist : `${this.trackArtist} · Demo`;
    }
    this.dotEl?.classList.toggle('playing', this.isPlaying);
    this.iconPlay?.classList.toggle('hidden', this.isPlaying);
    this.iconPause?.classList.toggle('hidden', !this.isPlaying);

    if (this.shuffleBtn) {
      this.shuffleBtn.classList.toggle('active', this.shuffle);
      this.shuffleBtn.setAttribute('aria-pressed', String(this.shuffle));
      this.shuffleBtn.title = `Shuffle: ${this.shuffle ? 'ON' : 'OFF'}`;
    }

    const activePl = this.playlists.find((p) => p.id === this.activePlaylistId);
    if (this.playlistLabel) {
      this.playlistLabel.textContent = activePl ? activePl.name : 'Playlists';
    }

    if (this.connectInlineBtn) {
      this.connectInlineBtn.textContent = this.isConnected() ? 'Disconnect' : 'Connect Spotify';
    }
    this.connectQuickBtn?.classList.toggle('hidden', this.isConnected());

    if (this.playlistList) {
      this.playlistList.innerHTML = this.playlists
        .map(
          (p) => `
          <button type="button" class="dropdown-item ${p.id === this.activePlaylistId ? 'active' : ''}" data-playlist-id="${escapeHtml(
            p.id
          )}" role="option" aria-selected="${p.id === this.activePlaylistId}">
            <span>${escapeHtml(p.name)}</span>
            <small>${p.trackCount ?? ''} tracks</small>
          </button>
        `
        )
        .join('');
    }
  }
}
