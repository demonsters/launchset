import { spawnSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { exitCodeFor, reportError, UsageError } from "../../src/cli/errors.ts";
import type { CliIo } from "../../src/cli/io.ts";
import { LaunchsetError } from "../../src/core/errors.ts";
import { GitHubError } from "../../src/forge/github/errors.ts";
import { GitError } from "../../src/git/index.ts";
import { shCheckout } from "../../src/templates/gitlab-child.ts";
import { VerifyError } from "../../src/verify/types.ts";
import { cloneRepo, setWritable } from "../git/helpers.ts";
import { cli, fixtureRepo, xcconfig } from "./helpers.ts";

function report(error: unknown, env: CliIo["env"] = {}): string {
  let stderr = "";
  reportError(
    {
      stdout: () => {},
      stderr: (t) => {
        stderr += t;
      },
      env,
      isTTY: false,
      cwd: "/",
    },
    error,
  );
  return stderr;
}

const count = (text: string, needle: string) => text.split(needle).length - 1;

describe("error reporting", () => {
  it("treats Git, GitHub and Verify errors as expected, with the hint once", () => {
    const git = new GitError(
      "git push failed: rejected\nHint: pull first",
      "git push",
      "rejected",
      1,
      "pull first",
    );
    const text = report(git);
    expect(text).toBe("error: git push failed: rejected\nhint: pull first\n");

    const github = new GitHubError(
      "GitHub API POST /x failed (403): nope\nHint: grant pull requests: write",
      403,
      "POST /x",
      "grant pull requests: write",
    );
    expect(report(github)).toBe(
      "error: GitHub API POST /x failed (403): nope\nhint: grant pull requests: write\n",
    );

    const verify = new VerifyError("Google Play says the build number is taken");
    const verifyText = report(verify);
    expect(verifyText).toBe("error: Google Play says the build number is taken\n");
    expect(verifyText).not.toContain("bug");
  });

  it("splits an embedded hint even without a hint property", () => {
    const text = report(new Error("something failed\nHint: do this"));
    expect(text).toBe("error: something failed\nhint: do this\n");
    expect(count(text, "do this")).toBe(1);
  });

  it("gives the bug hint only to unexpected errors", () => {
    expect(report(new TypeError("x is undefined"))).toContain("looks like a bug");
    expect(report(new LaunchsetError("c", "bad"))).not.toContain("bug");
    expect(report(Object.assign(new Error("odd"), { hint: "try this" }))).toBe(
      "error: odd\nhint: try this\n",
    );
  });

  it("explains file system errors instead of calling them a bug", () => {
    const denied = Object.assign(
      new Error("EACCES: permission denied, open '/builds/app/plan.json'"),
      { code: "EACCES", errno: -13, syscall: "open", path: "/builds/app/plan.json" },
    );
    const out = report(denied);
    expect(out).toContain("error: EACCES: permission denied, open '/builds/app/plan.json'\n");
    expect(out).toContain("hint: The user running launchset can't access /builds/app/plan.json");
    expect(out).not.toContain("bug");
    const full = Object.assign(new Error("ENOSPC: no space left on device, write"), {
      code: "ENOSPC",
      syscall: "write",
    });
    expect(report(full)).toContain("hint: The disk is full");
    // Other system errors may still be launchset's fault.
    const missing = Object.assign(new Error("ENOENT: no such file or directory, open 'x'"), {
      code: "ENOENT",
      syscall: "open",
      path: "x",
    });
    expect(report(missing)).toContain("looks like a bug");
    // A permission error that isn't about a file (a socket) gets no file hint.
    const socket = Object.assign(new Error("listen EACCES: permission denied 0.0.0.0:80"), {
      code: "EACCES",
      syscall: "listen",
      address: "0.0.0.0",
    });
    expect(report(socket)).not.toContain("can't access");
  });

  it("maps only usage errors to exit code 2", () => {
    expect(exitCodeFor(new UsageError("x"))).toBe(2);
    expect(exitCodeFor(new LaunchsetError("c", "x"))).toBe(1);
    expect(exitCodeFor(new Error("x"))).toBe(1);
  });
});

describe("usage errors exit 2", () => {
  it.each([
    [["status", "--since", "origin/main"], "--since only applies"],
    [["add", "--empty", "--bump", "minor"], "--empty means bump: none"],
    [
      ["stamp", "--target", "web", "--plan", "{}", "--version", "1.0.0"],
      "--plan can't be combined",
    ],
    [["add"], "add needs --bump"],
    [["mark", "--target", "web"], "mark needs a plan or a version"],
    [["verify", "--target", "web"], "verify needs the release plan"],
  ])("%j", async (argv, message) => {
    const f = fixtureRepo();
    const r = await cli(argv, { cwd: f.dir });
    expect(r.code).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain(message);
  });

  it("keeps real failures at exit 1", async () => {
    const f = fixtureRepo();
    const r = await cli(["status", "--require-changeset", "--since", "nope/ref"], { cwd: f.dir });
    expect(r.code).toBe(1);
  });
});

describe("flow messages are neutral between CLI and action", () => {
  it("mark and add errors name both the flags and the inputs", async () => {
    const { mark } = await import("../../src/flow/mark.ts");
    const { add } = await import("../../src/flow/add.ts");
    const { createContext } = await import("../../src/flow/context.ts");
    const f = fixtureRepo();
    const context = await createContext({ cwd: f.dir, env: {} });
    await expect(mark(context, { target: "web", fetch: false })).rejects.toThrow(
      "mark needs a plan or a version (CLI: --plan / --version; action: plan / version inputs)",
    );
    await expect(add(context, {})).rejects.toMatchObject({
      hint: expect.stringContaining("action: bump input"),
    });
  });
});

describe("init root", () => {
  function monorepo() {
    const f = fixtureRepo();
    f.repo.commit("add app", {
      "apps/web/package.json": `${JSON.stringify({ name: "web", version: "1.4.0" })}\n`,
    });
    return { ...f, sub: join(f.dir, "apps/web"), top: realpathSync(f.dir) };
  }

  it("sets up the git top-level folder when run in a subfolder, and says so", async () => {
    const { sub, top } = monorepo();
    const r = await cli(["init", "--detect", "--json"], { cwd: sub });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).detection.root).toBe(top);
    expect(r.stderr).toContain(`note: init sets up the repo root ${top}`);
    expect(r.stderr).toContain("--cwd");
  });

  it("says nothing at the top level", async () => {
    const { dir } = monorepo();
    const r = await cli(["init", "--detect", "--json"], { cwd: dir });
    expect(r.code).toBe(0);
    expect(r.stderr).toBe("");
  });

  it("sets up the subfolder with an explicit --cwd and warns about workflows", async () => {
    const { sub, dir, top } = monorepo();
    const r = await cli(["init", "--detect", "--json", "--cwd", "apps/web"], { cwd: dir });
    expect(r.code).toBe(0);
    expect(realpathSync(JSON.parse(r.stdout).detection.root)).toBe(realpathSync(sub));
    expect(r.stderr).toContain("warning:");
    expect(r.stderr).toContain(`subfolder of the repo ${top}`);
    expect(r.stderr).toContain("only runs workflows from the repo root");
  });

  it("documents --cwd for init", async () => {
    const r = await cli(["init", "--help"]);
    expect(r.stdout).toMatch(/--cwd <dir>\s+set up this folder \(default: the git repo root/);
  });
});

