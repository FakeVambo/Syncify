import { ApiError, AuthError } from "./errors.js";
import { withRetry } from "./retry.js";
import { readTokens, writeTokens } from "./tokenStore.js";

const SPOTIFY_AUTH_URL = "https://accounts.spotify.com/authorize";
const SPOTIFY_TOKEN_URL = "https://accounts.spotify.com/api/token";
const SPOTIFY_API_BASE = "https://api.spotify.com/v1";
const SPOTIFY_SCOPES = ["playlist-read-private", "playlist-read-collaborative"];
const TOKEN_EXPIRY_BUFFER_MS = 60_000;

/**
 * Extract a Spotify playlist ID from a web URL, URI, or raw playlist ID.
 * @param {string} input
 * @returns {string}
 */
export function parseSpotifyPlaylistId(input) {
  if (!input || typeof input !== "string") {
    throw new Error("A Spotify playlist URL, URI, or ID is required.");
  }

  const trimmed = input.trim();

  if (trimmed.startsWith("spotify:playlist:")) {
    const id = trimmed.split(":")[2];
    if (id && /^[a-zA-Z0-9]+$/.test(id)) {
      return id;
    }
  }

  if (trimmed.includes("open.spotify.com/playlist/")) {
    const match = trimmed.match(/open\.spotify\.com\/playlist\/([a-zA-Z0-9]+)/);
    if (match?.[1]) {
      return match[1];
    }
  }

  if (/^[a-zA-Z0-9]{15,30}$/.test(trimmed)) {
    return trimmed;
  }

  throw new Error(
    `Invalid Spotify playlist identifier "${input}". Provide a Spotify playlist URL, spotify:playlist:<id>, or playlist ID.`
  );
}

/**
 * Spotify Web API client supporting OAuth2 user tokens (with refresh) and
 * Client Credentials fallback for public playlists.
 */
export class SpotifyClient {
  /**
   * @param {{
   *   clientId: string,
   *   clientSecret: string,
   *   redirectUri: string,
   *   tokenFile: string,
   *   fetchImpl?: typeof fetch
   * }} config
   */
  constructor({ clientId, clientSecret, redirectUri, tokenFile, fetchImpl = fetch }) {
    this.clientId = clientId;
    this.clientSecret = clientSecret;
    this.redirectUri = redirectUri;
    this.tokenFile = tokenFile;
    this.fetch = fetchImpl;
  }

  /**
   * Build the Spotify OAuth2 authorization URL.
   * @param {string} state
   * @returns {string}
   */
  createAuthUrl(state) {
    const params = new URLSearchParams({
      response_type: "code",
      client_id: this.clientId,
      scope: SPOTIFY_SCOPES.join(" "),
      redirect_uri: this.redirectUri,
      state,
    });
    return `${SPOTIFY_AUTH_URL}?${params.toString()}`;
  }

