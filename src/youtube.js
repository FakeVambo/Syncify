import { ApiError, AuthError, QuotaExceededError } from "./errors.js";
import { withRetry } from "./retry.js";
import { readTokens, writeTokens } from "./tokenStore.js";

const YOUTUBE_SCOPES = ["https://www.googleapis.com/auth/youtube"];
const VALID_PRIVACY_STATUSES = new Set(["private", "unlisted", "public"]);

/**
 * Decode common HTML entities returned in YouTube Data API snippet fields.
 * @param {string} value
 * @returns {string}
 */
export function decodeHtmlEntities(value) {
  if (!value || typeof value !== "string") return "";
  return value
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&#x27;", "'");
}

/**
 * YouTube Data API v3 client for OAuth authentication, playlist management,
 * video search, and duplicate-aware track insertion.
 */
export class YouTubeClient {
  /**
   * @param {{
   *   clientId: string,
   *   clientSecret: string,
   *   redirectUri: string,
   *   tokenFile: string,
   *   oauth2Client?: any,
   *   youtubeApi?: any
   * }} config
   */
  constructor({
    clientId,
    clientSecret,
    redirectUri,
    tokenFile,
    oauth2Client,
    youtubeApi,
  }) {
    this.clientId = clientId;
    this.clientSecret = clientSecret;
    this.redirectUri = redirectUri;
    this.tokenFile = tokenFile;
    this.oauth2Client = oauth2Client || null;
    this.youtube = youtubeApi || null;
    this.tokensListenerAttached = false;
    this.initialized = false;
  }

  async #ensureClients() {
    if (!this.oauth2Client || !this.youtube) {
      const { google } = await import("googleapis");
      if (!this.oauth2Client) {
        this.oauth2Client = new google.auth.OAuth2(
          this.clientId,
          this.clientSecret,
          this.redirectUri
        );
      }
      if (!this.youtube) {
        this.youtube = google.youtube({ version: "v3", auth: this.oauth2Client });
      }
    }

