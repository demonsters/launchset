/** The git layer on GitLab: auth user and scope, push failure hints, the commit identity. */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  authConfigEnv,
  basicAuthHeader,
  Git,
  isLocalWriteFailure,
  parseRepoFromRemote,
  remoteAuthScope,
} from "../../src/git/index.ts";
import { initRepo, repoWithRemote, sh } from "./helpers.ts";

const b64 = (text: string) => Buffer.from(text).toString("base64");

describe("auth header", () => {
  it("uses oauth2 as the basic-auth user on GitLab, x-access-token on GitHub", () => {
    expect(basicAuthHeader("glpat-x", "gitlab")).toBe(
      `AUTHORIZATION: basic ${b64("oauth2:glpat-x")}`,
    );
    expect(basicAuthHeader("ghs_x")).toBe(`AUTHORIZATION: basic ${b64("x-access-token:ghs_x")}`);
  });

  it("scopes the header to a nested namespace, reset first", () => {
    const header = basicAuthHeader("glpat-x", "gitlab");
    expect(
      authConfigEnv("glpat-x", "https://gitlab.acme.dev", {}, "group/sub team", "gitlab"),
    ).toEqual({
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "http.https://gitlab.acme.dev/group/sub%20team/.extraheader",
      GIT_CONFIG_VALUE_0: "",
      GIT_CONFIG_KEY_1: "http.https://gitlab.acme.dev/group/sub%20team/.extraheader",
      GIT_CONFIG_VALUE_1: header,
    });
    // Without a server: gitlab.com.
    expect(authConfigEnv("glpat-x", undefined, {}, undefined, "gitlab").GIT_CONFIG_KEY_0).toBe(
      "http.https://gitlab.com/.extraheader",
    );
  });

  it.each([
    [
      "https://gitlab-ci-token:glcbt-secret@gitlab.acme.dev:8443/group/sub/app.git",
      "https://gitlab.acme.dev:8443/group/sub/",
    ],
    ["https://gitlab.com/group/app", "https://gitlab.com/group/"],
    ["http://127.0.0.1:9000/gitlab/group/app.git?x=1", "http://127.0.0.1:9000/gitlab/group/"],
    ["https://gitlab.com/app.git", undefined],
    ["git@gitlab.com:group/app.git", undefined],
    ["ssh://git@gitlab.com/group/app.git", undefined],
    ["/tmp/remote.git", undefined],
  ])("remoteAuthScope(%s)", (url, expected) => {
    expect(remoteAuthScope(url)).toBe(expected);
  });

  it("masks the GitLab header and the URL's job token", () => {
    const git = new Git({ cwd: "/", token: "glpat-x", host: "gitlab" });
    expect(git.mask(`${b64("oauth2:glpat-x")} https://gitlab-ci-token:jobtok@gitlab.com/a/b`)).toBe(
      "*** https://***@gitlab.com/a/b",
    );
  });

  it("reads a project below a relative URL root", () => {
    const server = "https://acme.dev/gitlab";
    expect(parseRepoFromRemote("https://acme.dev/gitlab/group/sub/app.git", server, "gitlab")).toBe(
      "group/sub/app",
    );
    expect(parseRepoFromRemote("git@acme.dev:group/app.git", server, "gitlab")).toBe("group/app");
  });
});

