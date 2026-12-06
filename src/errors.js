/**
 * Base application error with a stable machine-readable error code.
 */
export class AppError extends Error {
  /**
   * @param {string} message
   * @param {string} [code="APP_ERROR"]
   * @param {{ cause?: unknown }} [options]
   */
  constructor(message, code = "APP_ERROR", options = {}) {
    super(message, options);
    this.name = this.constructor.name;
    this.code = code;
  }
}

/**
 * Raised when required environment variables or CLI arguments are missing/invalid.
 */
export class ConfigError extends AppError {
  constructor(message, options = {}) {
    super(message, "CONFIG_ERROR", options);
  }
}

/**
 * Raised when OAuth credentials or tokens are missing, expired, or rejected.
 */
export class AuthError extends AppError {
  /**
   * @param {string} message
   * @param {"spotify"|"youtube"|"oauth"} [provider]
   * @param {{ cause?: unknown }} [options]
   */
  constructor(message, provider, options = {}) {
    super(message, "AUTH_ERROR", options);
    this.provider = provider;
  }
}

/**
 * Raised when an upstream HTTP/API call fails.
 */
export class ApiError extends AppError {
  /**
   * @param {string} message
   * @param {"spotify"|"youtube"} provider
   * @param {number} [status=500]
   * @param {{ cause?: unknown }} [options]
   */
  constructor(message, provider, status = 500, options = {}) {
    super(message, "API_ERROR", options);
    this.provider = provider;
    this.status = status;
  }
}

/**
 * Raised when an upstream API quota limit is exhausted.
 */
export class QuotaExceededError extends ApiError {
  /**
   * @param {string} message
   * @param {"spotify"|"youtube"} provider
   * @param {{ cause?: unknown }} [options]
   */
  constructor(message, provider, options = {}) {
    super(message, provider, 403, options);
    this.code = "QUOTA_EXCEEDED";
  }
}
