import fs from "node:fs";
import path from "node:path";
import { AuthError } from "./errors.js";

/**
 * Resolve standard token file paths inside the configured token directory.
 * @param {string} [tokenDir=process.cwd()]
 * @returns {{ spotify: string, youtube: string }}
 */
export function getTokenPaths(tokenDir = process.cwd()) {
  return {
    spotify: path.join(tokenDir, "spotify_tokens.json"),
    youtube: path.join(tokenDir, "yt_tokens.json"),
  };
}

/**
 * Read a JSON token file from disk. Returns null if the file does not exist.
 * @param {string} filePath
 * @returns {Record<string, any> | null}
 */
export function readTokens(filePath) {
  if (!fs.existsSync(filePath)) {
    return null;
  }

  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Token file must contain a JSON object");
    }
    return parsed;
  } catch (error) {
    throw new AuthError(
      `Failed to read token file "${filePath}": ${error.message}`,
      undefined,
      { cause: error }
    );
  }
}

/**
 * Persist OAuth tokens to disk with owner-only file permissions (0600).
 * @param {string} filePath
 * @param {Record<string, any>} tokens
 */
export function writeTokens(filePath, tokens) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  fs.writeFileSync(filePath, `${JSON.stringify(tokens, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
}

/**
 * Delete a persisted token file if it exists.
 * @param {string} filePath
 * @returns {boolean} True if a file was removed, false if it did not exist.
 */
export function removeTokens(filePath) {
  if (!fs.existsSync(filePath)) {
    return false;
  }
  fs.unlinkSync(filePath);
  return true;
}
