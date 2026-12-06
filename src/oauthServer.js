import http from "node:http";
import { AuthError, ConfigError } from "./errors.js";

const HTML_TEMPLATE = (title, message) => `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${title}</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 520px; margin: 12vh auto; padding: 0 24px; color: #111; }
    h1 { font-size: 1.4rem; margin-bottom: 0.5rem; }
    p { color: #444; line-height: 1.5; }
  </style>
</head>
<body>
  <h1>${title}</h1>
  <p>${message}</p>
</body>
</html>`;

/**
 * Start a temporary local HTTP server to capture an OAuth2 authorization code
 * from the configured redirect URI, verifying the CSRF `state` parameter.
 *
 * @param {{
 *   redirectUri: string,
 *   expectedState: string,
 *   provider: "spotify" | "youtube",
 *   timeoutMs?: number
 * }} options
 * @returns {Promise<{ code: string, close: () => Promise<void> }>}
 */
export function startOAuthCallbackServer({
  redirectUri,
  expectedState,
  provider,
  timeoutMs = 120_000,
}) {
  const url = new URL(redirectUri);
  if (url.protocol !== "http:") {
    throw new ConfigError(
      `Local CLI OAuth server requires an http:// redirect URI (received "${redirectUri}").`
    );
  }

  const hostname = url.hostname || "127.0.0.1";
  const port = Number(url.port || 80);
  const callbackPath = url.pathname || "/callback";

  return new Promise((resolveStart, rejectStart) => {
    let settled = false;
    let timeoutHandle = null;
    let resolveCode;
    let rejectCode;

    const codePromise = new Promise((res, rej) => {
      resolveCode = res;
      rejectCode = rej;
    });

    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || "/", `http://${hostname}:${port}`);

      if (reqUrl.pathname !== callbackPath) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("Not found");
        return;
      }

      const errorParam = reqUrl.searchParams.get("error");
      const stateParam = reqUrl.searchParams.get("state");
      const codeParam = reqUrl.searchParams.get("code");

      const finish = (statusCode, title, body, err, code) => {
        res.writeHead(statusCode, {
          "Content-Type": "text/html; charset=utf-8",
          Connection: "close",
        });
        res.end(HTML_TEMPLATE(title, body));

        if (!settled) {
          settled = true;
          clearTimeout(timeoutHandle);
          closeServer().finally(() => {
            if (err) rejectCode(err);
            else resolveCode(code);
          });
        }
      };

      if (errorParam) {
        finish(
          400,
          "Authentication Cancelled",
          `Authorization was denied (${escapeHtml(errorParam)}). You can close this tab.`,
          new AuthError(`OAuth authorization failed: ${errorParam}`, provider)
        );
        return;
      }

      if (!stateParam || stateParam !== expectedState) {
        finish(
          400,
          "Invalid OAuth State",
          "CSRF state verification failed. Please retry authentication from the CLI.",
          new AuthError("OAuth state mismatch; authentication aborted.", provider)
        );
        return;
      }

      if (!codeParam) {
        finish(
          400,
          "Missing Authorization Code",
          "No authorization code was returned by the provider.",
          new AuthError("OAuth callback did not include an authorization code.", provider)
        );
        return;
      }

      finish(
        200,
        "Authentication Complete",
        "You may close this browser tab and return to your terminal.",
        null,
        codeParam
      );
    });

    const closeServer = () =>
      new Promise((res) => {
        server.close(() => res());
        server.closeAllConnections?.();
      });

    server.once("error", (err) => {
      clearTimeout(timeoutHandle);
      if (!settled) {
        settled = true;
        rejectStart(
          new AuthError(
            `Could not bind local OAuth callback server on ${hostname}:${port}: ${err.message}`,
            provider,
            { cause: err }
          )
        );
      }
    });

    server.listen(port, hostname, () => {
      timeoutHandle = setTimeout(() => {
        if (!settled) {
          settled = true;
          closeServer().finally(() => {
            rejectCode(
              new AuthError(
                `Timed out waiting for ${provider} OAuth callback after ${Math.round(timeoutMs / 1000)}s.`,
                provider
              )
            );
          });
        }
      }, timeoutMs);

      resolveStart({
        waitForCode: () => codePromise,
        close: closeServer,
      });
    });
  });
}

function escapeHtml(input) {
  return String(input)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
