import { escapeHtml, loadJSON, saveJSON, showToast } from '../utils.js';

const TOKEN_KEY = 'daily_hub_spotify_token_v2';
const PKCE_VERIFIER_KEY = 'daily_hub_spotify_pkce_verifier';
const VOLUME_KEY = 'daily_hub_spotify_volume_v1';
const PINNED_KEY = 'daily_hub_spotify_pinned_v1';
const CUSTOM_PLAYLISTS_KEY = 'daily_hub_spotify_custom_playlists_v1';
const LIKED_SONGS_ID = 'liked-songs';
const SDK_SCRIPT_URL = 'https://sdk.scdn.co/spotify-player.js';

const SCOPES = [
  'streaming',
  'user-read-email',
  'user-read-private',
  'user-library-read',
  'user-library-modify',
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

function clampVolume(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0.7;
  return Math.max(0, Math.min(1, n));
}

function waitMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shuffleArray(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function parseSpotifyPlaylistInput(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  const uriMatch = text.match(/spotify:playlist:([A-Za-z0-9]+)/i);
  if (uriMatch) {
    return { id: uriMatch[1], uri: `spotify:playlist:${uriMatch[1]}` };
  }
  const urlMatch = text.match(/open\.spotify\.com\/(?:intl-[a-z-]+\/)?playlist\/([A-Za-z0-9]+)/i);
  if (urlMatch) {
    return { id: urlMatch[1], uri: `spotify:playlist:${urlMatch[1]}` };
  }
  return null;
}

function deviceIconSvg(type, isBrowser = false) {
  const t = String(type || '').toLowerCase();
  if (isBrowser) {
    return '<svg class="sp-device-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>';
  }
  if (t === 'smartphone') {
    return '<svg class="sp-device-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><rect x="6" y="2" width="12" height="20" rx="2"/><line x1="11" y1="18" x2="13" y2="18"/></svg>';
  }
  if (t === 'speaker' || t === 'castaudio' || t === 'avr' || t === 'stb') {
    return '<svg class="sp-device-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><rect x="5" y="2" width="14" height="20" rx="2"/><circle cx="12" cy="14" r="4"/><circle cx="12" cy="6.5" r="1" fill="currentColor"/></svg>';
  }
  if (t === 'tv' || t === 'castvideo') {
    return '<svg class="sp-device-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><rect x="2" y="4" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/></svg>';
  }
  return '<svg class="sp-device-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><rect x="3" y="4" width="18" height="12" rx="2"/><line x1="2" y1="20" x2="22" y2="20"/></svg>';
}

export class SpotifyController {
  constructor({ getClientId, openSettings, onAuthChange }) {
    this.getClientId = getClientId;
    this.openSettings = openSettings;
    this.onAuthChange = onAuthChange;

    this.tokenData = loadJSON(TOKEN_KEY, null);
    const savedVol = loadJSON(VOLUME_KEY, 0.7);
    this.volume = clampVolume(savedVol);
    this.lastNonZeroVolume = this.volume > 0 ? this.volume : 0.7;
    this.muted = this.volume === 0;

    this.isPlaying = false;
    this.shuffle = false;
    this.trackTitle = DEMO_PLAYLISTS[0].tracks[0].title;
    this.trackArtist = DEMO_PLAYLISTS[0].tracks[0].artist;
    this.playlists = DEMO_PLAYLISTS;
    this.hasLivePlaylists = false;
    this.likedSongsTotal = null;
    this.pinnedIds = loadJSON(PINNED_KEY, []);
    if (!Array.isArray(this.pinnedIds)) this.pinnedIds = [];
    this.customPlaylists = loadJSON(CUSTOM_PLAYLISTS_KEY, []);
    if (!Array.isArray(this.customPlaylists)) this.customPlaylists = [];
    this.activePlaylistId = DEMO_PLAYLISTS[0].id;
    this.demoTrackIdx = 0;
    this.pollTimer = null;
    this.remoteVolTimer = null;

    // Current track like state
    this.currentTrackId = null;
    this.currentTrackUri = null;
    this.currentTrackLiked = false;
    this._likedCache = new Map();
    this._demoLikedKeys = new Set();

    // Connect devices state
    this.devices = [];
    this.devicesLoading = false;
    this.activeDeviceId = null;
    this.activeDeviceName = '';

    // Spotify Web Playback SDK state
    this.player = null;
    this.deviceId = null;
    this.sdkReady = false;
    this.sdkStatus = 'idle'; // 'idle' | 'connecting' | 'ready' | 'offline' | 'premium_required' | 'error'
    this.sdkError = null;
    this.isLocalActive = false;
    this.hasRemotePlayback = false;
    this._sdkLoadPromise = null;
    this._sdkReadyWaiters = [];

    this.dotEl = document.getElementById('spotify-status-dot');
    this.titleEl = document.getElementById('spotify-track-title');
    this.artistEl = document.getElementById('spotify-track-artist');
    this.likeBtn = document.getElementById('sp-like-btn');
    this.iconLikeOff = document.getElementById('sp-icon-like-off');
    this.iconLikeOn = document.getElementById('sp-icon-like-on');
    this.shuffleBtn = document.getElementById('sp-shuffle-btn');
    this.prevBtn = document.getElementById('sp-prev-btn');
    this.playBtn = document.getElementById('sp-play-btn');
    this.iconPlay = document.getElementById('sp-icon-play');
    this.iconPause = document.getElementById('sp-icon-pause');
    this.nextBtn = document.getElementById('sp-next-btn');
    this.volumeBtn = document.getElementById('sp-volume-btn');
    this.iconVolOn = document.getElementById('sp-icon-vol-on');
    this.iconVolOff = document.getElementById('sp-icon-vol-off');
    this.volumeSlider = document.getElementById('sp-volume-slider');
    this.deviceBtn = document.getElementById('sp-device-btn');
    this.deviceMenu = document.getElementById('sp-device-menu');
    this.deviceList = document.getElementById('sp-device-list');
    this.deviceRefreshBtn = document.getElementById('sp-device-refresh-btn');
    this.playlistBtn = document.getElementById('sp-playlist-btn');
    this.playlistLabel = document.getElementById('sp-playlist-label');
    this.playlistMenu = document.getElementById('sp-playlist-menu');
    this.playlistList = document.getElementById('sp-playlist-list');
    this.transferHereBtn = document.getElementById('sp-transfer-here');
    this.addCustomPlToggle = document.getElementById('sp-add-custom-pl-toggle');
    this.customPlForm = document.getElementById('sp-custom-pl-form');
    this.customPlUrlInput = document.getElementById('sp-custom-pl-url');
    this.customPlNameInput = document.getElementById('sp-custom-pl-name');
    this.customPlCancelBtn = document.getElementById('sp-custom-pl-cancel');
    this.connectInlineBtn = document.getElementById('sp-connect-inline');
    this.connectQuickBtn = document.getElementById('sp-connect-quick');

    this._bindControls();
    this._listenPopupAuth();
    window.addEventListener('beforeunload', () => this._destroyWebPlayer());
    this.render();
  }

  _listenPopupAuth() {
    window.addEventListener('message', async (e) => {
      if (e.origin !== window.location.origin) return;
      if (e.data?.type === 'DAILY_HUB_SPOTIFY_AUTH_DONE') {
        this.tokenData = loadJSON(TOKEN_KEY, null);
        if (this.isConnected()) {
          this._destroyWebPlayer();
          await this.syncLive();
          this._startPolling();
          if (this.hasStreamingScope()) {
            this._initWebPlayer();
          }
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

  hasStreamingScope() {
    const scopeStr = this.tokenData?.scope || '';
    return scopeStr.split(/\s+/).includes('streaming');
  }

  hasLibraryScope() {
    const scopeStr = this.tokenData?.scope || '';
    return scopeStr.split(/\s+/).includes('user-library-read');
  }

  hasLibraryModifyScope() {
    const scopeStr = this.tokenData?.scope || '';
    return scopeStr.split(/\s+/).includes('user-library-modify');
  }

  needsScopeUpgrade() {
    return (
      this.isConnected() &&
      (!this.hasStreamingScope() || !this.hasLibraryScope() || !this.hasLibraryModifyScope())
    );
  }

  getStatusSummary() {
    if (!this.isConnected()) return 'Not connected (using Demo Player)';
    if (!this.hasStreamingScope()) {
      return 'Connected (remote only) — click Enable Audio to play in WrenDash & sync Liked Songs';
    }
    if (!this.hasLibraryScope() || !this.hasLibraryModifyScope()) {
      return 'Connected (browser player ready) — click Sync Liked to enable Liked Songs & heart button';
    }
    if (this.sdkStatus === 'premium_required') {
      return 'Connected — In-browser playback requires Spotify Premium (controlling external Spotify app)';
    }
    if (this.sdkReady) {
      return this.isLocalActive
        ? 'Connected — Playing directly in WrenDash'
        : 'Connected — WrenDash browser player ready';
    }
    if (this.sdkStatus === 'connecting') return 'Connected — Starting WrenDash browser player…';
    if (this.sdkStatus === 'error') {
      return `Connected (remote control) — Web player error: ${this.sdkError || 'unavailable'}`;
    }
    return 'Connected to Spotify Web API';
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
      if (this.hasStreamingScope()) {
        this._initWebPlayer();
      }
    }
    this.onAuthChange?.(this.isConnected());
    this.render();
  }

  _bindControls() {
    this.likeBtn?.addEventListener('click', () => this.toggleLikeCurrentTrack());
    this.playBtn?.addEventListener('click', () => this.togglePlayPause());
    this.nextBtn?.addEventListener('click', () => this.skipNext());
    this.prevBtn?.addEventListener('click', () => this.skipPrev());
    this.shuffleBtn?.addEventListener('click', () => this.toggleShuffle());

    this.volumeBtn?.addEventListener('click', () => this.toggleMute());
    this.volumeSlider?.addEventListener('input', (e) => {
      const pct = Number(e.target.value);
      this.setVolume(pct / 100);
    });

    this.deviceBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      const willOpen = this.deviceMenu?.classList.contains('hidden');
      this.playlistMenu?.classList.add('hidden');
      this.playlistBtn?.setAttribute('aria-expanded', 'false');
      this.deviceMenu?.classList.toggle('hidden', !willOpen);
      this.deviceBtn.setAttribute('aria-expanded', String(Boolean(willOpen)));
      if (willOpen) this.fetchDevices();
    });

    this.deviceRefreshBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.fetchDevices();
    });

    this.deviceList?.addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-device-id]');
      if (!btn) return;
      const dev = this._getMergedDevices().find((d) => d.id === btn.dataset.deviceId);
      this.deviceMenu?.classList.add('hidden');
      this.deviceBtn?.setAttribute('aria-expanded', 'false');
      if (dev) await this.selectDevice(dev);
    });

    this.playlistBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      const open = !this.playlistMenu.classList.contains('hidden');
      this.deviceMenu?.classList.add('hidden');
      this.deviceBtn?.setAttribute('aria-expanded', 'false');
      this.playlistMenu.classList.toggle('hidden', open);
      this.playlistBtn.setAttribute('aria-expanded', String(!open));
    });

    document.addEventListener('click', (e) => {
      if (!e.target.closest('.spotify-dropdown-wrap')) {
        this.playlistMenu?.classList.add('hidden');
        this.playlistBtn?.setAttribute('aria-expanded', 'false');
      }
      if (!e.target.closest('.spotify-device-wrap')) {
        this.deviceMenu?.classList.add('hidden');
        this.deviceBtn?.setAttribute('aria-expanded', 'false');
      }
    });

    this.transferHereBtn?.addEventListener('click', async () => {
      this.playlistMenu?.classList.add('hidden');
      this.playlistBtn?.setAttribute('aria-expanded', 'false');
      await this.transferToBrowser();
    });

    this.addCustomPlToggle?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.addCustomPlToggle.classList.add('hidden');
      this.customPlForm?.classList.remove('hidden');
      this.customPlUrlInput?.focus();
    });

    this.customPlCancelBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      this._resetCustomPlForm();
    });

    this.customPlForm?.addEventListener('submit', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this._handleAddCustomPlaylist();
    });

    this.playlistList?.addEventListener('click', async (e) => {
      const removeBtn = e.target.closest('button[data-remove-custom-id]');
      if (removeBtn) {
        e.stopPropagation();
        this.removeCustomPlaylist(removeBtn.dataset.removeCustomId);
        return;
      }
      const pinBtn = e.target.closest('button[data-pin-id]');
      if (pinBtn) {
        e.stopPropagation();
        this.togglePinPlaylist(pinBtn.dataset.pinId);
        return;
      }
      const item = e.target.closest('button[data-playlist-id]');
      if (!item) return;
      const pl = this._getAllDisplayPlaylists().find((p) => p.id === item.dataset.playlistId);
      this.playlistMenu?.classList.add('hidden');
      this.playlistBtn?.setAttribute('aria-expanded', 'false');
      if (pl) await this.selectPlaylist(pl);
    });

    this.connectInlineBtn?.addEventListener('click', () => {
      this.playlistMenu?.classList.add('hidden');
      if (this.isConnected() && !this.needsScopeUpgrade()) {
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
    this._destroyWebPlayer();
    this.tokenData = null;
    localStorage.removeItem(TOKEN_KEY);
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.playlists = DEMO_PLAYLISTS;
    this.hasLivePlaylists = false;
    this.likedSongsTotal = null;
    this.currentTrackId = null;
    this.currentTrackUri = null;
    this.currentTrackLiked = false;
    this._likedCache.clear();
    this.devices = [];
    this.activeDeviceId = null;
    this.activeDeviceName = '';
    this.activePlaylistId = DEMO_PLAYLISTS[0].id;
    this.demoTrackIdx = 0;
    this.isPlaying = false;
    this.hasRemotePlayback = false;
    this.trackTitle = DEMO_PLAYLISTS[0].tracks[0].title;
    this.trackArtist = DEMO_PLAYLISTS[0].tracks[0].artist;
    this.onAuthChange?.(false);
    this.render();
    showToast('Disconnected Spotify');
  }

  // --------------------------------------------------------------------------
  // Spotify Web Playback SDK (In-Browser Audio Streaming)
  // --------------------------------------------------------------------------

  _loadSdk() {
    if (window.Spotify?.Player) return Promise.resolve();
    if (this._sdkLoadPromise) return this._sdkLoadPromise;

    this._sdkLoadPromise = new Promise((resolve, reject) => {
      const prev = window.onSpotifyWebPlaybackSDKReady;
      window.onSpotifyWebPlaybackSDKReady = () => {
        try {
          prev?.();
        } catch {
          // ignore
        }
        resolve();
      };

      if (!document.querySelector(`script[src="${SDK_SCRIPT_URL}"]`)) {
        const script = document.createElement('script');
        script.src = SDK_SCRIPT_URL;
        script.async = true;
        script.onerror = () => {
          this._sdkLoadPromise = null;
          reject(new Error('Failed to load Spotify Web Playback SDK'));
        };
        document.head.appendChild(script);
      }
    });

    return this._sdkLoadPromise;
  }

  _resolveSdkWaiters(deviceId) {
    const waiters = this._sdkReadyWaiters.splice(0);
    waiters.forEach((fn) => fn(deviceId));
  }

  async _initWebPlayer() {
    if (this.player || this.sdkStatus === 'connecting' || !this.isConnected() || !this.hasStreamingScope()) {
      return;
    }

    this.sdkStatus = 'connecting';
    this.sdkError = null;
    this.onAuthChange?.(true);
    this.render();

    try {
      await this._loadSdk();
      if (!this.isConnected() || !this.hasStreamingScope()) return;

      const player = new window.Spotify.Player({
        name: 'WrenDash',
        getOAuthToken: async (cb) => {
          const token = await this._ensureFreshToken();
          if (token) cb(token);
        },
        volume: this.muted ? 0 : this.volume,
      });

      this.player = player;

      player.addListener('ready', ({ device_id }) => {
        this.deviceId = device_id;
        this.sdkReady = true;
        this.sdkStatus = 'ready';
        this.sdkError = null;
        this._resolveSdkWaiters(device_id);
        if (!this.isPlaying && !this.hasRemotePlayback) {
          this.trackTitle = 'WrenDash Player';
          this.trackArtist = 'Ready · Play in browser';
        }
        this.onAuthChange?.(true);
        this.render();
      });

      player.addListener('not_ready', ({ device_id }) => {
        if (this.deviceId === device_id) {
          this.sdkReady = false;
          this.isLocalActive = false;
          this.sdkStatus = 'offline';
          this.onAuthChange?.(true);
          this.render();
        }
      });

      player.addListener('player_state_changed', (state) => {
        if (!state) {
          this.isLocalActive = false;
          this._fetchPlaybackState();
          return;
        }
        this.isLocalActive = true;
        this.hasRemotePlayback = false;
        this.activeDeviceId = this.deviceId;
        this.activeDeviceName = 'WrenDash';
        this.isPlaying = !state.paused;
        this.shuffle = Boolean(state.shuffle);
        const track = state.track_window?.current_track;
        if (track) {
          this.trackTitle = track.name || 'Playing';
          this.trackArtist = (track.artists || []).map((a) => a.name).join(', ') || '';
          this._setCurrentTrack(track.id, track.uri);
        }
        if (state.context?.uri) {
          const matched = this._getAllDisplayPlaylists().find((p) => p.uri === state.context.uri);
          if (matched) this.activePlaylistId = matched.id;
        }
        this.onAuthChange?.(true);
        this.render();
      });

      player.addListener('initialization_error', ({ message }) => {
        console.warn('Spotify Web Playback init error:', message);
        this.sdkStatus = 'error';
        this.sdkError = message;
        this._resolveSdkWaiters(null);
        this.onAuthChange?.(true);
        this.render();
      });

      player.addListener('authentication_error', ({ message }) => {
        console.warn('Spotify Web Playback auth error:', message);
        this.sdkStatus = 'error';
        this.sdkError = message;
        this._resolveSdkWaiters(null);
        this.onAuthChange?.(true);
        this.render();
      });

      player.addListener('account_error', ({ message }) => {
        console.warn('Spotify Web Playback account error:', message);
        this.sdkStatus = 'premium_required';
        this.sdkError = message || 'Spotify Premium required';
        this._resolveSdkWaiters(null);
        this.onAuthChange?.(true);
        this.render();
      });

      player.addListener('playback_error', ({ message }) => {
        console.warn('Spotify Web Playback error:', message);
        showToast(`Spotify player: ${message}`);
      });

      const connected = await player.connect();
      if (!connected) {
        this.sdkStatus = 'error';
        this.sdkError = 'Could not connect browser player';
        this._resolveSdkWaiters(null);
        this.onAuthChange?.(true);
        this.render();
      }
    } catch (err) {
      console.warn('Spotify Web Playback SDK setup failed:', err.message);
      this.sdkStatus = 'error';
      this.sdkError = err.message;
      this._resolveSdkWaiters(null);
      this.onAuthChange?.(true);
      this.render();
    }
  }

  _destroyWebPlayer() {
    if (this.player) {
      try {
        this.player.disconnect();
      } catch {
        // ignore
      }
      this.player = null;
    }
    this.deviceId = null;
    this.sdkReady = false;
    this.isLocalActive = false;
    this.sdkStatus = 'idle';
    this.sdkError = null;
    this._resolveSdkWaiters(null);
  }

  _activateBrowserAudio() {
    // Must be called directly inside a user click gesture before async network awaits
    if (this.player?.activateElement) {
      try {
        this.player.activateElement();
      } catch {
        // ignore
      }
    }
  }

  async _ensureSdkDeviceId(timeoutMs = 4500) {
    if (this.sdkReady && this.deviceId) return this.deviceId;
    if (!this.isConnected() || !this.hasStreamingScope()) return null;
    if (this.sdkStatus === 'premium_required' || this.sdkStatus === 'error') return null;

    if (!this.player && this.sdkStatus !== 'connecting') {
      this._initWebPlayer();
    }

    return new Promise((resolve) => {
      let done = false;
      const finish = (id) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(id);
      };
      const timer = setTimeout(() => finish(this.sdkReady ? this.deviceId : null), timeoutMs);
      this._sdkReadyWaiters.push(finish);
    });
  }

  async _playOnDevice(deviceId, body = null) {
    const endpoint = `/me/player/play?device_id=${encodeURIComponent(deviceId)}`;
    const opts = {
      method: 'PUT',
      ...(body ? { body: JSON.stringify(body) } : {}),
    };

    try {
      await this._api(endpoint, opts);
      return;
    } catch (err) {
      // Newly registered SDK devices occasionally need an explicit transfer first
      if (err.status === 404) {
        await this._api('/me/player', {
          method: 'PUT',
          body: JSON.stringify({ device_ids: [deviceId], play: false }),
        });
        await waitMs(350);
        await this._api(endpoint, opts);
        return;
      }
      throw err;
    }
  }

  async transferToBrowser() {
    this._activateBrowserAudio();
    const deviceId = await this._ensureSdkDeviceId();
    if (!deviceId) {
      if (!this.hasStreamingScope()) {
        showToast("Click 'Enable Audio' in the Spotify bar to play directly in WrenDash.");
      } else if (this.sdkStatus === 'premium_required') {
        showToast('In-browser Spotify playback requires Spotify Premium.');
      } else {
        showToast('WrenDash browser player is not ready yet.');
      }
      return;
    }

    try {
      await this._api('/me/player', {
        method: 'PUT',
        body: JSON.stringify({ device_ids: [deviceId], play: true }),
      });
      this.isLocalActive = true;
      this.isPlaying = true;
      this.render();
      showToast('Switched playback to WrenDash');
    } catch (err) {
      showToast(`Spotify: ${err.message}`);
    }
  }

  // --------------------------------------------------------------------------
  // OAuth PKCE & Spotify Web API
  // --------------------------------------------------------------------------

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
      scope: json.scope || this.tokenData?.scope || '',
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

  _getAllDisplayPlaylists() {
    if (!this.isConnected()) return this.playlists;
    const seenIds = new Set(this.playlists.map((p) => p.id));
    const extras = this.customPlaylists
      .filter((c) => c?.id && c?.uri && !seenIds.has(c.id))
      .map((c) => ({ ...c, isCustom: true }));
    if (!extras.length) return this.playlists;
    // Place custom playlists right after Liked Songs (and before Spotify playlists)
    const [first, ...rest] = this.playlists;
    if (first?.isLikedSongs) return [first, ...extras, ...rest];
    return [...extras, ...this.playlists];
  }

  _resetCustomPlForm() {
    if (this.customPlUrlInput) this.customPlUrlInput.value = '';
    if (this.customPlNameInput) this.customPlNameInput.value = '';
    this.customPlForm?.classList.add('hidden');
    this.addCustomPlToggle?.classList.remove('hidden');
  }

  _handleAddCustomPlaylist() {
    const parsed = parseSpotifyPlaylistInput(this.customPlUrlInput?.value);
    if (!parsed) {
      showToast('Paste a valid Spotify playlist link (open.spotify.com/playlist/...) or URI.');
      return;
    }
    const name = (this.customPlNameInput?.value || '').trim() || 'Discover Weekly';
    const existingIdx = this.customPlaylists.findIndex((c) => c.id === parsed.id);
    if (existingIdx >= 0) {
      this.customPlaylists[existingIdx].name = name;
    } else {
      this.customPlaylists.push({ id: parsed.id, name, uri: parsed.uri, isCustom: true });
    }
    saveJSON(CUSTOM_PLAYLISTS_KEY, this.customPlaylists);
    this._resetCustomPlForm();
    this.render();
    showToast(`Added "${name}" to playlists`);
  }

  removeCustomPlaylist(playlistId) {
    this.customPlaylists = this.customPlaylists.filter((c) => c.id !== playlistId);
    saveJSON(CUSTOM_PLAYLISTS_KEY, this.customPlaylists);
    const pinIdx = this.pinnedIds.indexOf(playlistId);
    if (pinIdx >= 0) {
      this.pinnedIds.splice(pinIdx, 1);
      saveJSON(PINNED_KEY, this.pinnedIds);
    }
    this.render();
    showToast('Removed custom playlist');
  }

  togglePinPlaylist(playlistId) {
    if (!playlistId || playlistId === LIKED_SONGS_ID) return;
    const idx = this.pinnedIds.indexOf(playlistId);
    if (idx >= 0) {
      this.pinnedIds.splice(idx, 1);
    } else {
      this.pinnedIds.push(playlistId);
    }
    saveJSON(PINNED_KEY, this.pinnedIds);
    this.render();
  }

  _getSortedPlaylists() {
    const pinnedIndex = new Map(this.pinnedIds.map((id, idx) => [id, idx]));
    const liked = [];
    const pinned = [];
    const regular = [];

    for (const pl of this._getAllDisplayPlaylists()) {
      if (pl.isLikedSongs || pl.id === LIKED_SONGS_ID) {
        liked.push(pl);
      } else if (pinnedIndex.has(pl.id)) {
        pinned.push(pl);
      } else {
        regular.push(pl);
      }
    }

    pinned.sort((a, b) => pinnedIndex.get(a.id) - pinnedIndex.get(b.id));
    return { liked, pinned, regular, all: [...liked, ...pinned, ...regular] };
  }

  // --------------------------------------------------------------------------
  // Spotify Connect Device Picker
  // --------------------------------------------------------------------------

  _getMergedDevices() {
    const list = (this.devices || []).map((d) => ({
      ...d,
      isThisBrowser: Boolean(this.deviceId && d.id === this.deviceId),
    }));
    if (this.sdkReady && this.deviceId && !list.some((d) => d.id === this.deviceId)) {
      list.unshift({
        id: this.deviceId,
        name: 'WrenDash',
        type: 'Computer',
        is_active: this.isLocalActive,
        isThisBrowser: true,
      });
    }
    return list;
  }

  async fetchDevices() {
    if (!this.isConnected()) {
      this.devices = [];
      this._renderDeviceMenu();
      return;
    }
    this.devicesLoading = true;
    this._renderDeviceMenu();
    try {
      const data = await this._api('/me/player/devices');
      this.devices = (data?.devices || []).filter((d) => d && d.id);
    } catch (err) {
      console.warn('Spotify devices error:', err.message);
    } finally {
      this.devicesLoading = false;
      this._renderDeviceMenu();
    }
  }

  async selectDevice(device) {
    if (!device?.id) return;
    const isThisBrowser = Boolean(this.deviceId && device.id === this.deviceId);
    if (isThisBrowser) this._activateBrowserAudio();

    try {
      await this._api('/me/player', {
        method: 'PUT',
        body: JSON.stringify({ device_ids: [device.id], play: this.isPlaying }),
      });
      this.activeDeviceId = device.id;
      this.activeDeviceName = device.name;
      this.isLocalActive = isThisBrowser;
      this.hasRemotePlayback = !isThisBrowser;
      this.devices = this.devices.map((d) => ({ ...d, is_active: d.id === device.id }));
      this.render();
      showToast(`Switched playback to ${isThisBrowser ? 'WrenDash (this browser)' : device.name}`);
      setTimeout(() => this._fetchPlaybackState(), 650);
    } catch (err) {
      showToast(`Spotify: ${err.message}`);
    }
  }

  _renderDeviceMenu() {
    if (!this.deviceList) return;
    if (!this.isConnected()) {
      this.deviceList.innerHTML =
        '<div class="sp-device-empty">Connect Spotify to switch playback between this browser, your phone, desktop app, or speakers.</div>';
      return;
    }
    if (this.devicesLoading && !this._getMergedDevices().length) {
      this.deviceList.innerHTML = '<div class="sp-device-empty">Looking for Spotify devices…</div>';
      return;
    }

    const merged = this._getMergedDevices();
    if (!merged.length) {
      this.deviceList.innerHTML =
        '<div class="sp-device-empty">No Spotify devices found.<br/>Open Spotify on your phone/PC or click Enable Audio for browser playback.</div>';
      return;
    }

    const active = merged.filter((d) => d.is_active || (this.activeDeviceId && d.id === this.activeDeviceId));
    const activeIds = new Set(active.map((d) => d.id));
    const others = merged.filter((d) => !activeIds.has(d.id));

    const renderDev = (d, isActive) => {
      const restricted = Boolean(d.is_restricted);
      const sub = d.isThisBrowser
        ? isActive
          ? 'Playing in this browser'
          : 'This web browser'
        : restricted
          ? `${d.type || 'Device'} · Restricted by Spotify API`
          : isActive
            ? `Listening on · ${d.type || 'Device'}`
            : d.type || 'Spotify Connect';
      return `
        <button type="button" class="sp-device-item ${isActive ? 'active' : ''}" data-device-id="${escapeHtml(
          d.id
        )}" role="menuitem" ${restricted ? 'disabled' : ''}>
          ${deviceIconSvg(d.type, d.isThisBrowser)}
          <span class="sp-device-info">
            <span class="sp-device-name">${escapeHtml(d.isThisBrowser ? 'WrenDash' : d.name)}</span>
            <span class="sp-device-sub">${escapeHtml(sub)}</span>
          </span>
        </button>
      `;
    };

    const parts = [];
    if (active.length) {
      parts.push('<div class="sp-device-section-label">Current device</div>');
      parts.push(active.map((d) => renderDev(d, true)).join(''));
    }
    if (others.length) {
      parts.push(
        `<div class="sp-device-section-label">${active.length ? 'Select another device' : 'Available devices'}</div>`
      );
      parts.push(others.map((d) => renderDev(d, false)).join(''));
    }
    parts.push(
      '<div class="sp-device-empty">Missing a Sonos/SYMFONISK or Cast speaker? Spotify’s Web API hides local-network speakers until active in the <a href="https://open.spotify.com" target="_blank" rel="noopener noreferrer" class="btn-link">Spotify app</a>.</div>'
    );
    this.deviceList.innerHTML = parts.join('');
  }

  // --------------------------------------------------------------------------
  // Current Track Like / Unlike
  // --------------------------------------------------------------------------

  _setCurrentTrack(trackId, trackUri) {
    const uri =
      typeof trackUri === 'string' && trackUri.startsWith('spotify:track:')
        ? trackUri
        : trackId
          ? `spotify:track:${trackId}`
          : null;
    const id = trackId || (uri ? uri.split(':')[2] : null);

    if (uri === this.currentTrackUri) return;
    this.currentTrackId = id;
    this.currentTrackUri = uri;

    if (!uri) {
      this.currentTrackLiked = false;
      return;
    }

    if (this._likedCache.has(uri)) {
      this.currentTrackLiked = this._likedCache.get(uri);
    } else {
      this.currentTrackLiked = false;
      this._syncCurrentTrackLiked(id, uri);
    }
  }

  async _syncCurrentTrackLiked(trackId, trackUri) {
    if (!this.isConnected() || !this.hasLibraryScope() || !trackUri) return;
    try {
      let res = null;
      try {
        res = await this._api(`/me/library/contains?uris=${encodeURIComponent(trackUri)}`);
      } catch (err) {
        if ((err.status === 404 || err.status === 400) && trackId) {
          res = await this._api(`/me/tracks/contains?ids=${encodeURIComponent(trackId)}`);
        } else {
          throw err;
        }
      }
      const liked = Boolean(Array.isArray(res) ? res[0] : false);
      this._likedCache.set(trackUri, liked);
      if (this.currentTrackUri === trackUri) {
        this.currentTrackLiked = liked;
        this.render();
      }
    } catch (err) {
      console.warn('Spotify like-check error:', err.message);
    }
  }

  async toggleLikeCurrentTrack() {
    if (!this.isConnected()) {
      const key = `${this.trackTitle}::${this.trackArtist}`;
      if (this._demoLikedKeys.has(key)) {
        this._demoLikedKeys.delete(key);
        showToast('Removed from Liked Songs (Demo)');
      } else {
        this._demoLikedKeys.add(key);
        showToast('Added to Liked Songs (Demo)');
      }
      this.render();
      return;
    }

    if (!this.currentTrackUri) {
      showToast('No track playing right now.');
      return;
    }
    if (!this.hasLibraryModifyScope()) {
      showToast("Click 'Sync Liked' (or 'Enable Audio') in the Spotify bar to allow liking tracks.");
      return;
    }

    const trackId = this.currentTrackId;
    const trackUri = this.currentTrackUri;
    const nextLiked = !this.currentTrackLiked;
    const method = nextLiked ? 'PUT' : 'DELETE';

    // Optimistic UI update
    this.currentTrackLiked = nextLiked;
    this._likedCache.set(trackUri, nextLiked);
    this.render();

    try {
      try {
        await this._api(`/me/library?uris=${encodeURIComponent(trackUri)}`, { method });
      } catch (err) {
        if ((err.status === 404 || err.status === 400) && trackId) {
          await this._api(`/me/tracks?ids=${encodeURIComponent(trackId)}`, { method });
        } else {
          throw err;
        }
      }

      if (typeof this.likedSongsTotal === 'number') {
        this.likedSongsTotal = Math.max(0, this.likedSongsTotal + (nextLiked ? 1 : -1));
        const likedEntry = this.playlists.find((p) => p.id === LIKED_SONGS_ID);
        if (likedEntry) likedEntry.trackCount = this.likedSongsTotal;
      }
      this.render();
      showToast(nextLiked ? 'Added to Liked Songs' : 'Removed from Liked Songs');
    } catch (err) {
      // Revert optimistic update
      this.currentTrackLiked = !nextLiked;
      this._likedCache.set(trackUri, !nextLiked);
      this.render();
      showToast(`Spotify: ${err.message}`);
    }
  }

  async _fetchPlaylists() {
    try {
      const [firstPage, savedMeta] = await Promise.all([
        this._api('/me/playlists?limit=50'),
        this.hasLibraryScope()
          ? this._api('/me/tracks?limit=1').catch(() => null)
          : Promise.resolve(null),
      ]);

      let rawItems = (firstPage?.items || []).filter(Boolean);
      if (firstPage?.next && rawItems.length === 50) {
        try {
          const secondPage = await this._api('/me/playlists?limit=50&offset=50');
          rawItems = rawItems.concat((secondPage?.items || []).filter(Boolean));
        } catch {
          // Keep first 50 playlists if second page fails
        }
      }

      const items = rawItems.map((p) => ({
        id: p.id,
        name: p.name,
        uri: p.uri,
        trackCount: p.tracks?.total ?? p.items?.total ?? 0,
      }));

      this.likedSongsTotal = typeof savedMeta?.total === 'number' ? savedMeta.total : null;
      const likedEntry = {
        id: LIKED_SONGS_ID,
        isLikedSongs: true,
        name: 'Liked Songs',
        uri: null,
        trackCount: this.likedSongsTotal,
      };

      this.playlists = [likedEntry, ...items];
      this.hasLivePlaylists = true;

      const sorted = this._getSortedPlaylists().all;
      if (!sorted.some((p) => p.id === this.activePlaylistId)) {
        this.activePlaylistId = sorted[0]?.id || LIKED_SONGS_ID;
      }
      this.render();
    } catch (err) {
      console.warn('Spotify playlists error:', err.message);
    }
  }

  async _playLikedSongs(deviceId) {
    if (!this.hasLibraryScope()) {
      showToast("Click 'Sync Liked' (or 'Enable Audio') in the Spotify bar to allow Liked Songs.");
      return false;
    }

    const first = await this._api('/me/tracks?limit=50&offset=0');
    const total = Number(first?.total || 0);
    this.likedSongsTotal = total;
    const likedEntry = this.playlists.find((p) => p.id === LIKED_SONGS_ID);
    if (likedEntry) likedEntry.trackCount = total;

    if (!total) {
      showToast('Your Liked Songs library is empty.');
      return false;
    }

    let uris = [];
    if (this.shuffle && total > 100) {
      const maxOffset = Math.max(0, total - 50);
      const offsetA = Math.floor(Math.random() * (maxOffset + 1));
      let offsetB = Math.floor(Math.random() * (maxOffset + 1));
      if (Math.abs(offsetB - offsetA) < 50 && maxOffset >= 50) {
        offsetB = (offsetA + 50) % (maxOffset + 1);
      }
      const [pageA, pageB] = await Promise.all([
        this._api(`/me/tracks?limit=50&offset=${offsetA}`),
        this._api(`/me/tracks?limit=50&offset=${offsetB}`).catch(() => null),
      ]);
      const combined = [...(pageA?.items || []), ...(pageB?.items || [])];
      uris = Array.from(
        new Set(combined.map((it) => it?.track?.uri).filter((u) => typeof u === 'string' && u.startsWith('spotify:track:')))
      );
      uris = shuffleArray(uris).slice(0, 100);
    } else {
      let combined = [...(first?.items || [])];
      if (total > 50) {
        try {
          const second = await this._api('/me/tracks?limit=50&offset=50');
          combined = combined.concat(second?.items || []);
        } catch {
          // Keep first 50 liked songs
        }
      }
      uris = Array.from(
        new Set(combined.map((it) => it?.track?.uri).filter((u) => typeof u === 'string' && u.startsWith('spotify:track:')))
      );
      if (this.shuffle) uris = shuffleArray(uris);
      uris = uris.slice(0, 100);
    }

    if (!uris.length) {
      showToast('No playable tracks found in Liked Songs.');
      return false;
    }

    if (deviceId) {
      await this._playOnDevice(deviceId, { uris });
    } else {
      await this._api('/me/player/play', {
        method: 'PUT',
        body: JSON.stringify({ uris }),
      });
    }
    return true;
  }

  async _fetchPlaybackState() {
    try {
      const state = await this._api('/me/player');
      if (!state) {
        if (this.isLocalActive) return;
        this.hasRemotePlayback = false;
        this.isPlaying = false;
        if (this.sdkReady) {
          this.trackTitle = 'WrenDash Player';
          this.trackArtist = 'Ready · Play in browser';
        } else if (this.sdkStatus === 'connecting') {
          this.trackTitle = 'WrenDash Player';
          this.trackArtist = 'Starting web player…';
        } else if (this.sdkStatus === 'premium_required') {
          this.trackTitle = 'No active device';
          this.trackArtist = 'Web playback needs Premium';
        } else if (this.isConnected() && !this.hasStreamingScope()) {
          this.trackTitle = 'Enable browser audio';
          this.trackArtist = 'Click Enable Audio →';
        } else {
          this.trackTitle = 'No active device';
          this.trackArtist = 'Open Spotify app to play';
        }
        this.render();
        return;
      }

      const activeOnThisBrowser = Boolean(this.deviceId && state.device?.id === this.deviceId);
      this.isLocalActive = activeOnThisBrowser;
      this.hasRemotePlayback = !activeOnThisBrowser && Boolean(state.item || state.device?.id);
      this.activeDeviceId = state.device?.id || null;
      this.activeDeviceName = state.device?.name || '';
      this.isPlaying = Boolean(state.is_playing);
      this.shuffle = Boolean(state.shuffle_state);
      if (state.item) {
        this.trackTitle = state.item.name || 'Playing';
        this.trackArtist = (state.item.artists || []).map((a) => a.name).join(', ') || '';
        this._setCurrentTrack(state.item.id, state.item.uri);
      }
      if (state.context?.uri) {
        const matched = this._getAllDisplayPlaylists().find((p) => p.uri === state.context.uri);
        if (matched) this.activePlaylistId = matched.id;
      }
      this.onAuthChange?.(true);
      this.render();
    } catch (err) {
      console.warn('Spotify player state error:', err.message);
    }
  }

  // --------------------------------------------------------------------------
  // Playback & Volume Controls
  // --------------------------------------------------------------------------

  setVolume(vol) {
    const next = clampVolume(vol);
    this.volume = next;
    this.muted = next === 0;
    if (next > 0) this.lastNonZeroVolume = next;
    saveJSON(VOLUME_KEY, this.volume);

    if (this.player && this.sdkReady) {
      this.player.setVolume(next).catch(() => {});
    } else if (this.isConnected() && this.hasRemotePlayback) {
      clearTimeout(this.remoteVolTimer);
      this.remoteVolTimer = setTimeout(() => {
        const pct = Math.round(this.volume * 100);
        this._api(`/me/player/volume?volume_percent=${pct}`, { method: 'PUT' }).catch(() => {});
      }, 250);
    }
    this.render();
  }

  toggleMute() {
    if (this.muted || this.volume === 0) {
      this.setVolume(this.lastNonZeroVolume || 0.7);
    } else {
      this.lastNonZeroVolume = this.volume;
      this.setVolume(0);
    }
  }

  async togglePlayPause() {
    if (!this.isConnected()) {
      this.isPlaying = !this.isPlaying;
      this.render();
      return;
    }

    this._activateBrowserAudio();

    try {
      // 1. If WrenDash browser player already has a track loaded, toggle instantly via SDK
      if (this.player && this.sdkReady) {
        const localState = await this.player.getCurrentState();
        if (localState?.track_window?.current_track) {
          await this.player.togglePlay();
          return;
        }
      }

      // 2. If another Spotify device is currently playing and user clicks Pause, pause it
      if (this.isPlaying) {
        await this._api('/me/player/pause', { method: 'PUT' });
        this.isPlaying = false;
        this.render();
        setTimeout(() => this._fetchPlaybackState(), 500);
        return;
      }

      // 3. Starting playback: play directly through WrenDash browser player whenever available
      const deviceId = await this._ensureSdkDeviceId();
      if (deviceId) {
        if (this.hasRemotePlayback) {
          await this._api('/me/player', {
            method: 'PUT',
            body: JSON.stringify({ device_ids: [deviceId], play: true }),
          });
        } else {
          if (!this.hasLivePlaylists) await this._fetchPlaylists();
          const sorted = this._getSortedPlaylists().all;
          const pl = this.hasLivePlaylists
            ? sorted.find((p) => p.id === this.activePlaylistId) || sorted[0]
            : null;
          if (pl?.isLikedSongs) {
            const started = await this._playLikedSongs(deviceId);
            if (!started) return;
          } else if (pl?.uri) {
            await this._playOnDevice(deviceId, { context_uri: pl.uri });
          } else {
            await this._playOnDevice(deviceId);
          }
        }
        this.isLocalActive = true;
        this.isPlaying = true;
        this.render();
        setTimeout(() => this._fetchPlaybackState(), 800);
        return;
      }

      // 4. Fallback to external Spotify Connect device
      await this._api('/me/player/play', { method: 'PUT' });
      this.isPlaying = true;
      this.render();
      setTimeout(() => this._fetchPlaybackState(), 500);
    } catch (err) {
      if (err.status === 404 && !this.hasStreamingScope()) {
        showToast("Click 'Enable Audio' in the Spotify bar to play directly in WrenDash.");
      } else {
        showToast(`Spotify: ${err.message}`);
      }
    }
  }

  async skipNext() {
    if (!this.isConnected()) {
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
      return;
    }

    this._activateBrowserAudio();
    try {
      if (this.isLocalActive && this.player && this.sdkReady) {
        await this.player.nextTrack();
        return;
      }
      const qs = this.deviceId && this.sdkReady && !this.hasRemotePlayback
        ? `?device_id=${encodeURIComponent(this.deviceId)}`
        : '';
      await this._api(`/me/player/next${qs}`, { method: 'POST' });
      setTimeout(() => this._fetchPlaybackState(), 500);
    } catch (err) {
      showToast(`Spotify: ${err.message}`);
    }
  }

  async skipPrev() {
    if (!this.isConnected()) {
      const pl = this.playlists.find((p) => p.id === this.activePlaylistId) || DEMO_PLAYLISTS[0];
      const tracks = pl.tracks || [];
      if (!tracks.length) return;
      this.demoTrackIdx = (this.demoTrackIdx - 1 + tracks.length) % tracks.length;
      this.trackTitle = tracks[this.demoTrackIdx].title;
      this.trackArtist = tracks[this.demoTrackIdx].artist;
      this.isPlaying = true;
      this.render();
      return;
    }

    this._activateBrowserAudio();
    try {
      if (this.isLocalActive && this.player && this.sdkReady) {
        await this.player.previousTrack();
        return;
      }
      const qs = this.deviceId && this.sdkReady && !this.hasRemotePlayback
        ? `?device_id=${encodeURIComponent(this.deviceId)}`
        : '';
      await this._api(`/me/player/previous${qs}`, { method: 'POST' });
      setTimeout(() => this._fetchPlaybackState(), 500);
    } catch (err) {
      showToast(`Spotify: ${err.message}`);
    }
  }

  async toggleShuffle() {
    const next = !this.shuffle;
    if (this.isConnected()) {
      try {
        const qs = this.deviceId && this.sdkReady && (this.isLocalActive || !this.hasRemotePlayback)
          ? `&device_id=${encodeURIComponent(this.deviceId)}`
          : '';
        await this._api(`/me/player/shuffle?state=${next}${qs}`, { method: 'PUT' });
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

    if (!this.isConnected()) {
      this.demoTrackIdx = 0;
      const first = playlist.tracks?.[0];
      if (first) {
        this.trackTitle = first.title;
        this.trackArtist = first.artist;
      }
      this.isPlaying = true;
      this.render();
      showToast(`Switched playlist to "${playlist.name}" (Demo)`);
      return;
    }

    this._activateBrowserAudio();
    try {
      const deviceId = await this._ensureSdkDeviceId();
      if (playlist.isLikedSongs) {
        const started = await this._playLikedSongs(deviceId);
        if (!started) return;
        if (deviceId) this.isLocalActive = true;
        this.isPlaying = true;
        this.render();
        showToast(deviceId ? 'Playing "Liked Songs" in WrenDash' : 'Playing "Liked Songs"');
        setTimeout(() => this._fetchPlaybackState(), 800);
        return;
      }

      if (deviceId) {
        await this._playOnDevice(deviceId, { context_uri: playlist.uri });
        this.isLocalActive = true;
        this.isPlaying = true;
        this.render();
        showToast(`Playing "${playlist.name}" in WrenDash`);
        setTimeout(() => this._fetchPlaybackState(), 800);
        return;
      }

      await this._api('/me/player/play', {
        method: 'PUT',
        body: JSON.stringify({ context_uri: playlist.uri }),
      });
      this.isPlaying = true;
      this.render();
      showToast(`Playing "${playlist.name}"`);
      setTimeout(() => this._fetchPlaybackState(), 600);
    } catch (err) {
      if (err.status === 404 && !this.hasStreamingScope()) {
        showToast("Click 'Enable Audio' in the Spotify bar to play directly in WrenDash.");
      } else {
        showToast(`Spotify: ${err.message}`);
      }
    }
  }

  render() {
    if (this.titleEl) this.titleEl.textContent = this.trackTitle;
    if (this.artistEl) {
      this.artistEl.textContent = this.isConnected() ? this.trackArtist : `${this.trackArtist} · Demo`;
    }
    this.dotEl?.classList.toggle('playing', this.isPlaying);
    if (this.dotEl) {
      this.dotEl.title = this.getStatusSummary();
    }
    this.iconPlay?.classList.toggle('hidden', this.isPlaying);
    this.iconPause?.classList.toggle('hidden', !this.isPlaying);

    if (this.likeBtn) {
      const demoLiked = this._demoLikedKeys.has(`${this.trackTitle}::${this.trackArtist}`);
      const isLiked = this.isConnected() ? this.currentTrackLiked : demoLiked;
      const canLike = !this.isConnected() || Boolean(this.currentTrackUri);
      this.likeBtn.disabled = !canLike;
      this.likeBtn.classList.toggle('liked', Boolean(isLiked && canLike));
      this.likeBtn.setAttribute('aria-pressed', String(Boolean(isLiked && canLike)));
      this.likeBtn.title = !canLike
        ? 'Play a track to like it'
        : isLiked
          ? 'Remove from Liked Songs'
          : 'Save to Liked Songs';
      this.iconLikeOff?.classList.toggle('hidden', Boolean(isLiked && canLike));
      this.iconLikeOn?.classList.toggle('hidden', !Boolean(isLiked && canLike));
    }

    if (this.deviceBtn) {
      const remoteActive = this.isConnected() && this.hasRemotePlayback && !this.isLocalActive;
      this.deviceBtn.classList.toggle('remote-active', remoteActive);
      this.deviceBtn.title = this.isLocalActive
        ? 'Playing in WrenDash · Click to switch device'
        : this.activeDeviceName
          ? `Playing on ${this.activeDeviceName} · Click to switch device`
          : 'Connect to a device';
    }
    if (this.deviceMenu && !this.deviceMenu.classList.contains('hidden')) {
      this._renderDeviceMenu();
    }

    if (this.shuffleBtn) {
      this.shuffleBtn.classList.toggle('active', this.shuffle);
      this.shuffleBtn.setAttribute('aria-pressed', String(this.shuffle));
      this.shuffleBtn.title = `Shuffle: ${this.shuffle ? 'ON' : 'OFF'}`;
    }

    const isMuted = this.muted || this.volume === 0;
    this.iconVolOn?.classList.toggle('hidden', isMuted);
    this.iconVolOff?.classList.toggle('hidden', !isMuted);
    if (this.volumeSlider) {
      const pct = String(Math.round(this.volume * 100));
      if (this.volumeSlider.value !== pct) this.volumeSlider.value = pct;
    }

    const activePl = this._getAllDisplayPlaylists().find((p) => p.id === this.activePlaylistId);
    if (this.playlistLabel) {
      this.playlistLabel.textContent = activePl ? activePl.name : 'Playlists';
    }

    const connected = this.isConnected();
    const needsUpgrade = this.needsScopeUpgrade();
    const missingStreaming = connected && !this.hasStreamingScope();

    if (this.connectInlineBtn) {
      this.connectInlineBtn.textContent = !connected
        ? 'Connect Spotify'
        : missingStreaming
          ? 'Enable Browser Audio'
          : needsUpgrade
            ? 'Sync Liked Songs'
            : 'Disconnect';
    }
    if (this.connectQuickBtn) {
      this.connectQuickBtn.classList.toggle('hidden', connected && !needsUpgrade);
      this.connectQuickBtn.textContent = !connected
        ? 'Connect'
        : missingStreaming
          ? 'Enable Audio'
          : 'Sync Liked';
      this.connectQuickBtn.title = !connected
        ? 'Click to log in to your Spotify account'
        : missingStreaming
          ? 'Reconnect Spotify once to play music in WrenDash and load Liked Songs'
          : 'Reconnect Spotify once to grant Liked Songs access';
    }

    if (this.transferHereBtn) {
      const showTransfer = connected && this.sdkReady && !this.isLocalActive && this.hasRemotePlayback;
      this.transferHereBtn.classList.toggle('hidden', !showTransfer);
    }

    if (this.playlistList) {
      const { liked, pinned, regular } = this._getSortedPlaylists();
      const pinnedSet = new Set(this.pinnedIds);
      const heartSvg =
        '<svg class="sp-liked-heart" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>';
      const pinSvg =
        '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>';

      const renderRow = (p) => {
        const isLiked = Boolean(p.isLikedSongs || p.id === LIKED_SONGS_ID);
        const isPinned = pinnedSet.has(p.id);
        const isActive = p.id === this.activePlaylistId;
        const countLabel =
          typeof p.trackCount === 'number'
            ? `${p.trackCount} tracks`
            : isLiked && !this.hasLibraryScope()
              ? 'Reconnect'
              : p.isCustom
                ? 'Link'
                : '';
        return `
          <div class="sp-pl-row">
            <button type="button" class="dropdown-item sp-pl-select ${isActive ? 'active' : ''}" data-playlist-id="${escapeHtml(
              p.id
            )}" role="option" aria-selected="${isActive}">
              <span class="sp-pl-name">${isLiked ? heartSvg : ''}<span>${escapeHtml(p.name)}</span></span>
              <small>${escapeHtml(countLabel)}</small>
            </button>
            ${
              p.isCustom
                ? `<button type="button" class="sp-remove-custom-btn" data-remove-custom-id="${escapeHtml(
                    p.id
                  )}" title="Remove custom playlist" aria-label="Remove ${escapeHtml(p.name)}">&times;</button>`
                : ''
            }
            ${
              isLiked
                ? ''
                : `<button type="button" class="sp-pin-btn ${isPinned ? 'pinned' : ''}" data-pin-id="${escapeHtml(
                    p.id
                  )}" title="${isPinned ? 'Unpin playlist' : 'Pin playlist to top'}" aria-label="${
                    isPinned ? 'Unpin' : 'Pin'
                  } ${escapeHtml(p.name)}" aria-pressed="${isPinned}">${pinSvg}</button>`
            }
          </div>
        `;
      };

      const topGroup = [...liked, ...pinned];
      const parts = [];
      if (topGroup.length) parts.push(topGroup.map(renderRow).join(''));
      if (topGroup.length && regular.length) parts.push('<div class="sp-pl-divider" role="separator"></div>');
      if (regular.length) parts.push(regular.map(renderRow).join(''));
      this.playlistList.innerHTML = parts.join('');
    }
  }
}