describe("plan --preview writes nothing", () => {
  it("doesn't reserve the prerelease tag", async () => {
    const f = fixtureRepo("1.4.0", {
      config: {
        targets: { web: { type: "web" } },
        preview: { branches: [{ branch: "next/*", prerelease: "alpha" }] },
      },
    });
    f.repo.checkout("-b", "next/login");
    f.repo.commit("feat", {
      ".launchset/brave-lions.md": "---\nbump: minor\n---\n\nAdd login\n",
    });
    f.repo.git("push", "--quiet", "origin", "next/login");
    const r = await cli(["plan", "--preview", "--run-number", "3"], { cwd: f.dir });
    expect(r.code).toBe(0);
    const plan = JSON.parse(r.stdout);
    expect(plan.tag).toBe("v1.5.0-alpha.0");
    expect(plan.channel).toBe("prerelease");
    expect(r.stderr).toContain("Tag: v1.5.0-alpha.0 (not reserved: dry run)");
    expect(f.repo.git("ls-remote", "--tags", "origin")).not.toContain("alpha");
    expect(f.repo.git("tag", "--list", "v1.5.0-alpha.*")).toBe("");
  });
});

describe("file system errors in CI", () => {
  // Root can write anything: this needs a non-root user (a CI job whose image runs as another
  // user than the one that owns the checkout).
  it.skipIf(process.getuid?.() === 0)(
    "stamp replaces a build file it can't write in place, and names one it can't replace",
    async () => {
      const f = fixtureRepo();
      const plan = (await cli(["plan", "--target", "ios"], { cwd: f.dir })).stdout;
      const file = join(f.dir, "ios/Version.xcconfig");
      // A file another user owns (here: read-only) in a folder the job can write.
      chmodSync(file, 0o444);
      const ok = await cli(["stamp", "--target", "ios", "--plan", plan], {
        cwd: f.dir,
        env: { NO_COLOR: "1" },
      });
      expect(ok.stderr).toBe("");
      expect(ok.code).toBe(0);
      expect(readFileSync(file, "utf8")).toMatch(/CURRENT_PROJECT_VERSION = \d+/);
      expect(readFileSync(file, "utf8")).not.toBe(xcconfig("1.4.0"));
      expect(readdirSync(join(f.dir, "ios"))).toEqual(["Version.xcconfig"]);

      // A symlinked build file: its target is replaced, the link stays a link.
      f.repo.git("checkout", "--", "ios/Version.xcconfig");
      renameSync(file, join(f.dir, "ios/Real.xcconfig"));
      symlinkSync("Real.xcconfig", file);
      chmodSync(join(f.dir, "ios/Real.xcconfig"), 0o444);
      const linked = await cli(["stamp", "--target", "ios", "--plan", plan], {
        cwd: f.dir,
        env: { NO_COLOR: "1" },
      });
      expect(linked.code).toBe(0);
      expect(lstatSync(file).isSymbolicLink()).toBe(true);
      expect(readFileSync(join(f.dir, "ios/Real.xcconfig"), "utf8")).not.toBe(xcconfig("1.4.0"));
      rmSync(file);
      renameSync(join(f.dir, "ios/Real.xcconfig"), file);

      // Neither the file nor its folder is writable: the error names the file.
      f.repo.git("checkout", "--", "ios/Version.xcconfig");
      chmodSync(file, 0o444);
      chmodSync(join(f.dir, "ios"), 0o555);
      try {
        const r = await cli(["stamp", "--target", "ios", "--plan", plan], {
          cwd: f.dir,
          env: { NO_COLOR: "1" },
        });
        expect(r.code).toBe(1);
        expect(r.stderr).toContain("EACCES: permission denied");
        expect(r.stderr).toContain(`hint: The user running launchset can't access ${file}`);
        expect(r.stderr).not.toContain("looks like a bug");
      } finally {
        chmodSync(join(f.dir, "ios"), 0o755);
      }
    },
  );
});

