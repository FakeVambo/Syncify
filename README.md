# Syncify

A lightweight, production-ready Node.js CLI for migrating Spotify playlists to YouTube.

## Features

- **Full playlist pagination** — fetches all tracks across multi-page Spotify playlists and skips local or unavailable tracks cleanly.
- **Duplicate detection** — loads existing videos from the target YouTube playlist once per run and skips both existing and in-run duplicates.
- **Automatic OAuth2 token management** — authenticates locally via an ephemeral loopback callback server with CSRF `state` verification and refreshes expired access tokens automatically.
- **Resilient API handling** — retries transient `429` (respecting `Retry-After`) and `5xx` errors with exponential backoff, and fails fast with a partial summary if YouTube's daily API quota is exhausted.
- **Flexible CLI workflow** — supports dry runs, custom playlist names, privacy levels (`private`, `unlisted`, `public`), track limits, and Spotify URLs, URIs, or raw playlist IDs.

## Prerequisites

- **Node.js** `>= 18.0.0`
- A **Spotify Developer** application ([Spotify Developer Dashboard](https://developer.spotify.com/dashboard))
- A **Google Cloud** project with **YouTube Data API v3** enabled and OAuth 2.0 credentials ([Google Cloud Console](https://console.cloud.google.com/))

## Installation

```bash
git clone https://github.com/FakeVambo/Syncify.git
cd Syncify
npm install
```

Optional: link the binary globally so you can invoke `syncify` from anywhere:

```bash
npm link
```

## Configuration & Tokens

### What You Add Manually vs. What Syncify Generates

| Item | Managed By | Purpose |
| --- | --- | --- |
| `.env` (`*_CLIENT_ID`, `*_CLIENT_SECRET`) | **You** (one-time setup) | Your Spotify and Google Cloud OAuth app credentials |
| `spotify_tokens.json`, `yt_tokens.json` | **Syncify** (auto-generated) | User access & refresh tokens saved automatically when you run `syncify auth` |

You **never** need to create or edit `spotify_tokens.json` or `yt_tokens.json` manually. Syncify creates them on login, updates them automatically when tokens refresh, and removes them if you run `syncify auth logout`. Both files are gitignored and written with `0600` permissions on POSIX systems.

### 1. Create `.env`

```bash
cp .env.example .env
```

### 2. Get Spotify Credentials

1. Open the [Spotify Developer Dashboard](https://developer.spotify.com/dashboard) and click **Create app**.
2. Under **Redirect URIs**, add `http://127.0.0.1:8888/callback` and save.
3. Copy the **Client ID** and **Client Secret** into `.env`:

   ```env
   SPOTIFY_CLIENT_ID=your_spotify_client_id
   SPOTIFY_CLIENT_SECRET=your_spotify_client_secret
   SPOTIFY_REDIRECT_URI=http://127.0.0.1:8888/callback
   ```

### 3. Get YouTube Credentials

1. Open the [Google Cloud Console](https://console.cloud.google.com/) and create or select a project.
2. Enable **YouTube Data API v3** under **APIs & Services > Library**.
3. Configure the **OAuth consent screen** (for personal use in Testing mode, add your Google account under **Test users**).
4. Under **APIs & Services > Credentials**, create an **OAuth client ID** (Application type: **Web application** or **Desktop app**) with `http://127.0.0.1:8888/callback` in **Authorized redirect URIs**.
5. Copy the **Client ID** and **Client Secret** into `.env`:

   ```env
   YOUTUBE_CLIENT_ID=your_youtube_client_id
   YOUTUBE_CLIENT_SECRET=your_youtube_client_secret
   YOUTUBE_REDIRECT_URI=http://127.0.0.1:8888/callback
   ```

> **Legacy environment aliases**: `SP_CLIENT_ID`, `SP_CLIENT_SECRET`, `YT_CLIENT_ID`, `YT_CLIENT_SECRET`, and `REDIRECT_URI` are also supported as fallbacks.

> **Custom token directory**: Set `SYNCIFY_TOKEN_DIR=/path/to/dir` in `.env` if you want `spotify_tokens.json` and `yt_tokens.json` stored outside the current working directory.

## Usage

### 1. Authenticate (Generates Token Files Automatically)

Run the OAuth login flow once per service. Your browser opens to grant access, and Syncify automatically captures the callback and writes `spotify_tokens.json` / `yt_tokens.json`:

```bash
# Optional for public playlists; required for private or collaborative playlists
node bin/syncify.js auth spotify

# Required to search YouTube and create/update playlists
node bin/syncify.js auth youtube

# Verify local authentication status
node bin/syncify.js auth status
```

If you ran `npm link`, replace `node bin/syncify.js` with `syncify`.

To switch accounts or clear saved tokens:

```bash
syncify auth logout           # Remove both token files
syncify auth logout spotify   # Remove only Spotify tokens
syncify auth logout youtube   # Remove only YouTube tokens
```

### 2. Migrate a Playlist

```bash
# Migrate using a Spotify playlist URL
syncify migrate "https://open.spotify.com/playlist/<playlist-id>"

# Migrate using a playlist ID with a custom title and visibility
syncify migrate <playlist-id> --name "Road Trip" --privacy unlisted

# Preview matches without creating or modifying a YouTube playlist
syncify migrate spotify:playlist:<playlist-id> --dry-run --limit 10
```

## CLI Reference

| Command | Description |
| --- | --- |
| `syncify migrate <playlist>` | Migrate a Spotify playlist (URL, `spotify:playlist:<id>`, or ID) to YouTube |
| `syncify auth spotify` | Run local Spotify OAuth2 login and save `spotify_tokens.json` |
| `syncify auth youtube` | Run local YouTube OAuth2 login and save `yt_tokens.json` |
| `syncify auth status` | Display authentication status and token file paths |
| `syncify auth logout [provider]` | Delete saved local tokens (`spotify`, `youtube`, or `all`) |
| `syncify --help`, `-h` | Show help text |
| `syncify --version`, `-v` | Show CLI version |

### `migrate` Options

| Option | Default | Description |
| --- | --- | --- |
| `-n, --name <title>` | Spotify playlist name | Target YouTube playlist title (reuses existing playlist if title matches) |
| `-p, --privacy <status>` | `private` | Target playlist visibility: `private`, `unlisted`, or `public` |
| `--dry-run` | `false` | Resolve tracks and search YouTube without creating or modifying playlists |
| `--no-skip-duplicates` | `false` | Insert videos even if they already exist in the target playlist |
| `--limit <n>` | unlimited | Migrate at most `n` tracks |
| `--delay <ms>` | `0` | Delay in milliseconds between track requests |
| `--verbose` | `false` | Print additional diagnostic details |

## YouTube API Quota Notes

YouTube Data API v3 provides a default quota of **10,000 units/day**:

- `search.list` costs **100 units** per track
- `playlistItems.insert` costs **50 units** per added track
- `playlists.insert` costs **50 units** per new playlist

Searching and adding 1 track costs ~150 units, which supports roughly **65 tracks per day** on the default free quota. If the quota is reached mid-run, Syncify exits cleanly and prints a summary of everything processed so far. Re-running the same command later resumes cleanly because duplicate videos are skipped automatically.

## Troubleshooting

- **Missing environment variables error**: Ensure `.env` exists in the working directory and contains `SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET`, `YOUTUBE_CLIENT_ID`, and `YOUTUBE_CLIENT_SECRET`.
- **Redirect URI mismatch in browser**: Verify `http://127.0.0.1:8888/callback` (or your custom `*_REDIRECT_URI`) matches the exact URI configured in both the Spotify Dashboard and Google Cloud Console.
- **Spotify 404 on a private playlist**: Run `syncify auth spotify` so Syncify has user authorization instead of falling back to public-only Client Credentials.
- **Google OAuth "Access blocked" error**: In Google Cloud Console under **OAuth consent screen**, add your Google email address to **Test users** while the app is in Testing mode.

## Development

```bash
# Syntax check all source files
npm run check

# Run unit tests
npm test
```

## Project Structure

```text
Syncify/
├── bin/
│   └── syncify.js         # CLI entry point and command router
├── src/
│   ├── config.js          # Environment loading and credential validation
│   ├── errors.js          # Typed application errors
│   ├── migrator.js        # Playlist migration orchestration
│   ├── oauthServer.js     # Ephemeral loopback OAuth2 callback server
│   ├── retry.js           # Exponential backoff retry utility
│   ├── spotify.js         # Spotify Web API client
│   ├── tokenStore.js      # Local token file persistence
│   └── youtube.js         # YouTube Data API v3 client
├── test/
│   ├── config.test.js
│   ├── migrator.test.js
│   ├── retry.test.js
│   ├── spotify.test.js
│   └── youtube.test.js
├── .env.example
├── .gitignore
├── LICENSE
├── package.json
└── README.md
```

## License

[MIT](LICENSE)
