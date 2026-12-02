/**
 * The files of the CLI's `--ci` mode and whether it is on: plan.json, launchset.env,
 * launchset.sh, launchset.ps1 and the GitLab child pipeline, each with the variable that renames it. Used by
 * `ci-output.ts`, which writes them, and by `run.ts`, which tells git they are launchset's own.
 */

import { randomBytes } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { LaunchsetError } from "../core/errors.ts";
import { ciFromEnv, ciProfile } from "../core/hosts.ts";
import { DEFAULT_CHILD_FILE } from "../templates/gitlab-child.ts";
import type { CliIo } from "./io.ts";

/** Each `--ci` file: the variable that names it, and its default name. */
const CI_FILES = {
  plan: ["LAUNCHSET_PLAN_FILE", "plan.json"],
  dotenv: ["LAUNCHSET_DOTENV", "launchset.env"],
  shell: ["LAUNCHSET_SHELL_ENV", "launchset.sh"],
  powershell: ["LAUNCHSET_POWERSHELL_ENV", "launchset.ps1"],
  child: ["LAUNCHSET_CHILD_PIPELINE", DEFAULT_CHILD_FILE],
} as const;

export type CiFile = keyof typeof CI_FILES;

/** Whether `--ci` is on: the flag, else whether the CI that runs launchset turns it on (GitLab CI). */
export function ciEnabled(io: CliIo, opts: { ci?: boolean | undefined }): boolean {
  if (opts.ci !== undefined) return opts.ci;
  const ci = ciFromEnv(io.env);
  return ci !== undefined && ciProfile(ci).ciFilesByDefault;
}

/** The name of a `--ci` file as configured (relative to the shell's folder, or absolute). */
export function ciFileName(io: CliIo, which: CiFile): string {
  const [variable, fallback] = CI_FILES[which];
  return io.env[variable]?.trim() || fallback;
}

/** The absolute path of a `--ci` file. */
export function ciFilePath(io: CliIo, which: CiFile): string {
  return resolve(io.cwd, ciFileName(io, which));
}

/** Every `--ci` file's absolute path. */
export function ciFilePaths(io: CliIo): string[] {
  return (Object.keys(CI_FILES) as CiFile[]).map((which) => ciFilePath(io, which));
}

const errorCode = (error: unknown): string | undefined =>
  (error as NodeJS.ErrnoException | null | undefined)?.code;

/** A file the job's user can't write in place: owned by another user, or read-only. */
const NOT_WRITABLE = new Set(["EACCES", "EPERM"]);

function cantWrite(which: CiFile, path: string, error: unknown): LaunchsetError {
  const [variable] = CI_FILES[which];
  const reason =
    errorCode(error) === "ENOENT"
      ? `its folder ${dirname(path)} doesn't exist`
      : NOT_WRITABLE.has(errorCode(error) ?? "")
        ? `neither the file nor its folder ${dirname(path)} is writable for this user`
        : (error as Error).message;
  return new LaunchsetError("ci-file-unwritable", `can't write ${path}: ${reason}`, {
    cause: error,
    hint: `launchset writes it in --ci mode. Make the file or its folder writable for the job's user (a job whose image runs as another user than the job that made the file as an artifact can't write the file itself), or set ${variable} to a path it can write.`,
  });
}

/**
 * The text of a `--ci` file, or "" when there is none yet (a file it can't read is an error
 * that names it).
 */
export async function readCiFile(io: CliIo, which: CiFile): Promise<string> {
  const path = ciFilePath(io, which);
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return "";
    const [variable] = CI_FILES[which];
    throw new LaunchsetError("ci-file-unreadable", `can't read ${path}`, {
      cause: error,
      hint: `launchset merges its variables with what earlier commands of the job wrote there. Make it readable for the job's user, or set ${variable} to another path.`,
    });
  }
}

/**
 * Write a `--ci` file. One the job's user can't write in place (an artifact the GitLab runner
 * unpacked as root, in a job whose image runs as another user) is replaced instead: a
 * temporary file in the same folder, renamed over it. Fails with an error naming the file when
 * the folder isn't writable either.
 */
export async function writeCiFile(io: CliIo, which: CiFile, content: string): Promise<void> {
  const path = ciFilePath(io, which);
  try {
    await writeFile(path, content, "utf8");
    return;
  } catch (error) {
    if (!NOT_WRITABLE.has(errorCode(error) ?? "")) throw cantWrite(which, path, error);
  }
  const temp = join(dirname(path), `.${basename(path)}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    await writeFile(temp, content, "utf8");
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw cantWrite(which, path, error);
  }
}