describe("a checkout whose .git the job's user can't write", () => {
  // A GitLab runner clones as root; a build job whose image runs as another user (cimg/android
  // runs as circleci) can read .git but not write it. Root can write anything, so this needs a
  // non-root user.
  it.skipIf(process.getuid?.() === 0)(
    "stamp, verify and mark still work: tags are read and pushed without writing .git",
    async () => {
      const f = fixtureRepo();
      const sha = f.repo.head();
      f.repo.git("remote", "set-head", "origin", "main");
      const plan = (await cli(["plan", "--target", "ios"], { cwd: f.dir })).stdout;
      // Another run released docker-api meanwhile: a tag the checkout doesn't have yet.
      const other = cloneRepo(f.remote);
      other.git("tag", "launchset/docker-api@1.4.0", sha);
      other.git("push", "--quiet", "origin", "launchset/docker-api@1.4.0");
      // And this checkout has v1.4.0 only on the remote.
      f.repo.git("tag", "-d", "v1.4.0");

      const gitDir = join(f.dir, ".git");
      setWritable(gitDir, false);
      try {
        const opts = { cwd: f.dir, env: { NO_COLOR: "1" } };
        const stamp = await cli(["stamp", "--target", "ios", "--plan", plan], opts);
        expect(stamp.stderr).not.toContain("error:");
        expect(stamp.code).toBe(0);
        const verify = await cli(["verify", "--target", "ios", "--plan", plan], opts);
        expect(verify.stderr).not.toContain("error:");
        expect(verify.code).toBe(0);

        const mark = await cli(["mark", "--target", "ios", "--plan", plan], opts);
        expect(mark.stderr).toBe("");
        expect(mark.code).toBe(0);
        expect(mark.stdout).toContain(`launchset/ios@1.4.0 created at ${sha.slice(0, 7)}`);
        expect(f.repo.git("ls-remote", "--tags", "origin", "launchset/ios@1.4.0")).toBe(
          `${sha}\trefs/tags/launchset/ios@1.4.0`,
        );
        // Idempotent: the marker now exists on the remote.
        const again = await cli(["mark", "--target", "ios", "--plan", plan], opts);
        expect(again.code).toBe(0);
        expect(again.stdout).toContain("launchset/ios@1.4.0 already exists");

        // mark --version finds a release tag that is only on the remote.
        const byHand = await cli(["mark", "--target", "web", "--version", "1.4.0"], opts);
        expect(byHand.stderr).toBe("");
        expect(byHand.code).toBe(0);
        expect(f.repo.git("ls-remote", "--tags", "origin", "launchset/web@1.4.0")).toContain(sha);
        // A tag another run pushed is seen too: docker-api's marker already exists.
        const docker = await cli(["mark", "--target", "docker-api", "--version", "1.4.0"], opts);
        expect(docker.code).toBe(0);
        expect(docker.stdout).toContain("launchset/docker-api@1.4.0 already exists");

        // Commands that use a tag in a git range: v1.4.0 is only on the remote.
        const status = await cli(["status"], opts);
        expect(status.stderr).not.toContain("error:");
        expect(status.code).toBe(0);
        expect(status.stdout).toContain("Last release:  v1.4.0");
      } finally {
        setWritable(gitDir, true);
      }
      // Nothing was written to the checkout's .git.
      expect(f.repo.git("tag", "--list", "launchset/*")).toBe("");
    },
  );

  it.skipIf(process.getuid?.() === 0)(
    "the child job checks out an older commit (a retry), then stamp and mark work there",
    async () => {
      const f = fixtureRepo();
      const sha = f.repo.head();
      const plan = (await cli(["plan", "--target", "ios"], { cwd: f.dir })).stdout;
      // The pipeline runs at a later commit than the plan's (a retry of an unfinished release).
      const later = f.repo.commit("Later work", { "ios/Version.xcconfig": xcconfig("1.5.0") });
      const gitDir = join(f.dir, ".git");
      setWritable(gitDir, false);
      const saved = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE };
      try {
        // The generated line, under set -e like a GitLab job; what it exports reaches the
        // job's later lines, here launchset itself.
        const line = spawnSync(
          "/bin/sh",
          [
            "-ec",
            `${shCheckout(sha)}\necho "GIT_DIR=$GIT_DIR"; echo "GIT_WORK_TREE=$GIT_WORK_TREE"`,
          ],
          { cwd: f.dir, encoding: "utf8" },
        );
        expect(line.stderr).toBe("");
        expect(line.status).toBe(0);
        const exported = (name: string) =>
          new RegExp(`^${name}=(.+)$`, "m").exec(line.stdout)?.[1] ?? "";
        process.env.GIT_DIR = exported("GIT_DIR");
        process.env.GIT_WORK_TREE = exported("GIT_WORK_TREE");
        expect(process.env.GIT_DIR).not.toBe("");
        expect(readFileSync(join(f.dir, "ios/Version.xcconfig"), "utf8")).toBe(xcconfig("1.4.0"));

        const opts = { cwd: f.dir, env: { NO_COLOR: "1" } };
        const stamp = await cli(["stamp", "--target", "ios", "--plan", plan], opts);
        expect(stamp.stderr).not.toContain("error:");
        expect(stamp.code).toBe(0);
        const mark = await cli(["mark", "--target", "ios", "--plan", plan], opts);
        expect(mark.stderr).toBe("");
        expect(mark.code).toBe(0);
        expect(f.repo.git("ls-remote", "--tags", "origin", "launchset/ios@1.4.0")).toBe(
          `${sha}\trefs/tags/launchset/ios@1.4.0`,
        );
      } finally {
        for (const [key, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
        setWritable(gitDir, true);
      }
      // The clone's own HEAD stayed where the runner put it.
      expect(f.repo.head()).toBe(later);
    },
  );

  it.skipIf(process.getuid?.() === 0)(
    "a tag that points to a blob is no release, as with a writable .git",
    async () => {
      const f = fixtureRepo();
      const other = cloneRepo(f.remote);
      const blob = other.git("hash-object", "-w", "README.md");
      other.git("tag", "v9.0.0", blob);
      other.git("push", "--quiet", "origin", "v9.0.0");
      const gitDir = join(f.dir, ".git");
      setWritable(gitDir, false);
      try {
        const r = await cli(["mark", "--target", "web", "--version", "9.0.0"], {
          cwd: f.dir,
          env: { NO_COLOR: "1" },
        });
        expect(r.code).toBe(1);
        expect(r.stderr).toContain("9.0.0 isn't released");
      } finally {
        setWritable(gitDir, true);
      }
      expect(f.repo.git("ls-remote", "--tags", "origin", "launchset/web@9.0.0")).toBe("");
    },
  );
});