  /**
   * Exchange an OAuth authorization code for access and refresh tokens and persist them.
   * @param {string} code
   * @returns {Promise<Record<string, any>>}
   */
  async exchangeCode(code) {
    const data = await this.#requestToken(
      new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: this.redirectUri,
      })
    );

    const tokens = {
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      token_type: data.token_type || "Bearer",
      scope: data.scope || SPOTIFY_SCOPES.join(" "),
      expires_at: Date.now() + (data.expires_in || 3600) * 1000,
    };

    writeTokens(this.tokenFile, tokens);
    return tokens;
  }

  /**
   * Inspect locally stored Spotify authentication status.
   * @returns {{ authenticated: boolean, hasRefreshToken: boolean, expiresAt: number | null, tokenFile: string }}
   */
  getAuthStatus() {
    const tokens = readTokens(this.tokenFile);
    return {
      authenticated: Boolean(tokens?.access_token || tokens?.refresh_token),
      hasRefreshToken: Boolean(tokens?.refresh_token),
      expiresAt: tokens?.expires_at ?? null,
      tokenFile: this.tokenFile,
    };
  }

  /**
   * Refresh the stored user access token using the saved refresh token.
   * @returns {Promise<string>}
   */
  async refreshUserToken() {
    const tokens = readTokens(this.tokenFile);
    if (!tokens?.refresh_token) {
      throw new AuthError(
        "No Spotify refresh token found. Run `syncify auth spotify` to authenticate.",
        "spotify"
      );
    }

    const data = await this.#requestToken(
      new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
      })
    );

    const updated = {
      ...tokens,
      access_token: data.access_token,
      refresh_token: data.refresh_token || tokens.refresh_token,
      expires_at: Date.now() + (data.expires_in || 3600) * 1000,
    };

    writeTokens(this.tokenFile, updated);
    return updated.access_token;
  }

  /**
   * Obtain an app-only access token via Client Credentials flow (public playlists only).
   * @returns {Promise<string>}
   */
  async getClientCredentialsToken() {
    const data = await this.#requestToken(
      new URLSearchParams({ grant_type: "client_credentials" })
    );
    return data.access_token;
  }

  /**
   * Fetch playlist metadata and all tracks across all pages.
   * @param {string} playlistInput
   * @returns {Promise<{
   *   id: string,
   *   name: string,
   *   description: string,
   *   owner: string,
   *   totalTracks: number,
   *   skippedLocalCount: number,
   *   tracks: Array<{ id: string, name: string, artists: string[], album: string, durationMs: number }>
   * }>}
   */
  async getPlaylist(playlistInput) {
    const playlistId = parseSpotifyPlaylistId(playlistInput);
    const { token, isUserToken } = await this.#resolveAccessToken();

    let activeToken = token;
    let activeIsUserToken = isUserToken;

    let playlist;
    try {
      playlist = await this.#apiGet(`/playlists/${playlistId}`, activeToken, activeIsUserToken);
    } catch (error) {
      // If a user token cannot see a public playlist, retry with client credentials.
      if (activeIsUserToken && error instanceof ApiError && error.status === 404) {
        activeToken = await this.getClientCredentialsToken();
        activeIsUserToken = false;
        playlist = await this.#apiGet(`/playlists/${playlistId}`, activeToken, false);
      } else if (!activeIsUserToken && error instanceof ApiError && error.status === 404) {
        throw new ApiError(
          `Spotify playlist "${playlistId}" was not found. If it is private or collaborative, run \`syncify auth spotify\` first.`,
          "spotify",
          404,
          { cause: error }
        );
      } else {
        throw error;
      }
    }

    const tracks = [];
    let skippedLocalCount = 0;

    const collectItems = (items = []) => {
      for (const item of items) {
        const track = item?.track;
        if (!track || track.is_local || !track.name) {
          skippedLocalCount += 1;
          continue;
        }
        tracks.push({
          id: track.id || "",
          name: track.name,
          artists: Array.isArray(track.artists)
            ? track.artists.map((a) => a.name).filter(Boolean)
            : [],
          album: track.album?.name || "",
          durationMs: track.duration_ms || 0,
        });
      }
    };

    collectItems(playlist.tracks?.items);

    let nextUrl = playlist.tracks?.next || null;
    while (nextUrl) {
      const page = await this.#apiGetUrl(nextUrl, activeToken, activeIsUserToken);
      collectItems(page.items);
      nextUrl = page.next || null;
    }

    return {
      id: playlist.id,
      name: playlist.name || "Migrated from Spotify",
      description: playlist.description || "",
      owner: playlist.owner?.display_name || "Unknown",
      totalTracks: playlist.tracks?.total ?? tracks.length,
      skippedLocalCount,
      tracks,
    };
  }

  async #resolveAccessToken() {
    const tokens = readTokens(this.tokenFile);
    if (tokens?.access_token) {
      const isExpired =
        typeof tokens.expires_at === "number" &&
        Date.now() >= tokens.expires_at - TOKEN_EXPIRY_BUFFER_MS;

      if (isExpired && tokens.refresh_token) {
        const refreshed = await this.refreshUserToken();
        return { token: refreshed, isUserToken: true };
      }

      return { token: tokens.access_token, isUserToken: true };
    }

    if (tokens?.refresh_token) {
      const refreshed = await this.refreshUserToken();
      return { token: refreshed, isUserToken: true };
    }

    const appToken = await this.getClientCredentialsToken();
    return { token: appToken, isUserToken: false };
  }

  async #apiGet(endpoint, token, canRefresh) {
    return this.#apiGetUrl(`${SPOTIFY_API_BASE}${endpoint}`, token, canRefresh);
  }

  async #apiGetUrl(url, token, canRefresh) {
    let activeToken = token;

    const execute = async () => {
      const res = await this.fetch(url, {
        headers: { Authorization: `Bearer ${activeToken}` },
      });

      if (res.status === 401 && canRefresh) {
        activeToken = await this.refreshUserToken();
        const retryRes = await this.fetch(url, {
          headers: { Authorization: `Bearer ${activeToken}` },
        });
        return this.#parseJsonResponse(retryRes);
      }

      return this.#parseJsonResponse(res);
    };

    return withRetry(execute);
  }

  async #parseJsonResponse(res) {
    let data = {};
    try {
      data = await res.json();
    } catch {
      // Ignore invalid JSON body on error responses
    }

    if (res.ok) {
      return data;
    }

    const message =
      data?.error?.message || data?.error_description || res.statusText || "Spotify API error";

    if (res.status === 401) {
      throw new AuthError(`Spotify authentication failed: ${message}`, "spotify");
    }

    const error = new ApiError(`Spotify API error (${res.status}): ${message}`, "spotify", res.status);
    if (res.status === 429) {
      const retryAfterSec = Number(res.headers?.get?.("retry-after"));
      if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
        error.retryAfterMs = retryAfterSec * 1000;
      }
    }
    throw error;
  }

  async #requestToken(bodyParams) {
    const authHeader = Buffer.from(`${this.clientId}:${this.clientSecret}`).toString("base64");

    return withRetry(async () => {
      const res = await this.fetch(SPOTIFY_TOKEN_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Authorization: `Basic ${authHeader}`,
        },
        body: bodyParams.toString(),
      });

      let data = {};
      try {
        data = await res.json();
      } catch {
        // Ignore invalid JSON
      }

      if (!res.ok) {
        const message = data.error_description || data.error || res.statusText;
        if (res.status === 400 || res.status === 401) {
          throw new AuthError(`Spotify OAuth error: ${message}`, "spotify");
        }
        throw new ApiError(`Spotify token request failed (${res.status}): ${message}`, "spotify", res.status);
      }

      return data;
    });
  }
}
