#!/usr/bin/env node

import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import open from "open";
import { loadConfig, validateConfig } from "../src/config.js";
import { AppError, ConfigError, QuotaExceededError } from "../src/errors.js";
import { migratePlaylist } from "../src/migrator.js";
import { startOAuthCallbackServer } from "../src/oauthServer.js";
import { SpotifyClient } from "../src/spotify.js";
import { removeTokens } from "../src/tokenStore.js";
import { YouTubeClient } from "../src/youtube.js";

const require = createRequire(import.meta.url);
const { version: PKG_VERSION } = require("../package.json");

const HELP_TEXT = `Syncify v${PKG_VERSION} — Migrate Spotify playlists to YouTube

Usage:
  syncify migrate <playlist-url-or-id> [options]
  syncify auth <spotify|youtube|status|logout> [provider]
  syncify --help | --version

Commands:
  migrate <playlist>           Migrate a Spotify playlist to YouTube
  auth spotify                 Authenticate with Spotify via local OAuth2 callback
  auth youtube                 Authenticate with YouTube via local OAuth2 callback
  auth status                  Show local authentication status for both providers
  auth logout [provider]       Remove saved local tokens (spotify, youtube, or all)

Migrate Options:
  -n, --name <title>           Target YouTube playlist title (default: Spotify name)
  -p, --privacy <status>       Playlist privacy: private (default), unlisted, public
      --dry-run                Resolve Spotify tracks & YouTube matches without modifying YouTube
      --no-skip-duplicates     Do not skip videos already present in the target playlist
      --limit <n>              Migrate at most <n> tracks
      --delay <ms>             Wait <ms> milliseconds between tracks (default: 0)
      --verbose                Print detailed diagnostic messages
  -h, --help                   Show this help message
  -v, --version                Show version number

Examples:
  syncify auth spotify
  syncify auth youtube
  syncify migrate https://open.spotify.com/playlist/<playlist-id>
  syncify migrate <playlist-id> --name "Road Trip" --privacy unlisted
  syncify migrate spotify:playlist:<playlist-id> --dry-run --limit 10
`;

/**
 * Parse CLI arguments into a normalized command descriptor.
 * @param {string[]} argv
 */
export function parseCliArgs(argv) {
  const parsed = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      name: { type: "string", short: "n" },
      privacy: { type: "string", short: "p", default: "private" },
      "dry-run": { type: "boolean", default: false },
      "no-skip-duplicates": { type: "boolean", default: false },
      limit: { type: "string" },
      delay: { type: "string" },
      verbose: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
      version: { type: "boolean", short: "v", default: false },
    },
  });

  return parsed;
}

async function runAuthProvider(providerName, config) {
  validateConfig(config, [providerName]);

  const client =
    providerName === "spotify"
      ? new SpotifyClient(config.spotify)
      : new YouTubeClient(config.youtube);

  const redirectUri =
    providerName === "spotify" ? config.spotify.redirectUri : config.youtube.redirectUri;

  const state = crypto.randomBytes(24).toString("hex");
  const server = await startOAuthCallbackServer({
    redirectUri,
    expectedState: state,
    provider: providerName,
  });

  const codePromise = server.waitForCode();
  // Prevent unhandledRejection if the callback rejects while `open()` is still resolving.
  codePromise.catch(() => {});

  const authUrl = await client.createAuthUrl(state);
  const label = providerName === "spotify" ? "Spotify" : "YouTube";

  console.log(`Starting ${label} authentication...`);
  console.log(`Listening on ${redirectUri}`);
  console.log(`If your browser does not open automatically, visit:\n  ${authUrl}\n`);

  try {
    await open(authUrl);
  } catch {
    // Non-fatal in headless environments; URL is already printed above.
  }

  const code = await codePromise;
  await client.exchangeCode(code);

  const tokenFile =
    providerName === "spotify" ? config.spotify.tokenFile : config.youtube.tokenFile;
  console.log(`[ok] ${label} authentication saved to ${tokenFile}`);
}

