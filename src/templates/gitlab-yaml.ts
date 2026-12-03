/**
 * Small helpers for the GitLab CI files launchset writes (`gitlab.ts`, `gitlab-child.ts`):
 * parsing GitLab YAML (with its `!reference` tag), quoting YAML and shell values, turning branch
 * globs and labels into RE2 patterns for `rules: if:`, and the CLI install lines. Pure.
 */

import { isDeepStrictEqual } from "node:util";
import { type ParseOptions, parse as parseYaml, type SchemaOptions, YAMLSeq } from "yaml";
import { LaunchsetError } from "../core/errors.ts";
import { packageVersion } from "../init/package-files.ts";

// ---------------------------------------------------------------------------
// Parsing

/** A GitLab `!reference [job, key, ...]` tag, as parsed by {@link parseGitLabYaml}. */
export class GitLabReference {
  readonly path: unknown[];
  constructor(path: unknown[]) {
    this.path = path;
  }
}

const REFERENCE_TAG = {
  tag: "!reference",
  collection: "seq" as const,
  resolve: (value: unknown) =>
    new GitLabReference(value instanceof YAMLSeq ? (value.toJSON() as unknown[]) : []),
};

/** The custom tags of GitLab CI YAML (`!reference`), for parsing it with `yaml` directly. */
export const GITLAB_CUSTOM_TAGS = [REFERENCE_TAG];

// `merge`: GitLab resolves `<<: *anchor` merge keys (YAML 1.1), which the core schema doesn't.
const GITLAB_YAML: ParseOptions & SchemaOptions = {
  strict: true,
  customTags: GITLAB_CUSTOM_TAGS,
  merge: true,
};

/** Parse GitLab CI YAML; `!reference` sequences become {@link GitLabReference}s. Throws on errors. */
export function parseGitLabYaml(text: string): unknown {
  return parseYaml(text, GITLAB_YAML);
}

/** Throws a LaunchsetError when a rendered GitLab file doesn't parse. */
export function checkGitLabYaml(path: string, content: string): void {
  try {
    parseGitLabYaml(content);
  } catch (error) {
    throw new LaunchsetError(
      "template-invalid-yaml",
      `The generated ${path} is not valid YAML: ${(error as Error).message}`,
      {
        hint: "A value from launchset.config (a branch pattern, label or target name) may contain characters YAML can't take in this position.",
        cause: error,
      },
    );
  }
}

// ---------------------------------------------------------------------------
// Quoting

const parsesTo = (text: string, expected: unknown): boolean => {
  try {
    return isDeepStrictEqual(parseYaml(text), expected);
  } catch {
    return false;
  }
};

/** A YAML block-context scalar: plain when it reads back unchanged, else double-quoted (JSON). */
export function yamlScalar(value: string): string {
  if (value !== "" && value.trim() === value && !value.includes("\n")) {
    if (parsesTo(`k: ${value}`, { k: value })) return value;
  }
  return JSON.stringify(value);
}

/** A YAML scalar inside a flow sequence (`[a, b]`): plain when safe, else double-quoted. */
export function yamlFlowScalar(value: string): string {
  if (/^[A-Za-z0-9._/-]+$/.test(value) && parsesTo(`[${value}]`, [value])) return value;
  return JSON.stringify(value);
}

/** One POSIX shell word: as is when it has no special characters, else single-quoted. */
export function shellWord(value: string): string {
  if (/^[A-Za-z0-9._/@%+=:,-]+$/.test(value)) return value;
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

// ---------------------------------------------------------------------------
// RE2 patterns for `rules: if:`

/**
 * Escape text for a GitLab `=~ /.../` pattern (RE2): regex metacharacters, the `/` that ends the
 * pattern, and `@` (GitLab reads it as the start of a ref's project path; its docs say to write
 * `\x40`).
 */
export function re2Escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&").replaceAll("@", "\\x40");
}

