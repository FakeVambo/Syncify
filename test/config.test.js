import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { DEFAULT_REDIRECT_URI, loadConfig, validateConfig } from "../src/config.js";
import { ConfigError } from "../src/errors.js";
import { getTokenPaths, readTokens, removeTokens, writeTokens } from "../src/tokenStore.js";

describe("config", () => {
  it("resolves canonical and legacy environment variables", () => {
    const config = loadConfig({
      loadDotenv: false,
      env: {
        SP_CLIENT_ID: "sp-id",
        SP_CLIENT_SECRET: "sp-secret",
        YT_CLIENT_ID: "yt-id",
        YT_CLIENT_SECRET: "yt-secret",
        SYNCIFY_TOKEN_DIR: "/tmp/syncify-tokens",
      },
    });

    assert.equal(config.spotify.clientId, "sp-id");
    assert.equal(config.spotify.clientSecret, "sp-secret");
    assert.equal(config.spotify.redirectUri, DEFAULT_REDIRECT_URI);
    assert.equal(config.youtube.clientId, "yt-id");
    assert.equal(config.youtube.clientSecret, "yt-secret");
    assert.equal(
      config.spotify.tokenFile,
      path.join("/tmp/syncify-tokens", "spotify_tokens.json")
    );
  });

  it("prefers canonical env vars over legacy aliases", () => {
    const config = loadConfig({
      loadDotenv: false,
      env: {
        SPOTIFY_CLIENT_ID: "canonical-sp",
        SP_CLIENT_ID: "legacy-sp",
        SPOTIFY_CLIENT_SECRET: "secret",
        SPOTIFY_REDIRECT_URI: "http://127.0.0.1:9000/cb",
      },
    });

    assert.equal(config.spotify.clientId, "canonical-sp");
    assert.equal(config.spotify.redirectUri, "http://127.0.0.1:9000/cb");
  });

  it("throws ConfigError when required credentials are missing", () => {
    const config = loadConfig({ loadDotenv: false, env: {} });
    assert.throws(() => validateConfig(config, ["spotify"]), ConfigError);
    assert.throws(() => validateConfig(config, ["youtube"]), ConfigError);
  });

  it("rejects invalid redirect URIs", () => {
    const config = loadConfig({
      loadDotenv: false,
      env: {
        SPOTIFY_CLIENT_ID: "id",
        SPOTIFY_CLIENT_SECRET: "secret",
        SPOTIFY_REDIRECT_URI: "not-a-url",
      },
    });
    assert.throws(() => validateConfig(config, ["spotify"]), ConfigError);
  });
});

describe("tokenStore", () => {
  it("reads, writes, and removes token JSON files", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syncify-test-"));
    try {
      const paths = getTokenPaths(dir);
      assert.equal(readTokens(paths.spotify), null);
      assert.equal(removeTokens(paths.spotify), false);

      writeTokens(paths.spotify, { access_token: "abc", refresh_token: "def" });
      const loaded = readTokens(paths.spotify);
      assert.deepEqual(loaded, { access_token: "abc", refresh_token: "def" });

      assert.equal(removeTokens(paths.spotify), true);
      assert.equal(readTokens(paths.spotify), null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