function runAuthStatus(config) {
  const spotify = new SpotifyClient(config.spotify).getAuthStatus();
  const youtube = new YouTubeClient(config.youtube).getAuthStatus();

  console.log("Authentication Status:");
  for (const [name, status] of [
    ["Spotify", spotify],
    ["YouTube", youtube],
  ]) {
    const state = status.authenticated ? "authenticated" : "not authenticated";
    const refresh = status.hasRefreshToken ? "refresh token present" : "no refresh token";
    console.log(`  ${name.padEnd(8)} ${state} (${refresh}) [${status.tokenFile}]`);
  }
}

function runAuthLogout(target = "all", config) {
  if (!["spotify", "youtube", "all"].includes(target)) {
    throw new ConfigError(
      `Unknown logout target "${target}". Expected: spotify, youtube, or all.`
    );
  }

  const targets =
    target === "all"
      ? [
          ["Spotify", config.spotify.tokenFile],
          ["YouTube", config.youtube.tokenFile],
        ]
      : [
          [
            target === "spotify" ? "Spotify" : "YouTube",
            target === "spotify" ? config.spotify.tokenFile : config.youtube.tokenFile,
          ],
        ];

  for (const [label, filePath] of targets) {
    const removed = removeTokens(filePath);
    console.log(
      removed
        ? `[ok] Removed ${label} tokens (${filePath})`
        : `[skip] No saved ${label} tokens found (${filePath})`
    );
  }
}

function printSummary(summary) {
  const seconds = (summary.durationMs / 1000).toFixed(1);
  console.log("\nMigration Summary");
  console.log("-----------------");
  console.log(`Source Playlist : ${summary.sourcePlaylistName}`);
  console.log(
    `Target Playlist : ${summary.targetPlaylistName}${summary.dryRun ? " (dry run)" : ""}`
  );
  if (summary.targetPlaylistUrl) {
    console.log(`Playlist URL    : ${summary.targetPlaylistUrl}`);
  }
  console.log(`Processed       : ${summary.processed}`);
  console.log(`Added           : ${summary.added.length}`);
  console.log(`Skipped (dup)   : ${summary.skippedDuplicates.length}`);
  if (summary.skippedLocal > 0) {
    console.log(`Skipped (local) : ${summary.skippedLocal}`);
  }
  console.log(`Not Found       : ${summary.notFound.length}`);
  console.log(`Failed          : ${summary.failed.length}`);
  console.log(`Elapsed         : ${seconds}s`);

  if (summary.notFound.length > 0) {
    console.log("\nUnmatched tracks:");
    for (const entry of summary.notFound) {
      console.log(`  - ${entry.query}`);
    }
  }

  if (summary.failed.length > 0) {
    console.log("\nFailed tracks:");
    for (const entry of summary.failed) {
      console.log(`  - ${entry.query} (${entry.error})`);
    }
  }
}

