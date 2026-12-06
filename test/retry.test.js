import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ApiError, AuthError, QuotaExceededError } from "../src/errors.js";
import { startOAuthCallbackServer } from "../src/oauthServer.js";
import { withRetry } from "../src/retry.js";

describe("withRetry", () => {
  it("retries transient 5xx and 429 errors using Retry-After", async () => {
    const delays = [];
    let attempts = 0;

    const result = await withRetry(
      async () => {
        attempts += 1;
        if (attempts === 1) {
          const err = new ApiError("Rate limited", "spotify", 429);
          err.retryAfterMs = 1500;
          throw err;
        }
        if (attempts === 2) {
          throw new ApiError("Upstream error", "spotify", 503);
        }
        return "ok";
      },
      {
        maxRetries: 3,
        baseDelayMs: 100,
        sleepFn: async (ms) => {
          delays.push(ms);
        },
      }
    );

    assert.equal(result, "ok");
    assert.equal(attempts, 3);
    assert.deepEqual(delays, [1500, 200]);
  });

  it("does not retry AuthError or QuotaExceededError", async () => {
    let attempts = 0;
    await assert.rejects(
      () =>
        withRetry(
          async () => {
            attempts += 1;
            throw new QuotaExceededError("Quota exceeded", "youtube");
          },
          { maxRetries: 3, sleepFn: async () => {} }
        ),
      QuotaExceededError
    );
    assert.equal(attempts, 1);

    attempts = 0;
    await assert.rejects(
      () =>
        withRetry(
          async () => {
            attempts += 1;
            throw new AuthError("Unauthorized", "spotify");
          },
          { maxRetries: 3, sleepFn: async () => {} }
        ),
      AuthError
    );
    assert.equal(attempts, 1);
  });
});

describe("startOAuthCallbackServer", () => {
  it("captures authorization code when state matches", async () => {
    const port = 18881;
    const server = await startOAuthCallbackServer({
      redirectUri: `http://127.0.0.1:${port}/callback`,
      expectedState: "state-123",
      provider: "spotify",
      timeoutMs: 5000,
    });

    const codePromise = server.waitForCode();
    const res = await fetch(`http://127.0.0.1:${port}/callback?code=auth-xyz&state=state-123`);
    assert.equal(res.status, 200);
    assert.equal(await codePromise, "auth-xyz");
  });

  it("rejects on CSRF state mismatch", async () => {
    const port = 18882;
    const server = await startOAuthCallbackServer({
      redirectUri: `http://127.0.0.1:${port}/callback`,
      expectedState: "expected",
      provider: "youtube",
      timeoutMs: 5000,
    });

    const assertion = assert.rejects(() => server.waitForCode(), AuthError);
    const res = await fetch(`http://127.0.0.1:${port}/callback?code=auth-xyz&state=wrong`);
    assert.equal(res.status, 400);
    await assertion;
  });
});
