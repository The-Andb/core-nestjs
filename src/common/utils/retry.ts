const { getLogger } = require('andb-logger');

const logger = getLogger({ logName: 'RetryUtil' });

/**
 * Error codes/patterns that indicate a transient, network-style failure
 * (dropped connection, timeout, etc.) rather than a real SQL problem.
 *
 * Sourced from what the drivers in src/modules/driver actually throw:
 * - mysql2 (src/modules/driver/mysql/mysql.driver.ts) surfaces Node socket
 *   errors (ECONNRESET, ETIMEDOUT, ECONNREFUSED, EPIPE) and its own
 *   'PROTOCOL_CONNECTION_LOST' code when the server drops an idle connection.
 * - pg (src/modules/driver/postgres/postgres.driver.ts) surfaces the same
 *   Node socket error codes, plus messages like "Connection terminated
 *   unexpectedly" / "Client has encountered a connection error".
 *
 * Deliberately does NOT match generic SQL errors (syntax errors, constraint
 * violations, duplicate-object errors) — those should fail immediately, not
 * be retried.
 */
const TRANSIENT_ERROR_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'EPIPE',
  'PROTOCOL_CONNECTION_LOST',
]);

const TRANSIENT_MESSAGE_PATTERNS = [
  /connection terminated/i,
  /connection is closed/i,
  /connection lost/i,
  /read econnreset/i,
];

/**
 * True if `err` looks like a transient, connection-level failure that is
 * safe to retry, as opposed to a real SQL error (syntax, constraint,
 * duplicate object, etc.) that should fail immediately.
 */
export function isTransientError(err: any): boolean {
  if (!err) return false;
  const code = err.code || err.errno;
  if (code && TRANSIENT_ERROR_CODES.has(String(code))) return true;

  const message = String(err.message || '');
  return TRANSIENT_MESSAGE_PATTERNS.some((pattern) => pattern.test(message));
}

export interface RetryOptions {
  /** Maximum number of attempts, including the first. Default 3. */
  maxAttempts?: number;
  /** Base delay in ms before the first retry. Default 200ms. */
  baseDelayMs?: number;
  /** Multiplier applied to the delay after each retry. Default 2 (exponential backoff). */
  backoffFactor?: number;
  /** Predicate deciding whether a given error should be retried. Defaults to isTransientError. */
  shouldRetry?: (err: any) => boolean;
  /** Optional label used in log messages. */
  label?: string;
}

/**
 * M3: retry-with-backoff wrapper. Only retries errors for which
 * `shouldRetry` (default: isTransientError) returns true — everything else
 * is rethrown immediately on the first attempt.
 */
export async function retryWithBackoff<T>(
  fn: () => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const {
    maxAttempts = 3,
    baseDelayMs = 200,
    backoffFactor = 2,
    shouldRetry = isTransientError,
    label = 'operation',
  } = options;

  let attempt = 0;
  let delay = baseDelayMs;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    attempt++;
    try {
      return await fn();
    } catch (err: any) {
      const isLastAttempt = attempt >= maxAttempts;
      if (!shouldRetry(err) || isLastAttempt) {
        throw err;
      }
      logger.warn(
        `[Retry] ${label} failed with transient error (attempt ${attempt}/${maxAttempts}): ${err.message}. Retrying in ${delay}ms...`,
      );
      await new Promise((resolve) => setTimeout(resolve, delay));
      delay *= backoffFactor;
    }
  }
}
