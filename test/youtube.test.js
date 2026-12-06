import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { AuthError, QuotaExceededError } from "../src/errors.js";
import { writeTokens } from "../src/tokenStore.js";
import { decodeHtmlEntities, YouTubeClient } from "../src/youtube.js";

function createMockOAuth() {
  return {
    credentials: null,
    setCredentials(creds) {
      this.credentials = creds;
    },
    generateAuthUrl(opts) {
      return `https://accounts.google.com/o/oauth2/v2/auth?state=${opts.state}`;
    },
    async getToken(code) {
      return { tokens: { access_token: `yt-${code}`, refresh_token: "yt-refresh" } };
    },
  };
}

describe("decodeHtmlEntities", () => {
  it("decodes common entities in YouTube titles", () => {
    assert.equal(
      decodeHtmlEntities("Rock &amp; Roll &#39;Live&#x27; &quot;HD&quot;"),
      "Rock & Roll 'Live' \"HD\""
    );
  });
});

describe("YouTubeClient", () => {
  it("requires saved tokens before making API calls", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syncify-yt-missing-"));
    try {
      const client = new YouTubeClient({
        clientId: "id",
        clientSecret: "sec",
        redirectUri: "http://127.0.0.1:8888/callback",
        tokenFile: path.join(dir, "yt_tokens.json"),
        oauth2Client: createMockOAuth(),
        youtubeApi: {},
      });
      await assert.rejects(() => client.ensureAuthenticated(), AuthError);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("paginates playlist items and decodes search results", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syncify-yt-"));
    const tokenFile = path.join(dir, "yt_tokens.json");
    writeTokens(tokenFile, { access_token: "tok", refresh_token: "ref" });

    const youtubeApi = {
      playlists: {
        list: async ({ pageToken }) => {
          if (!pageToken) {
            return {
              data: {
                items: [{ id: "pl-1", snippet: { title: "Other" } }],
                nextPageToken: "page-2",
              },
            };
          }
          return {
            data: {
              items: [{ id: "pl-2", snippet: { title: "Road Trip" } }],
            },
          };
        },
      },
      playlistItems: {
        list: async ({ pageToken }) => {
          if (!pageToken) {
            return {
              data: {
                items: [{ snippet: { resourceId: { videoId: "vid-1" } } }],
                nextPageToken: "p2",
              },
            };
          }
          return {
            data: {
              items: [{ snippet: { resourceId: { videoId: "vid-2" } } }],
            },
          };
        },
        insert: async () => ({ data: { id: "item-1" } }),
      },
      search: {
        list: async () => ({
          data: {
            items: [
              {
                id: { videoId: "vid-3" },
                snippet: { title: "Song &amp; Dance", channelTitle: "ArtistVEVO" },
              },
            ],
          },
        }),
      },
    };

    try {
      const client = new YouTubeClient({
        clientId: "id",
        clientSecret: "sec",
        redirectUri: "http://127.0.0.1:8888/callback",
        tokenFile,
        oauth2Client: createMockOAuth(),
        youtubeApi,
      });

      const playlist = await client.findPlaylistByTitle("road trip");
      assert.equal(playlist.id, "pl-2");

      const ids = await client.getPlaylistVideoIds("pl-2");
      assert.deepEqual([...ids], ["vid-1", "vid-2"]);

      const match = await client.searchVideo("Song & Dance");
      assert.equal(match.title, "Song & Dance");
      assert.equal(match.videoId, "vid-3");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("maps YouTube quota errors to QuotaExceededError", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syncify-yt-quota-"));
    const tokenFile = path.join(dir, "yt_tokens.json");
    writeTokens(tokenFile, { access_token: "tok", refresh_token: "ref" });

    const youtubeApi = {
      search: {
        list: async () => {
          const err = new Error("The request cannot be completed because you have exceeded your quota.");
          err.code = 403;
          err.errors = [{ reason: "quotaExceeded" }];
          throw err;
        },
      },
    };

    try {
      const client = new YouTubeClient({
        clientId: "id",
        clientSecret: "sec",
        redirectUri: "http://127.0.0.1:8888/callback",
        tokenFile,
        oauth2Client: createMockOAuth(),
        youtubeApi,
      });

      await assert.rejects(() => client.searchVideo("test"), QuotaExceededError);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
