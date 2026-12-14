# Daily Hub — Google Calendar-Style Workspace (GitHub Pages)

A single-tab daily workspace built for **GitHub Pages** (zero build step, zero backend server, no other tabs needed):

- **Full Google Calendar (Main View)** — Day, Week, Month, and Schedule views, live current-time line, tasks on calendar, clickable slots + **+ Create** (`n`) to add Events or Tasks, and event detail/delete modal.
- **Right Side Panel — Google Tasks (top) & Google Keep (bottom)** — Just like Google Calendar's right companion sidebar:
  - **Google Tasks** with list selector, inline `+ Add a task` (with optional date synced onto the calendar), and completion checkboxes.
  - **Google Keep** right below Tasks with a "Take a note…" composer (text or checklist + color dots), interactive checkboxes, Keep API + background extension fallback + local mode.
- **Bottom Wide Window — Authentic Gmail** — Laid out like Gmail with the **4 category tabs (Primary, Promotions, Social, Updates)**, Inbox / Starred / Sent / All Mail views, star / archive / delete / mark-read row hover actions, inline message reader, and **Compose / Reply** modal.
- **Top-Right Spotify Mini-Controller** — Shuffle on/off, Previous, Play/Pause, Skip Next, and Playlist Dropdown powered by client-side **Spotify OAuth PKCE** (with interactive demo playback).
- **One Single Google Login** — Click **Sign in with Google** once to load Calendar, Tasks, Keep, and Gmail all together (with automatic fallback if Google restricts the Keep API scope on a personal account).

---

## 1. Deploy to GitHub Pages (2 minutes)

```bash
cd daily-dashboard
git init
git add .
git commit -m "Initial Daily Hub workspace"
git branch -M main
git remote add origin https://github.com/<your-username>/daily-dashboard.git
git push -u origin main
```

In your GitHub repo: **Settings → Pages → Build and deployment → Branch: `main` / `/ (root)`**.

---

## 2. One-Time Owner Setup (`js/config.js`) — So Users Never Paste Keys

Google and Spotify require every website to identify itself with a **public OAuth Client ID** registered for your GitHub Pages domain (no Client Secret is needed or used). Put your two public IDs into **`js/config.js` once** before pushing to GitHub Pages — after that, anyone visiting your site just clicks **Sign in with Google** (account chooser popup) or **Connect** on Spotify (login tab → click Agree → automatically returns logged in).

### Google Client ID
1. Open [Google Cloud Console](https://console.cloud.google.com/) and create a free project.
2. Under **APIs & Services → Library**, enable:
   - **Google Calendar API**
   - **Google Tasks API**
   - **Gmail API**
   - **Google Keep API** *(optional)*
3. Under **Google Auth Platform → Audience** (OAuth consent screen):
   - For personal/friends use: keep status in **Testing** and add your email(s) under **Test users** (instant, no review).
   - For public use by anyone: publish the app and complete Google's verification.
4. Create an **OAuth Client ID** of type **Web application** and add **Authorized JavaScript origins**:
   - `https://<your-username>.github.io`
   - `http://127.0.0.1:8765` *(for local preview)*
5. Paste the Client ID into `GOOGLE_CLIENT_ID` in **`js/config.js`**.

---

### Spotify Client ID (PKCE — No Secret)
1. Open [Spotify Developer Dashboard](https://developer.spotify.com/dashboard) and click **Create app**.
2. Add your exact dashboard URL as a **Redirect URI** (e.g. `https://<your-username>.github.io/daily-dashboard/` and `http://127.0.0.1:8765/`).
3. Paste the public **Client ID** into `SPOTIFY_CLIENT_ID` in **`js/config.js`**.
   - Clicking **Connect** in the top-right Spotify bar opens Spotify's login tab; once the user clicks **Agree**, the tab closes and the dashboard connects automatically.
   - *Note:* Live playback commands (`play/pause/skip/shuffle/switch playlist`) via Spotify's Web API require Spotify Premium and an active Spotify device.

---

## 4. Optional: Background Keep Companion Extension

If Google restricts `keep.googleapis.com/v1/notes` on a personal `@gmail.com` account:
1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select `daily-dashboard/extension`.
3. Switch the Keep window to the **Extension** tab — it syncs Keep in the background without keeping a Keep tab open.

---

## Local Preview

```bash
cd daily-dashboard
python3 -m http.server 8765 --bind 127.0.0.1
```
Then open `http://127.0.0.1:8765/`.