describe("push failure hints", () => {
  const fail = (stderr: string, options: { host?: "github" | "gitlab"; token?: string } = {}) =>
    new Git({
      cwd: "/",
      host: options.host ?? "gitlab",
      ...(options.token === "" ? {} : { token: options.token ?? "glpat-x" }),
    }).error(["push", "--porcelain", "origin", "refs/heads/main:refs/heads/main"], {
      stdout: "",
      stderr,
      code: 1,
    });

  it("protected branches and tags name the Maintainer role and the allowed lists", () => {
    const branch = fail(
      "remote: GitLab: You are not allowed to push code to protected branches on this project.\nTo https://gitlab.com/a/b.git\n ! [remote rejected] main -> main (pre-receive hook declined)",
    );
    expect(branch.reason).toBe("protected");
    expect(branch.hint).toMatch(/Maintainer role.*Allowed to push and merge.*Allowed to create/);
    const tag = fail(
      "remote: GitLab: You are not allowed to create this tag as it is protected.\n ! [remote rejected] v1.0.0 -> v1.0.0 (pre-receive hook declined)",
    );
    expect(tag.reason).toBe("protected");
  });

  it("other declined pushes point to the push rules", () => {
    const error = fail(
      "remote: GitLab: Author 'x@y' is not a member of team\n ! [remote rejected] main -> main (pre-receive hook declined)",
    );
    expect(error.reason).toBe("protected");
    expect(error.hint).toMatch(/push rule/);
    // GitHub (Enterprise pre-receive hooks): unchanged.
    expect(
      fail("! [remote rejected] main (pre-receive hook declined)", { host: "github" }).reason,
    ).toBe("other");
  });

  it("auth and access failures name LAUNCHSET_TOKEN, or the job token git fell back to", () => {
    const denied = fail(
      "remote: HTTP Basic: Access denied. If a password was provided for Git authentication, the password was incorrect.\nfatal: Authentication failed for 'https://gitlab.com/a/b.git/'",
    );
    expect(denied.reason).toBe("auth");
    expect(denied.hint).toMatch(/LAUNCHSET_TOKEN must be a valid project or group access token/);
    const forbidden = fail(
      "remote: You are not allowed to push code to this project.\nfatal: unable to access 'https://gitlab.com/a/b.git/': The requested URL returned error: 403",
    );
    expect(forbidden.reason).toBe("forbidden");
    expect(forbidden.hint).toMatch(/write_repository scope and the Maintainer role/);
    expect(forbidden.hint).toMatch(/CI_JOB_TOKEN never/);
    const noToken = fail("The requested URL returned error: 403", { token: "" });
    expect(noToken.hint).toMatch(/git used the runner's CI_JOB_TOKEN/);
  });

  it("a .git the job's user can't write points to the checkout's owner, not the token", () => {
    // The failed `launchset mark` of a cimg/android job (runs as circleci) in a root checkout.
    const stderr =
      "error: cannot lock ref 'refs/remotes/origin/HEAD': Unable to create '/builds/a/b/.git/refs/remotes/origin/HEAD.lock': Permission denied\nerror: cannot lock ref 'refs/remotes/origin/main': Unable to create '/builds/a/b/.git/refs/remotes/origin/main.lock': Permission denied";
    for (const token of ["glpat-x", ""]) {
      const error = fail(stderr, { token });
      expect(error.reason).toBe("local-write");
      expect(error.hint).toMatch(/can't write to the checkout's \.git folder/);
      expect(error.hint).toMatch(/cimg\/android runs as circleci/);
      expect(error.hint).not.toMatch(/LAUNCHSET_TOKEN|CI_JOB_TOKEN/);
    }
    for (const local of [
      "error: insufficient permission for adding an object to repository database .git/objects",
      "error: cannot open '.git/FETCH_HEAD': Permission denied",
      "fatal: cannot lock ref 'refs/tags/v1': unable to create directory for .git/refs/tags/v1",
      "fatal: Unable to create '/r/.git/index.lock': Read-only file system",
      "error: cannot open '/builds/a/b/metadata/FETCH_HEAD': Permission denied",
      "fatal: reftable: transaction prepare: I/O error",
      "error: reftable: transaction prepare: I/O error",
      "error: cannot open '.git\\FETCH_HEAD': Permission denied",
      // A tag name with "publickey" in it is still a local lock.
      "fatal: cannot lock ref 'refs/tags/launchset/publickey@1.0.0': unable to create directory for .git/refs/tags/launchset/publickey@1.0.0",
    ]) {
      expect(isLocalWriteFailure(local)).toBe(true);
    }
    expect(fail(stderr, { host: "github" }).hint).toMatch(/container:/);
    // The server's refusals stay token problems.
    for (const remote of [
      "remote: Permission to a/b.git denied to bot.\nfatal: unable to access 'https://github.com/a/b.git/': The requested URL returned error: 403",
      "git@gitlab.com: Permission denied (publickey).\nfatal: Could not read from remote repository.",
      "remote: Permission denied: '/x' is not yours",
      "fatal: cannot lock ref 'refs/tags/v1': reference already exists",
      // A work tree file, not .git.
      "error: unable to unlink old 'sub/app.lock': Permission denied",
      "error: unable to create file dir/refs/content: Permission denied",
      // ssh's own folder, a network refusal: not the checkout.
      "Could not create directory '/nonexistent/.ssh' (Permission denied).\nremote: GitLab: You are not allowed to create protected tag",
      "fatal: unable to access 'https://gitlab.com/a/b.git/': Failed to connect to gitlab.com port 443: Permission denied",
    ]) {
      expect(isLocalWriteFailure(remote)).toBe(false);
    }
    expect(fail("git@gitlab.com: Permission denied (publickey).").reason).toBe("forbidden");
  });

  it("missing history points to GIT_DEPTH", () => {
    expect(fail("fatal: bad object abc").hint).toMatch(/GIT_DEPTH: "0"/);
    expect(fail("fatal: bad object abc", { host: "github" }).hint).toMatch(/fetch-depth: 0/);
  });
});

describe("commit identity", () => {
  it("resolves a lazy identity once, at the first commit", async () => {
    const repo = initRepo();
    repo.commit("a");
    let calls = 0;
    const git = new Git({
      cwd: repo.dir,
      host: "gitlab",
      identity: async () => {
        calls++;
        return { name: "launchset", email: "project_1_bot_x@noreply.gitlab.com" };
      },
    });
    await git.headSha();
    expect(calls).toBe(0);
    repo.write("x.txt", "x");
    await git.commitAll("x", ["x.txt"]);
    repo.write("y.txt", "y");
    await git.commitAll("y", ["y.txt"]);
    expect(calls).toBe(1);
    expect(repo.git("log", "-1", "--format=%an <%ae>|%cn <%ce>")).toBe(
      "launchset <project_1_bot_x@noreply.gitlab.com>|launchset <project_1_bot_x@noreply.gitlab.com>",
    );
  });
});

describe("push options", () => {
  it("pushTag sends them (git push -o), and retries without where the remote doesn't take them", async () => {
    const { remote, repo } = repoWithRemote();
    const git = new Git({ cwd: repo.dir });
    await git.createTag("plain", repo.head());
    // A remote without push options: pushed without them, and the caller hears about it.
    let unsupported = 0;
    expect(
      await git.pushTag("plain", { pushOptions: ["ci.skip"], onUnsupported: () => unsupported++ }),
    ).toBe("created");
    expect(unsupported).toBe(1);
    // Like GitLab: the remote advertises push options; a hook records them.
    sh(remote, "config", "receive.advertisePushOptions", "true");
    const log = join(remote, "options.log");
    writeFileSync(
      join(remote, "hooks", "post-receive"),
      `#!/bin/sh\nenv | sed -n 's/^GIT_PUSH_OPTION_[0-9]*=//p' >> '${log}'\n`,
      { mode: 0o755 },
    );
    expect(await git.createAndPushTag("skipped", repo.head(), { pushOptions: ["ci.skip"] })).toBe(
      "created",
    );
    expect(readFileSync(log, "utf8")).toBe("ci.skip\n");
    await expect(git.pushTag("plain", { pushOptions: ["a\nb"] })).rejects.toThrow(
      /Invalid push option/,
    );
  });
});
