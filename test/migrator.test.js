import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseCliArgs } from "../bin/syncify.js";
import { QuotaExceededError } from "../src/errors.js";
import { buildSearchQuery, migratePlaylist } from "../src/migrator.js";

describe("buildSearchQuery", () => {
  it("formats track name and artists", () => {
    assert.equal(
      buildSearchQuery({ name: "Numb", artists: ["Linkin Park"] }),
      "Numb - Linkin Park"
    );
    assert.equal(buildSearchQuery({ name: "Intro", artists: [] }), "Intro");
  });
});

describe("migratePlaylist", () => {
  it("migrates tracks, skips existing & in-run duplicates, and tracks unmatched items", async () => {
    const inserted = [];
    const spotifyClient = {
      getPlaylist: async () => ({
        id: "sp-1",
        name: "Favorites",
        description: "My tracks",
        owner: "User",
        totalTracks: 4,
        skippedLocalCount: 1,
        tracks: [
          { name: "Already There", artists: ["Artist 1"] },
          { name: "New Song", artists: ["Artist 2"] },
          { name: "New Song Duplicate", artists: ["Artist 2"] },
          { name: "Missing Song", artists: ["Nobody"] },
        ],
      }),
    };

    const youtubeClient = {
      ensureAuthenticated: () => {},
      getOrCreatePlaylist: async (title) => ({
        id: "yt-1",
        title,
        url: "https://www.youtube.com/playlist?list=yt-1",
        created: false,
      }),
      getPlaylistVideoIds: async () => new Set(["vid-existing"]),
      searchVideo: async (q) => {
        if (q.startsWith("Already There")) return { videoId: "vid-existing", title: "Existing" };
        if (q.startsWith("New Song")) return { videoId: "vid-new", title: "New Song MV" };
        return null;
      },
      addVideoToPlaylist: async (playlistId, videoId) => {
        inserted.push({ playlistId, videoId });
        return { added: true, duplicate: false };
      },
    };

    const summary = await migratePlaylist({
      spotifyClient,
      youtubeClient,
      playlistInput: "sp-1",
    });

    assert.equal(summary.added.length, 1);
    assert.equal(summary.skippedDuplicates.length, 2);
    assert.equal(summary.notFound.length, 1);
    assert.equal(summary.skippedLocal, 1);
    assert.deepEqual(inserted, [{ playlistId: "yt-1", videoId: "vid-new" }]);
  });

  it("supports dry-run without creating playlists or inserting videos", async () => {
    let mutated = false;
    const spotifyClient = {
      getPlaylist: async () => ({
        id: "sp-1",
        name: "Favorites",
        description: "",
        totalTracks: 1,
        skippedLocalCount: 0,
        tracks: [{ name: "Song", artists: ["Artist"] }],
      }),
    };
    const youtubeClient = {
      ensureAuthenticated: () => {},
      getOrCreatePlaylist: async () => {
        mutated = true;
        return {};
      },
      searchVideo: async () => ({ videoId: "vid-1", title: "Song Video" }),
      addVideoToPlaylist: async () => {
        mutated = true;
      },
    };

    const summary = await migratePlaylist({
      spotifyClient,
      youtubeClient,
      playlistInput: "sp-1",
      dryRun: true,
    });

    assert.equal(mutated, false);
    assert.equal(summary.dryRun, true);
    assert.equal(summary.added.length, 1);
    assert.equal(summary.targetPlaylistId, null);
  });

  it("attaches partialSummary when QuotaExceededError occurs mid-run", async () => {
    const spotifyClient = {
      getPlaylist: async () => ({
        id: "sp-1",
        name: "Favorites",
        description: "",
        totalTracks: 2,
        skippedLocalCount: 0,
        tracks: [
          { name: "Track 1", artists: ["A"] },
          { name: "Track 2", artists: ["B"] },
        ],
      }),
    };

    let count = 0;
    const youtubeClient = {
      ensureAuthenticated: () => {},
      getOrCreatePlaylist: async (title) => ({
        id: "yt-1",
        title,
        url: "https://www.youtube.com/playlist?list=yt-1",
        created: true,
      }),
      searchVideo: async () => {
        count += 1;
        if (count === 2) {
          throw new QuotaExceededError("Quota exceeded", "youtube");
        }
        return { videoId: "vid-1", title: "Track 1" };
      },
      addVideoToPlaylist: async () => ({ added: true, duplicate: false }),
    };

    await assert.rejects(
      () =>
        migratePlaylist({
          spotifyClient,
          youtubeClient,
          playlistInput: "sp-1",
        }),
      (err) => {
        assert.ok(err instanceof QuotaExceededError);
        assert.equal(err.partialSummary.added.length, 1);
        assert.equal(err.partialSummary.quotaExceeded, true);
        return true;
      }
    );
  });
});

describe("parseCliArgs", () => {
  it("parses migrate options and flags", () => {
    const { values, positionals } = parseCliArgs([
      "migrate",
      "samplePlaylistId12345",
      "--name",
      "My Mix",
      "--privacy",
      "unlisted",
      "--dry-run",
      "--limit",
      "15",
    ]);

    assert.deepEqual(positionals, ["migrate", "samplePlaylistId12345"]);
    assert.equal(values.name, "My Mix");
    assert.equal(values.privacy, "unlisted");
    assert.equal(values["dry-run"], true);
    assert.equal(values.limit, "15");
  });
});
