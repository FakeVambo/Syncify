import dotenv from "dotenv";
import { ConfigError } from "./errors.js";
import { getTokenPaths } from "./tokenStore.js";

export const DEFAULT_REDIRECT_URI = "http://127.0.0.1:8888/callback";

/**
 * Load environment variables from `.env` (without modifying already-set env vars)
 * and return normalized Syncify configuration.
 *
 * Supports both canonical variable names (`SPOTIFY_CLIENT_ID`, etc.) and
 * legacy aliases (`SP_CLIENT_ID`, `YT_CLIENT_ID`, `REDIRECT_URI`).
 *
 * @param {{ env?: NodeJS.ProcessEnv, loadDotenv?: boolean }} [options]
 */
export function loadConfig(options = {}) {
  const { env = process.env, loadDotenv = true } = options;

  if (loadDotenv) {
    dotenv.config({ quiet: true });
  }

  const tokenDir = env.SYNCIFY_TOKEN_DIR || process.cwd();
  const tokenPaths = getTokenPaths(tokenDir);

  return {
    spotify: {
      clientId: env.SPOTIFY_CLIENT_ID || env.SP_CLIENT_ID || "",
      clientSecret: env.SPOTIFY_CLIENT_SECRET || env.SP_CLIENT_SECRET || "",
      redirectUri:
        env.SPOTIFY_REDIRECT_URI || env.REDIRECT_URI || DEFAULT_REDIRECT_URI,
      tokenFile: tokenPaths.spotify,
    },
    youtube: {
      clientId: env.YOUTUBE_CLIENT_ID || env.YT_CLIENT_ID || "",
      clientSecret: env.YOUTUBE_CLIENT_SECRET || env.YT_CLIENT_SECRET || "",
      redirectUri:
        env.YOUTUBE_REDIRECT_URI || env.REDIRECT_URI || DEFAULT_REDIRECT_URI,
      tokenFile: tokenPaths.youtube,
    },
    tokenDir,
  };
}

/**
 * Ensure required OAuth credentials are present for the specified providers.
 * @param {ReturnType<typeof loadConfig>} config
 * @param {Array<"spotify"|"youtube">} providers
 */
export function validateConfig(config, providers = ["spotify", "youtube"]) {
  const missing = [];

  if (providers.includes("spotify")) {
    if (!config.spotify.clientId) missing.push("SPOTIFY_CLIENT_ID");
    if (!config.spotify.clientSecret) missing.push("SPOTIFY_CLIENT_SECRET");
    validateRedirectUri(config.spotify.redirectUri, "SPOTIFY_REDIRECT_URI");
  }

  if (providers.includes("youtube")) {
    if (!config.youtube.clientId) missing.push("YOUTUBE_CLIENT_ID");
    if (!config.youtube.clientSecret) missing.push("YOUTUBE_CLIENT_SECRET");
    validateRedirectUri(config.youtube.redirectUri, "YOUTUBE_REDIRECT_URI");
  }

  if (missing.length > 0) {
    throw new ConfigError(
      `Missing required environment variable(s): ${missing.join(", ")}. ` +
        `Copy .env.example to .env and configure your API credentials.`
    );
  }
}

/**
 * @param {string} value
 * @param {string} name
 */
function validateRedirectUri(value, name) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new ConfigError(`${name} must be a valid URL (received "${value}")`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ConfigError(`${name} must use http or https (received "${value}")`);
  }
}