    if (!this.tokensListenerAttached && typeof this.oauth2Client.on === "function") {
      this.oauth2Client.on("tokens", (newTokens) => {
        this.#persistRefreshedTokens(newTokens);
      });
      this.tokensListenerAttached = true;
    }
  }

  /**
   * Build the Google OAuth2 consent URL for YouTube access.
   * @param {string} state
   * @returns {Promise<string>}
   */
  async createAuthUrl(state) {
    await this.#ensureClients();
    return this.oauth2Client.generateAuthUrl({
      access_type: "offline",
      scope: YOUTUBE_SCOPES,
      state,
      prompt: "consent",
    });
  }

  /**
   * Exchange an OAuth authorization code for tokens and persist them.
   * @param {string} code
   * @returns {Promise<Record<string, any>>}
   */
  async exchangeCode(code) {
    await this.#ensureClients();
    try {
      const { tokens } = await this.oauth2Client.getToken(code);
      this.oauth2Client.setCredentials(tokens);
      writeTokens(this.tokenFile, tokens);
      this.initialized = true;
      return tokens;
    } catch (error) {
      throw new AuthError(
        `YouTube OAuth token exchange failed: ${error.message}`,
        "youtube",
        { cause: error }
      );
    }
  }

  /**
   * Inspect locally stored YouTube authentication status.
   * @returns {{ authenticated: boolean, hasRefreshToken: boolean, expiresAt: number | null, tokenFile: string }}
   */
  getAuthStatus() {
    const tokens = readTokens(this.tokenFile);
    return {
      authenticated: Boolean(tokens?.access_token || tokens?.refresh_token),
      hasRefreshToken: Boolean(tokens?.refresh_token),
      expiresAt: tokens?.expiry_date ?? null,
      tokenFile: this.tokenFile,
    };
  }

  /**
   * Load persisted credentials into the OAuth2 client before making API calls.
   */
  async ensureAuthenticated() {
    if (this.initialized) return;

    const tokens = readTokens(this.tokenFile);
    if (!tokens || (!tokens.access_token && !tokens.refresh_token)) {
      throw new AuthError(
        "No YouTube credentials found. Run `syncify auth youtube` to authenticate.",
        "youtube"
      );
    }

    await this.#ensureClients();
    this.oauth2Client.setCredentials(tokens);
    this.initialized = true;
  }

  /**
   * Find an existing user playlist by exact title (case-insensitive).
   * @param {string} title
   * @returns {Promise<{ id: string, title: string, url: string } | null>}
   */
  async findPlaylistByTitle(title) {
    await this.ensureAuthenticated();
    const target = title.trim().toLowerCase();
    let pageToken;

    do {
      const res = await this.#execute(() =>
        this.youtube.playlists.list({
          part: ["snippet"],
          mine: true,
          maxResults: 50,
          pageToken,
        })
      );

      const items = res.data?.items || [];
      const match = items.find(
        (item) => (item.snippet?.title || "").trim().toLowerCase() === target
      );
      if (match) {
        return {
          id: match.id,
          title: match.snippet.title,
          url: `https://www.youtube.com/playlist?list=${match.id}`,
        };
      }

      pageToken = res.data?.nextPageToken;
    } while (pageToken);

    return null;
  }

  /**
   * Create a new YouTube playlist.
   * @param {string} title
   * @param {{ description?: string, privacyStatus?: "private"|"unlisted"|"public" }} [options]
   * @returns {Promise<{ id: string, title: string, url: string }>}
   */
  async createPlaylist(title, options = {}) {
    await this.ensureAuthenticated();
    const { description = "", privacyStatus = "private" } = options;

    if (!VALID_PRIVACY_STATUSES.has(privacyStatus)) {
      throw new Error(
        `Invalid privacy status "${privacyStatus}". Expected private, unlisted, or public.`
      );
    }

    const res = await this.#execute(() =>
      this.youtube.playlists.insert({
        part: ["snippet", "status"],
        requestBody: {
          snippet: { title, description },
          status: { privacyStatus },
        },
      })
    );

    const id = res.data.id;
    return {
      id,
      title: res.data.snippet?.title || title,
      url: `https://www.youtube.com/playlist?list=${id}`,
    };
  }

  /**
   * Find an existing playlist by title or create a new one if none exists.
   * @param {string} title
   * @param {{ description?: string, privacyStatus?: "private"|"unlisted"|"public" }} [options]
   * @returns {Promise<{ id: string, title: string, url: string, created: boolean }>}
   */
  async getOrCreatePlaylist(title, options = {}) {
    const existing = await this.findPlaylistByTitle(title);
    if (existing) {
      return { ...existing, created: false };
    }
    const created = await this.createPlaylist(title, options);
    return { ...created, created: true };
  }

  /**
   * Fetch all video IDs currently inside a YouTube playlist (across all pages).
   * @param {string} playlistId
   * @returns {Promise<Set<string>>}
   */
  async getPlaylistVideoIds(playlistId) {
    await this.ensureAuthenticated();
    const videoIds = new Set();
    let pageToken;

    do {
      const res = await this.#execute(() =>
        this.youtube.playlistItems.list({
          part: ["snippet"],
          playlistId,
          maxResults: 50,
          pageToken,
        })
      );

      for (const item of res.data?.items || []) {
        const videoId = item.snippet?.resourceId?.videoId;
        if (videoId) {
          videoIds.add(videoId);
        }
      }

      pageToken = res.data?.nextPageToken;
    } while (pageToken);

    return videoIds;
  }

  /**
   * Search YouTube for the best matching music video for a query.
   * @param {string} query
   * @returns {Promise<{ videoId: string, title: string, channelTitle: string } | null>}
   */
  async searchVideo(query) {
    await this.ensureAuthenticated();

    const res = await this.#execute(() =>
      this.youtube.search.list({
        part: ["snippet"],
        q: query,
        type: ["video"],
        videoCategoryId: "10",
        maxResults: 1,
      })
    );

    const video = res.data?.items?.[0];
    if (!video?.id?.videoId) {
      return null;
    }

    return {
      videoId: video.id.videoId,
      title: decodeHtmlEntities(video.snippet?.title || ""),
      channelTitle: decodeHtmlEntities(video.snippet?.channelTitle || ""),
    };
  }

  /**
   * Insert a video into a YouTube playlist.
   * @param {string} playlistId
   * @param {string} videoId
   * @returns {Promise<{ added: boolean, duplicate: boolean }>}
   */
  async addVideoToPlaylist(playlistId, videoId) {
    await this.ensureAuthenticated();

    try {
      await this.#execute(() =>
        this.youtube.playlistItems.insert({
          part: ["snippet"],
          requestBody: {
            snippet: {
              playlistId,
              resourceId: { kind: "youtube#video", videoId },
            },
          },
        })
      );
      return { added: true, duplicate: false };
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        return { added: false, duplicate: true };
      }
      throw error;
    }
  }

  #persistRefreshedTokens(newTokens) {
    try {
      const existing = readTokens(this.tokenFile) || {};
      const merged = {
        ...existing,
        ...newTokens,
        refresh_token: newTokens.refresh_token || existing.refresh_token,
      };
      writeTokens(this.tokenFile, merged);
    } catch {
      // Non-fatal: in-memory credentials remain usable for the active run.
    }
  }

  async #execute(fn) {
    return withRetry(async () => {
      try {
        return await fn();
      } catch (error) {
        throw this.#normalizeError(error);
      }
    });
  }

  #normalizeError(error) {
    if (error instanceof ApiError || error instanceof AuthError) {
      return error;
    }

    const status = error?.code ?? error?.status ?? error?.response?.status ?? 500;
    const apiErrors = error?.errors || error?.response?.data?.error?.errors || [];
    const reason = apiErrors[0]?.reason || "";
    const message =
      error?.response?.data?.error?.message || error?.message || "YouTube API request failed";

    if (
      status === 401 ||
      message.includes("invalid_grant") ||
      message.includes("Invalid Credentials")
    ) {
      return new AuthError(
        `YouTube authentication failed (${message}). Run \`syncify auth youtube\` to re-authenticate.`,
        "youtube",
        { cause: error }
      );
    }

    if (
      status === 403 &&
      (reason === "quotaExceeded" ||
        reason === "dailyLimitExceeded" ||
        message.toLowerCase().includes("quota"))
    ) {
      return new QuotaExceededError(
        "YouTube Data API daily quota exceeded. Wait until the quota resets or use a different Google Cloud project.",
        "youtube",
        { cause: error }
      );
    }

    return new ApiError(`YouTube API error (${status}): ${message}`, "youtube", Number(status) || 500, {
      cause: error,
    });
  }
}
