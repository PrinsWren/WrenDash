// ==========================================================================
// WrenDash — Site Owner OAuth Configuration (Public Client IDs Only)
// ==========================================================================
// Set these ONCE before pushing to GitHub Pages so visitors never have to
// paste any keys — they just click "Sign in with Google" or "Connect Spotify".
//
// Note: OAuth Client IDs (unlike Client Secrets) are public by design in
// browser SPAs / PKCE flows and are safe to commit to GitHub Pages.

export const APP_CONFIG = {
  // Google Cloud Console -> Web application OAuth 2.0 Client ID
  // Authorized JS origins: https://dash.wren.be (and https://prinswren.github.io)
  GOOGLE_CLIENT_ID: '283947203824-ftip6e6nm2sbaj1unfi321dsgrbd40io.apps.googleusercontent.com',

  // Spotify Developer Dashboard -> App Client ID (uses OAuth 2.0 PKCE, no secret)
  // Redirect URI: https://dash.wren.be/
  SPOTIFY_CLIENT_ID: '6f107c3cbb8c46a88b758741abfe6da3',
};
