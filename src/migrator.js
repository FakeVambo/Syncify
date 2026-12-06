import { ApiError, AuthError, QuotaExceededError } from "./errors.js";
import { sleep } from "./retry.js";

/**
 * Format a Spotify track into a concise YouTube search query.
 * @param {{ name: string, artists?: string[] }} track
 * @returns {string}
 */
export function buildSearchQuery(track) {
  const artists = Array.isArray(track.artists) ? track.artists.filter(Boolean).join(", ") : "";
  return artists ? `${track.name} - ${artists}` : track.name;
}

/**
 * Migrate tracks from a Spotify playlist into a YouTube playlist.
 *
 * @param {{
 *   spotifyClient: import("./spotify.js").SpotifyClient,
 *   youtubeClient: import("./youtube.js").YouTubeClient,
 *   playlistInput: string,
 *   playlistName?: string,
 *   description?: string,
 *   privacyStatus?: "private" | "unlisted" | "public",
 *   dryRun?: boolean,
 *   skipDuplicates?: boolean,
 *   limit?: number,
 *   delayMs?: number,
 *   onEvent?: (event: Record<string, any>) => void
 * }} options
 */
export async function migratePlaylist(options) {
  const {
    spotifyClient,
    youtubeClient,
    playlistInput,
    playlistName: customPlaylistName,
    description: customDescription,
    privacyStatus = "private",
    dryRun = false,
    skipDuplicates = true,
    limit,
    delayMs = 0,
    onEvent = () => {},
  } = options;

  const startedAt = Date.now();

  await youtubeClient.ensureAuthenticated();

  onEvent({ type: "fetching_spotify", playlistInput });
  const spotifyPlaylist = await spotifyClient.getPlaylist(playlistInput);

  const targetName = (customPlaylistName || spotifyPlaylist.name || "Migrated from Spotify").trim();
  const targetDescription =
    customDescription !== undefined ? customDescription : spotifyPlaylist.description || "";

  let tracks = spotifyPlaylist.tracks;
  if (Number.isInteger(limit) && limit > 0 && tracks.length > limit) {
    tracks = tracks.slice(0, limit);
  }

  onEvent({
    type: "spotify_loaded",
    playlist: spotifyPlaylist,
    targetName,
    selectedCount: tracks.length,
  });

  let targetPlaylist = null;
  let existingVideoIds = new Set();

  if (!dryRun) {
    targetPlaylist = await youtubeClient.getOrCreatePlaylist(targetName, {
      description: targetDescription,
      privacyStatus,
    });

    onEvent({ type: "youtube_playlist_ready", playlist: targetPlaylist });

    if (skipDuplicates && !targetPlaylist.created) {
      existingVideoIds = await youtubeClient.getPlaylistVideoIds(targetPlaylist.id);
      onEvent({
        type: "existing_videos_loaded",
        count: existingVideoIds.size,
      });
    }
  }

  const summary = {
    sourcePlaylistName: spotifyPlaylist.name,
    targetPlaylistName: targetPlaylist?.title || targetName,
    targetPlaylistId: targetPlaylist?.id || null,
    targetPlaylistUrl: targetPlaylist?.url || null,
    playlistCreated: targetPlaylist?.created ?? false,
    dryRun,
    totalSourceTracks: spotifyPlaylist.totalTracks,
    skippedLocal: spotifyPlaylist.skippedLocalCount,
    processed: 0,
    added: [],
    skippedDuplicates: [],
    notFound: [],
    failed: [],
    quotaExceeded: false,
    durationMs: 0,
  };

  for (let i = 0; i < tracks.length; i += 1) {
    const track = tracks[i];
    const query = buildSearchQuery(track);
    const index = i + 1;
    const total = tracks.length;

    onEvent({ type: "track_start", index, total, track, query });

    try {
      const video = await youtubeClient.searchVideo(query);
      summary.processed += 1;

      if (!video) {
        summary.notFound.push({ query, track });
        onEvent({ type: "track_not_found", index, total, query, track });
      } else if (skipDuplicates && existingVideoIds.has(video.videoId)) {
        summary.skippedDuplicates.push({ query, video, track });
        onEvent({ type: "track_duplicate", index, total, query, video });
      } else if (dryRun) {
        existingVideoIds.add(video.videoId);
        summary.added.push({ query, video, track });
        onEvent({ type: "track_matched_dry_run", index, total, query, video });
      } else {
        const result = await youtubeClient.addVideoToPlaylist(targetPlaylist.id, video.videoId);
        existingVideoIds.add(video.videoId);

        if (result.duplicate) {
          summary.skippedDuplicates.push({ query, video, track });
          onEvent({ type: "track_duplicate", index, total, query, video });
        } else {
          summary.added.push({ query, video, track });
          onEvent({ type: "track_added", index, total, query, video });
        }
      }
    } catch (error) {
      if (error instanceof QuotaExceededError || error instanceof AuthError) {
        if (error instanceof QuotaExceededError) {
          summary.quotaExceeded = true;
          summary.durationMs = Date.now() - startedAt;
          error.partialSummary = summary;
        }
        throw error;
      }

      summary.processed += 1;
      const reason = error instanceof ApiError ? error.message : String(error?.message || error);
      summary.failed.push({ query, track, error: reason });
      onEvent({ type: "track_failed", index, total, query, error: reason });
    }

    if (delayMs > 0 && i < tracks.length - 1) {
      await sleep(delayMs);
    }
  }

  summary.durationMs = Date.now() - startedAt;
  return summary;
}