async function runMigrate(playlistInput, values, config) {
  if (!playlistInput) {
    throw new ConfigError(
      "Missing Spotify playlist URL or ID. Run `syncify --help` for usage."
    );
  }

  const privacyStatus = values.privacy;
  if (!["private", "unlisted", "public"].includes(privacyStatus)) {
    throw new ConfigError(
      `Invalid --privacy value "${privacyStatus}". Must be private, unlisted, or public.`
    );
  }

  let limit;
  if (values.limit !== undefined) {
    limit = Number(values.limit);
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new ConfigError(`--limit must be a positive integer (received "${values.limit}").`);
    }
  }

  let delayMs = 0;
  if (values.delay !== undefined) {
    delayMs = Number(values.delay);
    if (!Number.isFinite(delayMs) || delayMs < 0) {
      throw new ConfigError(`--delay must be a non-negative number (received "${values.delay}").`);
    }
  }

  const dryRun = Boolean(values["dry-run"]);
  validateConfig(config, dryRun ? ["spotify", "youtube"] : ["spotify", "youtube"]);

  const spotifyClient = new SpotifyClient(config.spotify);
  const youtubeClient = new YouTubeClient(config.youtube);

  const summary = await migratePlaylist({
    spotifyClient,
    youtubeClient,
    playlistInput,
    playlistName: values.name,
    privacyStatus,
    dryRun,
    skipDuplicates: !values["no-skip-duplicates"],
    limit,
    delayMs,
    onEvent: (event) => {
      switch (event.type) {
        case "fetching_spotify":
          console.log("Fetching Spotify playlist...");
          break;
        case "spotify_loaded":
          console.log(
            `Loaded "${event.playlist.name}" (${event.selectedCount} track(s)` +
              (event.playlist.skippedLocalCount > 0
                ? `, ${event.playlist.skippedLocalCount} local/unavailable skipped`
                : "") +
              ")"
          );
          break;
        case "youtube_playlist_ready":
          console.log(
            `${event.playlist.created ? "Created" : "Using"} YouTube playlist "${event.playlist.title}" (${event.playlist.url})`
          );
          break;
        case "existing_videos_loaded":
          if (values.verbose) {
            console.log(`Loaded ${event.count} existing video(s) for duplicate detection.`);
          }
          break;
        case "track_added":
          console.log(`[add ] (${event.index}/${event.total}) ${event.query} -> ${event.video.title}`);
          break;
        case "track_matched_dry_run":
          console.log(`[plan] (${event.index}/${event.total}) ${event.query} -> ${event.video.title}`);
          break;
        case "track_duplicate":
          console.log(`[skip] (${event.index}/${event.total}) Already in playlist: ${event.video.title}`);
          break;
        case "track_not_found":
          console.log(`[miss] (${event.index}/${event.total}) No match: ${event.query}`);
          break;
        case "track_failed":
          console.error(`[fail] (${event.index}/${event.total}) ${event.query}: ${event.error}`);
          break;
        default:
          break;
      }
    },
  });

  printSummary(summary);
  if (summary.failed.length > 0 && summary.added.length === 0) {
    process.exitCode = 1;
  }
}

export async function main(argv = process.argv.slice(2)) {
  const { values, positionals } = parseCliArgs(argv);

  if (values.version) {
    console.log(PKG_VERSION);
    return;
  }

  if (values.help || positionals.length === 0) {
    console.log(HELP_TEXT);
    return;
  }

  const config = loadConfig();
  const [command, subcommand, extra] = positionals;

  if (command === "help") {
    console.log(HELP_TEXT);
    return;
  }

  if (command === "auth") {
    if (subcommand === "spotify" || subcommand === "youtube") {
      await runAuthProvider(subcommand, config);
      return;
    }
    if (subcommand === "status") {
      runAuthStatus(config);
      return;
    }
    if (subcommand === "logout") {
      runAuthLogout(extra || "all", config);
      return;
    }
    throw new ConfigError(
      `Unknown auth target "${subcommand || ""}". Expected: spotify, youtube, status, or logout.`
    );
  }

  if (command === "migrate") {
    await runMigrate(subcommand, values, config);
    return;
  }

  // Allow shorthand: `syncify <spotify-playlist-url-or-id>`
  if (
    command.includes("open.spotify.com/playlist/") ||
    command.startsWith("spotify:playlist:")
  ) {
    await runMigrate(command, values, config);
    return;
  }

  throw new ConfigError(`Unknown command "${command}". Run \`syncify --help\` for usage.`);
}

const isEntryPoint = (() => {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
})();

if (isEntryPoint) {
  main().catch((error) => {
    if (error instanceof QuotaExceededError && error.partialSummary) {
      printSummary(error.partialSummary);
    }

    if (error instanceof AppError) {
      console.error(`Error [${error.code}]: ${error.message}`);
    } else {
      console.error(`Error: ${error?.message || error}`);
    }

    process.exitCode = 1;
  });
}
