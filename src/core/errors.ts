/** User-facing errors (pure). */

export interface LaunchsetErrorOptions {
  /** What the user can do about it, shown under the message. */
  hint?: string;
  cause?: unknown;
}

/**
 * A failure the user can act on: the message says what is wrong and where (file, field,
 * line), `hint` says what to do. `code` is a stable kebab-case identifier for tests,
 * JSON output and the action's job summary.
 */
export class LaunchsetError extends Error {
  readonly code: string;
  readonly hint?: string;

  constructor(code: string, message: string, options: LaunchsetErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "LaunchsetError";
    this.code = code;
    if (options.hint !== undefined) this.hint = options.hint;
  }
}

/**
 * Marks error classes outside core that say what went wrong themselves (git, GitHub, verify
 * and stamp errors): {@link describeError} treats them as expected, not as bugs.
 */
export const EXPECTED_ERROR: unique symbol = Symbol.for("launchset.expected-error");

/** True for errors meant for the user (as opposed to bugs). */
export function isLaunchsetError(error: unknown): error is LaunchsetError {
  return error instanceof LaunchsetError;
}

/** The message of an error, or the thrown value as text. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The message with the error's hint on a `Hint:` line, for warnings that quote an error. */
export function messageWithHint(error: unknown): string {
  const { message, hint } = describeError(error);
  return hint ? `${message}\nHint: ${hint}` : message;
}

/** How a failure is shown: the message, the hint (once), and whether it's a known failure. */
export interface DescribedError {
  message: string;
  hint?: string;
  /** False for anything that looks like a bug in launchset (no hint, not a known error type). */
  expected: boolean;
}

/** A hint embedded in the message (`…\nHint: …`), as errors from before hints were apart. */
const EMBEDDED_HINT = /\nHint: /;

/**
 * The hint for a file system error that comes from where launchset runs, not from launchset:
 * no permission for a file (in CI, a checkout or artifact owned by another user than the job's
 * image runs as), a read-only file system, a full disk. Undefined for other errors: `ENOENT` (a
 * missing file may well be launchset's mistake), and a permission error without a file (a
 * socket).
 */
export function systemErrorHint(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const { code, path } = error as { code?: unknown; path?: unknown };
  const file = typeof path === "string" && path !== "" ? path : undefined;
  switch (code) {
    case "EACCES":
    case "EPERM":
      return file
        ? `The user running launchset can't access ${file} (no permission for the file or its folder). In CI this happens when the checkout or an artifact belongs to another user than the one the job runs as: run the job as that user, or make the files writable for it.`
        : undefined;
    case "EROFS":
      return file ? `The file system is read-only, so launchset can't change ${file}.` : undefined;
    case "ENOSPC":
    case "EDQUOT":
      return "The disk is full (or over its quota). Free some space where launchset runs, then run it again.";
    default:
      return undefined;
  }
}

/**
 * The message and hint of any thrown value. The error's own `hint` wins; a hint embedded in
 * the message is split off, so it's shown once either way. A file system error from the
 * environment ({@link systemErrorHint}) is expected, with a hint on what to do.
 */
export function describeError(error: unknown): DescribedError {
  const text = errorMessage(error);
  const match = EMBEDDED_HINT.exec(text);
  const message = match ? text.slice(0, match.index) : text;
  const embedded = match ? text.slice(match.index + match[0].length).trim() : "";
  const own = (error as { hint?: unknown } | null | undefined)?.hint;
  const system = systemErrorHint(error);
  const hint = typeof own === "string" && own.trim() !== "" ? own.trim() : embedded || system || "";
  const expected =
    error instanceof LaunchsetError ||
    system !== undefined ||
    (typeof error === "object" && error !== null && (EXPECTED_ERROR in error || "hint" in error));
  return hint ? { message, hint, expected } : { message, expected };
}
