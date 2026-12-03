/**
 * Writing a file that may belong to another user: in CI, a checkout or an artifact the GitLab
 * runner made as root, in a job whose image runs as another user (cimg/android runs as
 * circleci).
 */

import { randomBytes } from "node:crypto";
import { chmod, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/** Errors of a file the user can't write in place: owned by another user, or read-only. */
const NOT_WRITABLE = new Set(["EACCES", "EPERM"]);

const errorCode = (error: unknown): string | undefined =>
  (error as NodeJS.ErrnoException | null | undefined)?.code;

/**
 * Write `content` to `path`. In place first, so ownership, mode and hard links stay as they
 * were. A file the user can't write in place is replaced instead: a temporary file in the same
 * folder, with the file's mode, renamed over it. When that fails too (the folder isn't
 * writable either), the in-place write's error is thrown, so it names the file.
 */
export async function writeOrReplace(path: string, content: string | Uint8Array): Promise<void> {
  try {
    await writeFile(path, content);
    return;
  } catch (error) {
    if (!NOT_WRITABLE.has(errorCode(error) ?? "")) throw error;
    const target = await realpath(path).catch(() => path);
    const temp = join(
      dirname(target),
      `.${basename(target)}.${randomBytes(4).toString("hex")}.tmp`,
    );
    try {
      const mode = (await stat(target)).mode & 0o777;
      await writeFile(temp, content);
      // Read-only stays read-only for others, but the new owner can write it again.
      await chmod(temp, mode | 0o200);
      await rename(temp, target);
    } catch {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}
