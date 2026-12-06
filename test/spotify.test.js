import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { AuthError } from "../src/errors.js";
import { parseSpotifyPlaylistId, SpotifyClient } from "../src/spotify.js";
import { writeTokens } from "../src/tokenStore.js";

function jsonResponse(body, status = 200, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : "Error",
    headers: {
      get: (key) => headers[key.toLowerCase()] ?? null,
    },
    json: async () => body,
  };
}

describe("parseSpotifyPlaylistId", () => {
  it("parses web URLs, URIs, and raw IDs", () => {
    assert.equal(
      parseSpotifyPlaylistId("https://open.spotify.com/playlist/samplePlaylistId12345?si=abc123"),
      "samplePlaylistId12345"
    );
    assert.equal(
      parseSpotifyPlaylistId("spotify:playlist:samplePlaylistId12345"),
      "samplePlaylistId12345"
    );
    assert.equal(parseSpotifyPlaylistId("samplePlaylistId12345"), "samplePlaylistId12345");
  });

  it("rejects invalid playlist identifiers", () => {
    assert.throws(() => parseSpotifyPlaylistId(""), /required/);
    assert.throws(() => parseSpotifyPlaylistId("https://example.com/foo"), /Invalid/);
  });
});

describe("SpotifyClient", () => {
  it("paginates tracks, skips local/null tracks, and refreshes expired user tokens", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syncify-sp-"));
    const tokenFile = path.join(dir, "spotify_tokens.json");
    writeTokens(tokenFile, {
      access_token: "expired-token",
      refresh_token: "refresh-123",
      expires_at: Date.now() - 10_000,
    });

    const calls = [];
    const fetchMock = async (url, init) => {
      calls.push({ url, init });
      if (url === "https://accounts.spotify.com/api/token") {
        return jsonResponse({ access_token: "fresh-token", expires_in: 3600 });
      }
      if (url === "https://api.spotify.com/v1/playlists/samplePlaylistId12345") {
        assert.equal(init.headers.Authorization, "Bearer fresh-token");
        return jsonResponse({
          id: "samplePlaylistId12345",
          name: "Road Trip",
          description: "Classics",
          owner: { display_name: "Tester" },
          tracks: {
            total: 4,
            items: [
              { track: { id: "1", name: "Track One", artists: [{ name: "Artist A" }], is_local: false } },
              { track: { id: null, name: "Local File", artists: [], is_local: true } },
              { track: null },
            ],
            next: "https://api.spotify.com/v1/playlists/samplePlaylistId12345/tracks?offset=100",
          },
        });
      }
      if (url === "https://api.spotify.com/v1/playlists/samplePlaylistId12345/tracks?offset=100") {
        return jsonResponse({
          items: [
            {
              track: {
                id: "2",
                name: "Track Two",
                artists: [{ name: "Artist B" }, { name: "Artist C" }],
                is_local: false,
              },
            },
          ],
          next: null,
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    try {
      const client = new SpotifyClient({
        clientId: "cid",
        clientSecret: "csec",
        redirectUri: "http://127.0.0.1:8888/callback",
        tokenFile,
        fetchImpl: fetchMock,
      });

      const playlist = await client.getPlaylist("samplePlaylistId12345");
      assert.equal(playlist.name, "Road Trip");
      assert.equal(playlist.skippedLocalCount, 2);
      assert.equal(playlist.tracks.length, 2);
      assert.deepEqual(playlist.tracks[1].artists, ["Artist B", "Artist C"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("hints to authenticate when a playlist returns 404 without user tokens", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syncify-sp-404-"));
    const tokenFile = path.join(dir, "spotify_tokens.json");
    const fetchMock = async (url) => {
      if (url === "https://accounts.spotify.com/api/token") {
        return jsonResponse({ access_token: "app-token", expires_in: 3600 });
      }
      return jsonResponse({ error: { status: 404, message: "Not found" } }, 404);
    };

    try {
      const client = new SpotifyClient({
        clientId: "cid",
        clientSecret: "csec",
        redirectUri: "http://127.0.0.1:8888/callback",
        tokenFile,
        fetchImpl: fetchMock,
      });

      await assert.rejects(
        () => client.getPlaylist("samplePlaylistId12345"),
        /syncify auth spotify/
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("throws AuthError when refresh token is missing", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syncify-sp-auth-"));
    const tokenFile = path.join(dir, "spotify_tokens.json");
    try {
      const client = new SpotifyClient({
        clientId: "cid",
        clientSecret: "csec",
        redirectUri: "http://127.0.0.1:8888/callback",
        tokenFile,
      });
      await assert.rejects(() => client.refreshUserToken(), AuthError);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