const EXTGLOB = /^[@!+*?]\(/;

/** The body of {@link branchGlobRe2} without anchors, or `undefined` when RE2 can't say it. */
function globBody(glob: string): string | undefined {
  let out = "";
  let i = 0;
  while (i < glob.length) {
    const char = glob[i] as string;
    const rest = glob.slice(i);
    if (EXTGLOB.test(rest)) return undefined;
    if (char === "\\" && i + 1 < glob.length) {
      out += re2Escape(glob[i + 1] as string);
      i += 2;
    } else if (rest === "/**") {
      out += "(?:\\/.*)?";
      i += 3;
    } else if (rest.startsWith("**/")) {
      out += "(?:.*\\/)?";
      i += 3;
    } else if (rest.startsWith("**")) {
      out += ".*";
      i += 2;
    } else if (char === "*") {
      out += "[^\\/]*";
      i += 1;
    } else if (char === "?") {
      out += "[^\\/]";
      i += 1;
    } else if (char === "[") {
      const end = glob.indexOf("]", i + 2);
      if (end === -1) {
        out += re2Escape(char);
        i += 1;
        continue;
      }
      let inner = glob.slice(i + 1, end);
      const negate = inner.startsWith("!") || inner.startsWith("^");
      if (negate) inner = inner.slice(1);
      out += `[${negate ? "^" : ""}${inner.replace(/[\\/[\]]/g, "\\$&")}]`;
      i = end + 1;
    } else if (char === "{") {
      const end = glob.indexOf("}", i);
      const inner = end === -1 ? "" : glob.slice(i + 1, end);
      if (end === -1 || inner.includes("{")) {
        out += re2Escape(char);
        i += 1;
        continue;
      }
      const alternatives = inner.split(",").map(globBody);
      if (alternatives.some((alt) => alt === undefined)) return undefined;
      out += `(?:${alternatives.join("|")})`;
      i = end + 1;
    } else {
      out += re2Escape(char);
      i += 1;
    }
  }
  return out;
}

/**
 * An RE2 pattern (between the `/`s) for a branch glob as launchset matches it (picomatch: `*` and
 * `?` stay within one `/` segment, `**` crosses them, `{a,b}` and `[abc]` work). Extglobs
 * (`!(x)`, `+(x)`, ...) have no RE2 form: they become their literal prefix followed by anything,
 * a superset that is safe here because launchset itself decides precisely and skips a branch
 * that doesn't match.
 */
export function branchGlobRe2(glob: string): string {
  const body = globBody(glob);
  if (body !== undefined) return `^${body}$`;
  const wildcard = glob.search(/[*?[{\\]|[@!+]\(/);
  const prefix = glob.slice(0, wildcard === -1 ? glob.length : wildcard);
  return `^${re2Escape(prefix)}.*$`;
}

/** The RE2 pattern for `maintenanceBranches` (its `*` stands for `<major>.<minor>`). */
export function maintenanceRe2(pattern: string): string {
  const [before = "", after = ""] = pattern.split("*");
  return `^${re2Escape(before)}(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)${re2Escape(after)}$`;
}

/** The RE2 pattern for one label in `CI_MERGE_REQUEST_LABELS` (comma-separated names). */
export function labelRe2(label: string): string {
  return `(^|,)${re2Escape(label)}(,|$)`;
}

const PLAIN_BRANCH = /^[A-Za-z0-9._/-]+$/;

/**
 * A `rules: if:` expression: `variable` equals the branch, or matches the branch glob. A glob
 * without wildcards is a string comparison (`$CI_COMMIT_BRANCH == "main"`).
 */
export function branchCondition(variable: string, glob: string): string {
  if (PLAIN_BRANCH.test(glob)) return `${variable} == "${glob}"`;
  return `${variable} =~ /${branchGlobRe2(glob)}/`;
}

/** `variable` is a maintenance branch. */
export function maintenanceCondition(variable: string, pattern: string): string {
  return `${variable} =~ /${maintenanceRe2(pattern)}/`;
}

/** A `- if: <expression>` rules entry (with optional extra keys, already rendered). */
export function ruleEntry(expression: string, extra: string[] = []): string {
  return [`- if: ${yamlScalar(expression)}`, ...extra.map((line) => `  ${line}`)].join("\n");
}

// ---------------------------------------------------------------------------
// Installing the CLI in a job

/** The npm package of the CLI. */
export const CLI_PACKAGE = "launchset";

/** `launchset@<this version>`: what a job installs unless LAUNCHSET_CLI says else. */
export function defaultCliSpec(): string {
  const version = packageVersion();
  return version === "unknown" ? CLI_PACKAGE : `${CLI_PACKAGE}@${version}`;
}

// Keep the package and version anchored so ranges and tarball URLs use the CLI on PATH.
// This expression is shared by POSIX grep -E and PowerShell -match.
const PACKAGE_NAME = "[A-Za-z0-9_~-][A-Za-z0-9._~-]*";
const VERSION_SUFFIX = "[A-Za-z0-9-]+([.][A-Za-z0-9-]+)*";
const EXACT_CLI_SPEC = `^(@${PACKAGE_NAME}/)?${PACKAGE_NAME}@([0-9]+[.][0-9]+[.][0-9]+(-${VERSION_SUFFIX})?([+]${VERSION_SUFFIX})?)$`;

/**
 * The script lines that install the CLI (`$LAUNCHSET_CLI`) unless the runner already has it: the
 * exact version when `$LAUNCHSET_CLI` names one (`launchset@1.4.0`), else (a tag, a range, a
 * URL) any `launchset` on the PATH. A runner that keeps npm's global folder between jobs (a shell
 * executor) would otherwise keep running the first version it installed. When the install fails
 * but the runner has a `launchset` (npm's global folder belongs to an admin), the job warns and
 * uses that one, as it did before the version check. POSIX sh; each line is one command, so a
 * failure fails the job.
 */
export const INSTALL_LINES = [
  [
    `if printf '%s\\n' "$LAUNCHSET_CLI" | grep -Eq '${EXACT_CLI_SPEC}'; then`,
    // biome-ignore lint/suspicious/noTemplateCurlyInString: POSIX parameter expansion.
    '[ "$(launchset --version 2>/dev/null)" = "${LAUNCHSET_CLI##*@}" ];',
    "else command -v launchset >/dev/null 2>&1; fi",
    '|| npm install --global --no-fund --no-audit --loglevel=error "$LAUNCHSET_CLI"',
    '|| { command -v launchset >/dev/null 2>&1 && echo "warning: could not install $LAUNCHSET_CLI, so this job runs launchset $(launchset --version) from the PATH" >&2; }',
  ].join(" "),
  "launchset --version",
];

// ---------------------------------------------------------------------------
// PowerShell (a Windows runner, `gitlab.shell: powershell`)

/**
 * After a native command (launchset, npm, git): stop the job with its exit code when it failed.
 * GitLab's runner doesn't stop a PowerShell script for a failing native command on every
 * PowerShell version, so launchset checks `$LASTEXITCODE` itself.
 */
export const PS_CHECK = "if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }";

/** A PowerShell command line followed by {@link PS_CHECK}. */
export function psChecked(command: string): string {
  return `${command}; ${PS_CHECK}`;
}

/**
 * One PowerShell argument: bare when it can't be read as anything else, else single-quoted.
 * PowerShell also takes the typographic single quotes (U+2018 to U+201B) as quotes: all of them
 * are doubled inside the quotes.
 */
export function psWord(value: string): string {
  if (/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value)) return value;
  return psQuote(value);
}

/** A single-quoted PowerShell string (no expansion); quote characters are doubled. */
export function psQuote(value: string): string {
  return `'${value.replace(/['\u2018-\u201B]/g, "$&$&")}'`;
}

const PS_FIND = "Get-Command launchset -ErrorAction SilentlyContinue";

/**
 * {@link INSTALL_LINES} for PowerShell (the same version check). npm's global folder may be
 * missing from the runner's PATH (a service account): then it is added for this job, so the new
 * `launchset` is found.
 */
export const POWERSHELL_INSTALL_LINES = [
  [
    `if (-not (${PS_FIND}) -or ($env:LAUNCHSET_CLI -match '${EXACT_CLI_SPEC}' -and "$(launchset --version)" -cne $Matches[2])) {`,
    'try { npm install --global --no-fund --no-audit --loglevel=error "$env:LAUNCHSET_CLI"; $installFailed = $LASTEXITCODE -ne 0 }',
    `catch { if (-not (${PS_FIND})) { throw }; Write-Warning $_; $installFailed = $true };`,
    `if ($installFailed) { if (-not (${PS_FIND})) { exit $LASTEXITCODE };`,
    'Write-Warning "could not install $env:LAUNCHSET_CLI, so this job runs launchset $(launchset --version) from the PATH" } }',
  ].join(" "),
  `if (-not (${PS_FIND})) { $env:Path = "$(npm prefix --global);$env:Path" }`,
  psChecked("launchset --version"),
];

/** {@link INSTALL_LINES} as YAML sequence items. */
export function installItems(): string {
  return INSTALL_LINES.map((line) => `- ${yamlScalar(line)}`).join("\n");
}
