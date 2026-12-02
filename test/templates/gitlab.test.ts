// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the tests compare shell ${VAR:-} expansions
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import picomatch from "picomatch";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { type ResolvedConfig, resolveConfig } from "../../src/core/config/schema.ts";
import { packageVersion } from "../../src/init/package-files.ts";
import {
  GITLAB_FILES,
  GITLAB_INCLUDE_SNIPPET,
  renderGitLabCi,
  renderGitLabCiRoot,
} from "../../src/templates/gitlab.ts";
import {
  branchCondition,
  branchGlobRe2,
  GitLabReference,
  INSTALL_LINES,
  labelRe2,
  maintenanceRe2,
  POWERSHELL_INSTALL_LINES,
  parseGitLabYaml,
  re2Escape,
  yamlScalar,
} from "../../src/templates/gitlab-yaml.ts";

interface Rule {
  if?: string;
  when?: string;
  allow_failure?: boolean;
  variables?: Record<string, string>;
}

interface Job {
  extends?: string;
  stage?: string;
  image?: string;
  tags?: string[];
  services?: string[];
  variables?: Record<string, string>;
  rules?: Rule[] | GitLabReference;
  needs?: unknown[];
  interruptible?: boolean;
  resource_group?: string;
  cache?: unknown;
  dependencies?: string[];
  before_script?: string[];
  script?: string[];
  trigger?: { include: { artifact: string; job: string }[]; strategy: string };
  artifacts?: {
    paths?: string[];
    reports?: { dotenv?: string };
    expire_in?: string;
  };
}

type Doc = Record<string, Job> & { workflow?: unknown; include?: unknown };

const sampleInput = {
  preview: {
    branches: [
      "develop",
      { branch: "feature/*", targets: ["web"] },
      { branch: "next/*", prerelease: "alpha" },
    ],
  },
  targets: {
    api: {
      type: "docker",
      image: "registry.gitlab.com/acme/api",
      verify: ["registry"],
    },
    hub: { type: "docker", image: "acme/hub" },
    web: { type: "web" },
    android: {
      type: "android",
      source: { kind: "capacitor", dir: "apps/mobile" },
      verify: ["store"],
      store: { packageName: "com.acme.app" },
    },
    ios: {
      type: "ios",
      source: { kind: "xcodeproj", file: "apps/mobile/ios/App.xcodeproj" },
      verify: ["store"],
      store: { appId: "1234567890" },
      release: "manual",
    },
    npm: { type: "custom", verify: ["npm"] },
  },
};

const sampleConfig = resolveConfig(sampleInput);

function render(config: ResolvedConfig = sampleConfig, extra: Record<string, unknown> = {}) {
  const files = renderGitLabCi({
    config,
    hints: { api: { dockerfile: "apps/api/Dockerfile", context: "apps/api" } },
    ...extra,
  });
  const get = (path: string) => {
    const file = files.find((f) => f.path === path);
    if (!file) throw new Error(`${path} was not rendered`);
    return { text: file.content, doc: parseGitLabYaml(file.content) as Doc };
  };
  return {
    files,
    jobs: get(GITLAB_FILES.jobs),
    targets: get(GITLAB_FILES.targets),
    root: get(GITLAB_FILES.root),
  };
}

const rendered = render();

const job = (doc: Doc, name: string): Job => {
  const found = doc[name];
  if (!found) throw new Error(`no job ${name}`);
  return found;
};

// ---------------------------------------------------------------------------
// A small evaluator for GitLab `rules: if:` expressions (the subset the templates use), so the
// tests can check which pipelines run a job.

type Vars = Record<string, string | undefined>;

function evaluate(expression: string, vars: Vars): boolean {
  const tokens = expression.match(
    /\(|\)|&&|\|\||==|!=|=~|\$[A-Za-z_][A-Za-z0-9_]*|"[^"]*"|\/(?:\\.|[^/\\])+\/|\S+/g,
  ) as string[];
  let i = 0;
  const peek = () => tokens[i];
  const value = (token: string): string | undefined | RegExp => {
    if (token.startsWith("$")) return vars[token.slice(1)];
    if (token.startsWith('"')) return token.slice(1, -1);
    if (token.startsWith("/")) return new RegExp(token.slice(1, -1));
    throw new Error(`unexpected ${token} in ${expression}`);
  };
  const primary = (): boolean => {
    const token = tokens[i++] as string;
    if (token === "(") {
      const result = or();
      i++; // )
      return result;
    }
    const left = value(token);
    const op = peek();
    if (op === "==" || op === "!=" || op === "=~") {
      i++;
      const right = value(tokens[i++] as string);
      if (op === "=~")
        return right instanceof RegExp && left !== undefined && right.test(String(left));
      const same = (left ?? null) === (right ?? null);
      return op === "==" ? same : !same;
    }
    return typeof left === "string" && left !== "";
  };
  const and = (): boolean => {
    let result = primary();
    while (peek() === "&&") {
      i++;
      const right = primary();
      result = result && right;
    }
    return result;
  };
  const or = (): boolean => {
    let result = and();
    while (peek() === "||") {
      i++;
      const right = and();
      result = result || right;
    }
    return result;
  };
  return or();
}

/** The `when` a job gets in a pipeline (`never` when no rule matches), like GitLab decides. */
function when(rules: Rule[], vars: Vars): string {
  for (const rule of rules) {
    if (rule.if === undefined || evaluate(rule.if, vars)) return rule.when ?? "on_success";
  }
  return "never";
}

/** The rules of a job, resolving `!reference [.hidden, rules]`. */
function rulesOf(doc: Doc, name: string): Rule[] {
  const rules = job(doc, name).rules;
  if (rules instanceof GitLabReference) {
    const [hidden, key] = rules.path as [string, "rules"];
    return job(doc, hidden)[key] as Rule[];
  }
  return rules ?? [];
}

const push = (branch: string): Vars => ({
  CI_PIPELINE_SOURCE: "push",
  CI_COMMIT_BRANCH: branch,
});
const mr = (target: string, extra: Vars = {}): Vars => ({
  CI_PIPELINE_SOURCE: "merge_request_event",
  CI_MERGE_REQUEST_TARGET_BRANCH_NAME: target,
  CI_PROJECT_ID: "1",
  CI_MERGE_REQUEST_PROJECT_ID: "1",
  CI_MERGE_REQUEST_SOURCE_PROJECT_ID: "1",
  ...extra,
});

describe("renderGitLabCi", () => {
  it("renders the three files at the expected paths, as valid YAML", () => {
    expect(rendered.files.map((f) => f.path)).toEqual([
      ".gitlab/launchset.yml",
      ".gitlab/launchset-targets.yml",
      ".gitlab-ci.yml",
    ]);
    for (const file of rendered.files) {
      expect(file.content.endsWith("\n")).toBe(true);
      expect(file.content).not.toContain("@@");
      expect(() => parseGitLabYaml(file.content)).not.toThrow();
    }
    expect(rendered.jobs.text).toMatch(/^# Generated by launchset init\. Safe to edit/);
    expect(rendered.targets.text).toContain("This file is yours: launchset");
    expect(rendered.targets.text).toContain("No `rules`");
  });

  it("has launchset's jobs with the agreed names, and keeps !reference as a tag", () => {
    const doc = rendered.jobs.doc;
    expect(Object.keys(doc)).toEqual([
      ".launchset-cli",
      ".launchset-release-rules",
      "launchset-check",
      "launchset-release",
      "launchset-build",
      "launchset-preview-plan",
      "launchset-preview",
      "launchset-preview-sweep",
    ]);
    expect(job(doc, "launchset-release").rules).toBeInstanceOf(GitLabReference);
    expect((job(doc, "launchset-build").rules as GitLabReference).path).toEqual([
      ".launchset-release-rules",
      "rules",
    ]);
    expect(rendered.jobs.text).not.toMatch(/^workflow:/m);
  });

  it("installs the exact launchset version with npm, Node 24 and full history", () => {
    const cli = job(rendered.jobs.doc, ".launchset-cli");
    expect(cli.image).toBe("node:24");
    expect(cli.stage).toBe("test");
    expect(cli.variables).toEqual({
      GIT_DEPTH: "0",
      LAUNCHSET_CLI: `launchset@${packageVersion()}`,
    });
    expect(cli.before_script).toEqual(INSTALL_LINES);
    // A `default: cache` must not restore files into the checkout (they'd make it dirty).
    expect(cli.cache).toEqual([]);
    for (const name of ["launchset-check", "launchset-release", "launchset-preview-plan"]) {
      expect(job(rendered.jobs.doc, name).extends).toBe(".launchset-cli");
    }
    const custom = render(sampleConfig, { cliSpec: "launchset@next" });
    expect(job(custom.jobs.doc, ".launchset-cli").variables?.LAUNCHSET_CLI).toBe("launchset@next");
  });

  it("release: plan job with artifacts, a resource group and the mirrored trigger", () => {
    const release = job(rendered.jobs.doc, "launchset-release");
    expect(release.script).toEqual(["launchset release --ci"]);
    expect(release.interruptible).toBe(false);
    expect(release.resource_group).toBe("launchset-release-$CI_COMMIT_REF_SLUG");
    // No artifacts of earlier stages in the checkout the release branch is built from.
    expect(release.dependencies).toEqual([]);
    expect(release.artifacts).toEqual({
      paths: ["plan.json", "launchset-child.yml"],
      reports: { dotenv: "launchset.env" },
      expire_in: "30 days",
    });
    const build = job(rendered.jobs.doc, "launchset-build");
    expect(build.needs).toEqual(["launchset-release"]);
    expect(build.variables).toEqual({ PARENT_PIPELINE_ID: "$CI_PIPELINE_ID" });
    expect(build.trigger).toEqual({
      include: [{ artifact: "launchset-child.yml", job: "launchset-release" }],
      strategy: "mirror",
    });
  });

  it("release rules: pushes and manual runs of the base and maintenance branches", () => {
    const rules = rulesOf(rendered.jobs.doc, "launchset-release");
    expect(when(rules, push("main"))).toBe("on_success");
    expect(when(rules, push("release/1.4.x"))).toBe("on_success");
    expect(when(rules, push("release/foo.x"))).toBe("never");
    expect(when(rules, push("develop"))).toBe("never");
    expect(when(rules, { CI_PIPELINE_SOURCE: "web", CI_COMMIT_BRANCH: "main" })).toBe("on_success");
    expect(when(rules, { CI_PIPELINE_SOURCE: "api", CI_COMMIT_BRANCH: "main" })).toBe("on_success");
    expect(when(rules, { CI_PIPELINE_SOURCE: "schedule", CI_COMMIT_BRANCH: "main" })).toBe("never");
    expect(
      when(rules, {
        CI_PIPELINE_SOURCE: "web",
        CI_COMMIT_BRANCH: "main",
        LAUNCHSET_PREVIEW: "true",
      }),
    ).toBe("never");
    expect(when(rules, mr("main"))).toBe("never");
    expect(when(rules, { CI_PIPELINE_SOURCE: "push", CI_COMMIT_TAG: "v1.0.0" })).toBe("never");
    expect(rulesOf(rendered.jobs.doc, "launchset-build")).toEqual(rules);
  });

  it("check rules: MRs into the base, maintenance and prerelease branches", () => {
    const check = job(rendered.jobs.doc, "launchset-check");
    expect(check.interruptible).toBe(true);
    expect(check.script).toEqual(["launchset check"]);
    const rules = rulesOf(rendered.jobs.doc, "launchset-check");
    expect(when(rules, mr("main"))).toBe("on_success");
    expect(when(rules, mr("release/2.0.x"))).toBe("on_success");
    expect(when(rules, mr("next/big"))).toBe("on_success");
    expect(when(rules, mr("develop"))).toBe("never");
    expect(when(rules, push("main"))).toBe("never");
    // A fork MR's pipeline in the fork has no NPM_TOKEN: skipped. Run in this project: checked.
    const fork = { CI_MERGE_REQUEST_SOURCE_PROJECT_ID: "2" };
    expect(when(rules, mr("main", { ...fork, CI_PROJECT_ID: "2" }))).toBe("never");
    expect(when(rules, mr("main", fork))).toBe("on_success");
  });

  it("preview plan rules: label, manual job, forks, manual runs and preview branches", () => {
    const rules = rulesOf(rendered.jobs.doc, "launchset-preview-plan");
    const labeled = mr("main", { CI_MERGE_REQUEST_LABELS: "bug,launchset:preview" });
    expect(when(rules, labeled)).toBe("on_success");
    expect(when(rules, mr("main", { CI_MERGE_REQUEST_LABELS: "launchset:preview-x" }))).toBe(
      "manual",
    );
    const manualRule = rules.find((r) => r.when === "manual");
    expect(manualRule).toMatchObject({
      allow_failure: true,
      variables: { LAUNCHSET_PREVIEW_MANUAL: "true" },
    });
    expect(when(rules, mr("main"))).toBe("manual");
    const fork = mr("main", {
      CI_MERGE_REQUEST_SOURCE_PROJECT_ID: "2",
      CI_MERGE_REQUEST_LABELS: "launchset:preview",
    });
    expect(when(rules, fork)).toBe("never");
    expect(when(rules, push("develop"))).toBe("on_success");
    expect(when(rules, push("feature/login"))).toBe("on_success");
    expect(when(rules, push("feature/a/b"))).toBe("never");
    expect(when(rules, push("next/2.0"))).toBe("on_success");
    expect(when(rules, push("main"))).toBe("never");
    expect(when(rules, push("release/1.4.x"))).toBe("never");
    const manualRun = {
      CI_PIPELINE_SOURCE: "web",
      CI_COMMIT_BRANCH: "main",
      LAUNCHSET_PREVIEW: "true",
    };
    expect(when(rules, manualRun)).toBe("on_success");
    expect(when(rules, { ...manualRun, LAUNCHSET_PREVIEW: undefined })).toBe("never");
    const plan = job(rendered.jobs.doc, "launchset-preview-plan");
    expect(plan.interruptible).toBe(true);
    expect(plan.artifacts?.paths).toEqual(["plan.json", "launchset-child.yml"]);
  });

  it("the preview trigger follows the plan job; the comment is in the child pipeline", () => {
    const trigger = rulesOf(rendered.jobs.doc, "launchset-preview");
    for (const vars of [mr("main"), push("develop"), push("next/x")]) {
      expect(when(trigger, vars)).toBe("on_success");
    }
    const fork = mr("main", { CI_MERGE_REQUEST_SOURCE_PROJECT_ID: "2" });
    expect(when(trigger, fork)).toBe("never");
    expect(when(trigger, push("release/1.4.x"))).toBe("never");
    expect(job(rendered.jobs.doc, "launchset-preview").needs).toEqual(["launchset-preview-plan"]);
    expect(job(rendered.jobs.doc, "launchset-preview").trigger?.include).toEqual([
      { artifact: "launchset-child.yml", job: "launchset-preview-plan" },
    ]);
    // A `when: always` job that needs the manual plan job would run before anyone played it
    // (GitLab.com, the first trial), so the parent has none.
    expect(rendered.jobs.doc["launchset-preview-comment"]).toBeUndefined();
    expect(rendered.jobs.text).not.toContain("when: always");
    expect(rendered.jobs.text).not.toContain("preview-comment --plan");
  });

  it("preview sweep: only in a schedule with LAUNCHSET_PREVIEW_SWEEP=true, shallow, interruptible", () => {
    const sweep = job(rendered.jobs.doc, "launchset-preview-sweep");
    expect(sweep.extends).toBe(".launchset-cli");
    expect(sweep.variables).toEqual({ GIT_DEPTH: "1" });
    expect(sweep.interruptible).toBe(true);
    expect(sweep.script).toEqual(["launchset preview-sweep"]);
    const rules = rulesOf(rendered.jobs.doc, "launchset-preview-sweep");
    const schedule = { CI_PIPELINE_SOURCE: "schedule", CI_COMMIT_BRANCH: "main" };
    expect(when(rules, { ...schedule, LAUNCHSET_PREVIEW_SWEEP: "true" })).toBe("on_success");
    expect(when(rules, schedule)).toBe("never");
    expect(when(rules, { ...schedule, LAUNCHSET_PREVIEW_SWEEP: "false" })).toBe("never");
    for (const source of ["push", "web", "api", "merge_request_event"]) {
      expect(
        when(rules, {
          CI_PIPELINE_SOURCE: source,
          CI_COMMIT_BRANCH: "main",
          LAUNCHSET_PREVIEW_SWEEP: "true",
        }),
      ).toBe("never");
    }
    expect(when(rules, mr("main", { CI_MERGE_REQUEST_LABELS: "launchset:preview" }))).toBe("never");
    expect(when(rules, push("develop"))).toBe("never");
  });

  it("no other launchset job runs in the sweep schedule's pipeline", () => {
    const doc = rendered.jobs.doc;
    const visible = Object.keys(doc).filter((name) => !name.startsWith("."));
    const pipeline = (branch: string): Vars => ({
      CI_PIPELINE_SOURCE: "schedule",
      CI_COMMIT_BRANCH: branch,
      CI_COMMIT_REF_NAME: branch,
      LAUNCHSET_PREVIEW_SWEEP: "true",
    });
    // The base branch, a maintenance branch, a preview and a prerelease branch as the target.
    for (const branch of ["main", "release/1.4.x", "develop", "feature/x", "next/2.0"]) {
      const running = visible.filter(
        (name) => when(rulesOf(doc, name), pipeline(branch)) !== "never",
      );
      expect([branch, running]).toEqual([branch, ["launchset-preview-sweep"]]);
    }
    // The fresh .gitlab-ci.yml lets the scheduled pipeline run, and says how to keep jobs out.
    const root = parseGitLabYaml(renderGitLabCiRoot(sampleConfig).content) as {
      workflow: { rules: Rule[] };
    };
    expect(when(root.workflow.rules, pipeline("main"))).toBe("on_success");
    const text = renderGitLabCiRoot(sampleConfig).content;
    expect(text).toContain('#   - if: $LAUNCHSET_PREVIEW_SWEEP == "true"\n#     when: never');
    expect(text).toContain("a job without `rules` runs in every pipeline except MR pipelines");
  });

  it("rebuildOnPush false: every MR gets the manual job, labeled or not", () => {
    const config = resolveConfig({
      ...sampleInput,
      preview: { ...sampleInput.preview, rebuildOnPush: false },
    });
    const { jobs } = render(config);
    const rules = rulesOf(jobs.doc, "launchset-preview-plan");
    expect(when(rules, mr("main", { CI_MERGE_REQUEST_LABELS: "launchset:preview" }))).toBe(
      "manual",
    );
    expect(when(rules, mr("main"))).toBe("manual");
    expect(jobs.text).not.toContain("CI_MERGE_REQUEST_LABELS =~");
    expect(jobs.text).toContain("preview.rebuildOnPush is false");
    // The sweep job stays (the command explains why it refuses); the root file says nothing.
    expect(jobs.text).toContain("sweep refuses to run");
    expect(jobs.doc["launchset-preview-sweep"]).toBeDefined();
    expect(renderGitLabCiRoot(config).content).not.toContain("LAUNCHSET_PREVIEW_SWEEP");
  });

  it("previews off: no preview jobs", () => {
    const config = resolveConfig({ ...sampleInput, preview: false });
    const { jobs, root } = render(config);
    expect(Object.keys(jobs.doc).filter((name) => name.includes("preview"))).toEqual([]);
    expect(jobs.text).not.toContain("launchset-preview");
    expect(jobs.text).not.toContain("LAUNCHSET_PREVIEW=true, on any branch");
    expect(root.text).not.toContain("Preview and prerelease branches");
    expect(jobs.doc["launchset-preview-sweep"]).toBeUndefined();
    expect(jobs.text).not.toContain("LAUNCHSET_PREVIEW_SWEEP");
    expect(root.text).not.toContain("LAUNCHSET_PREVIEW_SWEEP");
  });

  it("puts every job in the given stage", () => {
    const { jobs } = render(sampleConfig, { stage: "release" });
    expect(job(jobs.doc, ".launchset-cli").stage).toBe("release");
    expect(job(jobs.doc, "launchset-build").stage).toBe("release");
    expect(job(jobs.doc, "launchset-preview").stage).toBe("release");
    expect(render(sampleConfig, { stage: "deploy: prod" }).jobs.doc[".launchset-cli"]?.stage).toBe(
      "deploy: prod",
    );
    expect(() => render(sampleConfig, { stage: " " })).toThrow(/not a GitLab CI stage name/);
  });

  it("quotes a label with special characters and matches only whole labels", () => {
    const label = "preview: [ok] (a.b)/c@d";
    const config = resolveConfig({ ...sampleInput, preview: { ...sampleInput.preview, label } });
    const { jobs } = render(config);
    const rules = rulesOf(jobs.doc, "launchset-preview-plan");
    expect(when(rules, mr("main", { CI_MERGE_REQUEST_LABELS: `bug,${label}` }))).toBe("on_success");
    expect(when(rules, mr("main", { CI_MERGE_REQUEST_LABELS: `${label}x` }))).toBe("manual");
    expect(when(rules, mr("main", { CI_MERGE_REQUEST_LABELS: "preview" }))).toBe("manual");
    expect(jobs.text).toContain("preview: \\\\[ok\\\\] \\\\(a\\\\.b\\\\)\\\\/c\\\\x40d");
  });
});

describe("the targets file", () => {
  const targets = rendered.targets.doc;

  it("has one hidden job per target with a script and no rules", () => {
    expect(Object.keys(targets)).toEqual([
      ".launchset-api",
      ".launchset-hub",
      ".launchset-web",
      ".launchset-android",
      ".launchset-ios",
      ".launchset-npm",
    ]);
    for (const name of Object.keys(targets)) {
      const value = job(targets, name);
      expect(value.script?.length).toBeGreaterThan(0);
      expect(value.rules).toBeUndefined();
      expect(value.stage).toBeUndefined();
    }
  });

  it("docker on the GitLab registry: dind, Node for launchset, CI_REGISTRY login and verify credentials", () => {
    const api = job(targets, ".launchset-api");
    expect(api.image).toBe("docker:29");
    expect(api.services).toEqual(["docker:29-dind"]);
    expect(api.variables).toEqual({
      DOCKER_TLS_CERTDIR: "/certs",
      LAUNCHSET_REGISTRY_USERNAME: "$CI_REGISTRY_USER",
      LAUNCHSET_REGISTRY_PASSWORD: "$CI_REGISTRY_PASSWORD",
      LAUNCHSET_REGISTRY_HOST: "registry.gitlab.com",
    });
    expect(api.before_script).toEqual([
      "apk add --no-cache nodejs-current npm git",
      'echo "$CI_REGISTRY_PASSWORD" | docker login --username "$CI_REGISTRY_USER" --password-stdin "$CI_REGISTRY"',
    ]);
    expect(api.script).toEqual([
      "DOCKER_TAG_ARGS=$(printf ' --tag %s' $LAUNCHSET_DOCKER_TAGS)",
      "DOCKER_LABEL_ARGS=$(printf ' --label %s' $LAUNCHSET_DOCKER_LABELS)",
      "docker buildx build $DOCKER_TAG_ARGS $DOCKER_LABEL_ARGS --file apps/api/Dockerfile --push apps/api",
    ]);
  });

  it("docker on Docker Hub: DOCKER_USERNAME / DOCKER_PASSWORD, no registry variables", () => {
    const hub = job(targets, ".launchset-hub");
    expect(hub.variables).toEqual({ DOCKER_TLS_CERTDIR: "/certs" });
    expect(hub.before_script?.[1]).toBe(
      'echo "$DOCKER_PASSWORD" | docker login --username "$DOCKER_USERNAME" --password-stdin',
    );
    expect(hub.script?.at(-1)).toBe(
      "docker buildx build $DOCKER_TAG_ARGS $DOCKER_LABEL_ARGS --push .",
    );
  });

  it("a self-managed registry counts as GitLab's when given; platforms add QEMU", () => {
    const config = resolveConfig({
      targets: {
        api: { type: "docker", image: "registry.example.com/g/api", verify: ["registry"] },
      },
    });
    const doc = render(config, {
      gitlabRegistries: ["registry.example.com"],
      hints: { api: { platforms: "linux/amd64,linux/arm64" } },
    }).targets.doc;
    const api = job(doc, ".launchset-api");
    expect(api.variables?.LAUNCHSET_REGISTRY_HOST).toBe("registry.example.com");
    expect(api.before_script?.[1]).toContain('--password-stdin "$CI_REGISTRY"');
    expect(api.script).toContain("docker run --privileged --rm tonistiigi/binfmt --install all");
    expect(api.script?.at(-1)).toContain("--platform linux/amd64,linux/arm64 --push .");
    const other = render(config).targets.doc;
    expect(job(other, ".launchset-api").before_script?.[1]).toBe(
      'echo "$DOCKER_PASSWORD" | docker login --username "$DOCKER_USERNAME" --password-stdin registry.example.com',
    );
  });

  it("web, android and ios start with a failing 'no build steps' line", () => {
    for (const name of [".launchset-web", ".launchset-android", ".launchset-ios"]) {
      expect(job(targets, name).script?.[0]).toMatch(/^echo "No build steps for .+"; exit 1$/);
    }
  });

  it("android: an Android SDK image with Node, a user npm prefix and the Gradle dir", () => {
    const android = job(targets, ".launchset-android");
    expect(android.image).toBe("cimg/android:2026.11-node");
    expect(android.before_script?.[0]).toContain("NPM_CONFIG_PREFIX");
    expect(rendered.targets.text).toContain("# - cd apps/mobile/android");
    expect(rendered.targets.text).toContain('--package_name "com.acme.app"');
    expect(rendered.targets.text).toContain("release) PLAY_TRACK=production ;;");
    expect(rendered.targets.text).toContain("LAUNCHSET_PLAY_SERVICE_ACCOUNT_JSON");
  });

  it('android with verify: ["amazon"]: names the Amazon credentials', () => {
    const config = resolveConfig({
      targets: {
        firetv: {
          type: "android",
          source: { kind: "gradle", file: "app/build.gradle" },
          amazon: { appId: "amzn1.devportal.mobileapp.abc" },
          verify: ["amazon"],
        },
      },
    });
    const text = render(config).targets.text;
    expect(text).toContain("LAUNCHSET_AMAZON_CLIENT_ID");
    expect(text).toContain("LAUNCHSET_AMAZON_CLIENT_SECRET");
    expect(text).not.toContain("reads Google Play");
  });

  it("ios: GitLab's hosted macOS runner tag and image", () => {
    const ios = job(targets, ".launchset-ios");
    expect(ios.tags).toEqual(["saas-macos-medium-m1"]);
    expect(ios.image).toBe("macos-26-xcode-26");
    expect(rendered.targets.text).toContain(
      '-project "apps/mobile/ios/App.xcodeproj" -scheme "App"',
    );
    expect(rendered.targets.text).toContain("LAUNCHSET_ASC_KEY_ID");
  });

  it("npm: publishes releases and prereleases with NPM_TOKEN, verify reads with NODE_AUTH_TOKEN", () => {
    const npm = job(targets, ".launchset-npm");
    expect(npm.variables).toEqual({ NODE_AUTH_TOKEN: "$NPM_TOKEN" });
    expect(npm.script).toEqual([
      'npm config set "//registry.npmjs.org/:_authToken" "$NPM_TOKEN"',
      'if [ "$LAUNCHSET_CHANNEL" != "preview" ]; then npm publish --tag "$LAUNCHSET_DIST_TAG"; fi',
    ]);
  });
});

describe("the root .gitlab-ci.yml", () => {
  it("switches between branch and MR pipelines and includes launchset's jobs", () => {
    const root = renderGitLabCiRoot(sampleConfig);
    expect(root.path).toBe(".gitlab-ci.yml");
    const doc = parseGitLabYaml(root.content) as {
      workflow: { rules: Rule[]; auto_cancel: unknown };
      include: unknown;
    };
    expect(doc.include).toEqual([{ local: ".gitlab/launchset.yml" }]);
    expect(doc.workflow.auto_cancel).toEqual({ on_new_commit: "interruptible" });
    const rules = doc.workflow.rules;
    const open = { CI_OPEN_MERGE_REQUESTS: "acme/app!1" };
    expect(when(rules, mr("main"))).toBe("on_success");
    expect(when(rules, push("feature-x"))).toBe("on_success");
    expect(when(rules, { ...push("feature-x"), ...open })).toBe("never");
    // Preview and prerelease branches build every push, also with an open MR.
    expect(when(rules, { ...push("next/2.0"), ...open })).toBe("on_success");
    expect(when(rules, { ...push("develop"), ...open })).toBe("on_success");
    // Manual runs always run.
    expect(when(rules, { CI_PIPELINE_SOURCE: "web", CI_COMMIT_BRANCH: "x", ...open })).toBe(
      "on_success",
    );
    expect(when(rules, { CI_PIPELINE_SOURCE: "push", CI_COMMIT_TAG: "v1.0.0" })).toBe("never");
    expect(GITLAB_INCLUDE_SNIPPET).toBe("include:\n  - local: .gitlab/launchset.yml\n");
  });
});

describe("RE2 patterns", () => {
  const branches = [
    "main",
    "develop",
    "feature/login",
    "feature/a/b",
    "feature",
    "next/2.0",
    "release/1.4.x",
    "release/01.4.x",
    "v1.x-beta",
    "a.b",
    "axb",
    "hot@fix",
  ];

  it.each([
    "main",
    "feature/*",
    "feature/**",
    "**/beta",
    "*-beta",
    "v?.x-beta",
    "{develop,main}",
    "release/[0-9]*",
    "a.b",
    "hot@fix",
  ])("a glob %s matches the branches picomatch matches", (glob) => {
    const regex = new RegExp(branchGlobRe2(glob));
    const isMatch = picomatch(glob, { dot: true });
    for (const branch of branches)
      expect([branch, regex.test(branch)]).toEqual([branch, isMatch(branch)]);
  });

  it("escapes / and @ for GitLab and regex characters", () => {
    expect(re2Escape("a/b.c@d")).toBe("a\\/b\\.c\\x40d");
    expect(branchGlobRe2("feature/*")).toBe("^feature\\/[^\\/]*$");
    expect(branchCondition("$CI_COMMIT_BRANCH", "main")).toBe('$CI_COMMIT_BRANCH == "main"');
    expect(branchCondition("$CI_COMMIT_BRANCH", "a b")).toBe("$CI_COMMIT_BRANCH =~ /^a b$/");
  });

  it("extglobs become a superset: the literal prefix and anything", () => {
    expect(branchGlobRe2("release/!(old)")).toBe("^release\\/.*$");
  });

  it("maintenance branches: <major>.<minor> in place of the *", () => {
    const regex = new RegExp(maintenanceRe2("release/*.x"));
    expect(regex.test("release/1.4.x")).toBe(true);
    expect(regex.test("release/10.0.x")).toBe(true);
    expect(regex.test("release/01.4.x")).toBe(false);
    expect(regex.test("release/1.4.y")).toBe(false);
    expect(regex.test("release/foo.x")).toBe(false);
  });

  it("labels match whole comma-separated names", () => {
    const regex = new RegExp(labelRe2("a.b+c"));
    expect(regex.test("a.b+c")).toBe(true);
    expect(regex.test("x,a.b+c,y")).toBe(true);
    expect(regex.test("aXb+c")).toBe(false);
    expect(regex.test("a.b+cc")).toBe(false);
  });

  it("yamlScalar quotes only when needed", () => {
    expect(yamlScalar('$A == "b"')).toBe('$A == "b"');
    expect(yamlScalar("a: b")).toBe('"a: b"');
    expect(yamlScalar("@scope/pkg")).toBe('"@scope/pkg"');
    expect(yamlScalar("x #y")).toBe('"x #y"');
  });
});

describe("Play tracks of a form-factor app in the targets file", () => {
  it("prefixes the example upload's tracks", () => {
    const { targets } = render(
      resolveConfig({
        targets: {
          tv: {
            type: "android",
            source: { kind: "flutter" },
            store: { packageName: "com.acme.app", tracks: ["tv:internal", "tv:production"] },
          },
        },
      }),
    );
    expect(targets.text).toContain(
      "release) PLAY_TRACK=tv:production ;; prerelease) PLAY_TRACK=tv:beta ;; *) PLAY_TRACK=tv:internal ;;",
    );
  });
});

describe("Flutter targets in the targets file", () => {
  const { targets } = render(
    resolveConfig({
      targets: {
        android: {
          type: "android",
          source: { kind: "flutter" },
          store: { packageName: "com.acme.app" },
        },
        ios: { type: "ios", source: { kind: "flutter" } },
      },
    }),
  );

  it("installs Flutter, builds in the Flutter folder and passes launchset's numbers", () => {
    const android = job(targets.doc, ".launchset-android");
    expect(android.image).toBe("cimg/android:2026.11-node");
    expect(android.before_script?.join("\n")).toContain("https://github.com/flutter/flutter.git");
    // A shell runner that keeps $HOME reuses the clone instead of failing on it.
    expect(android.before_script?.join("\n")).toContain('test -d "$HOME/flutter" || git clone');
    expect(targets.text).toContain("# - cd android");
    expect(targets.text).toContain("--aab ../build/app/outputs/bundle/release/app-release.aab");
    expect(targets.text).toContain("# - cd ios");
    expect(job(targets.doc, ".launchset-ios").tags).toEqual(["saas-macos-medium-m1"]);
    expect(targets.text).toContain("# - cd .");
    expect(targets.text).toContain(
      '# - flutter build appbundle --release --build-name "$LAUNCHSET_VERSION" --build-number "$LAUNCHSET_BUILD_NUMBER"',
    );
    expect(targets.text).toContain("# - flutter build ipa --release");
    expect(targets.text).toContain('--package_name "com.acme.app"');
    for (const name of [".launchset-android", ".launchset-ios"]) {
      expect(job(targets.doc, name).script?.[0]).toMatch(/^echo "No build steps for .+"; exit 1$/);
    }
  });
});

describe("the commented cd line of a Flutter target", () => {
  it("stays one YAML string once uncommented, whatever the folder is called", () => {
    for (const dir of ["apps/mobile: test", "apps/mobile #2"]) {
      const { targets } = render(
        resolveConfig({
          targets: { android: { type: "android", source: { kind: "flutter", dir } } },
        }),
      );
      const line = targets.text.split("\n").find((l) => l.trimStart().startsWith('# - "cd '));
      expect(line, dir).toBeDefined();
      const item = (line as string).trimStart().replace(/^# /, "");
      expect(parseYaml(item)).toEqual([`cd '${dir}'`]);
    }
  });
});

describe("the install line", () => {
  /**
   * What the sh install line does with `$LAUNCHSET_CLI`, given an installed version (if any) and
   * whether `npm install` works: "installs <spec>" or "skips", and the job's exit code and stderr.
   */
  function install(spec: string, installed: string | undefined, npmWorks = true) {
    const bin = mkdtempSync(join(tmpdir(), "launchset-install-"));
    const stub = (name: string, body: string) => {
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    };
    stub("npm", npmWorks ? 'echo "installs $6"' : 'echo "npm error EACCES" >&2; exit 243');
    if (installed) stub("launchset", `echo ${installed}`);
    const line = INSTALL_LINES[0] as string;
    const r = spawnSync("/bin/sh", ["-ec", line], {
      env: { PATH: `${bin}:/usr/bin:/bin`, LAUNCHSET_CLI: spec },
      encoding: "utf8",
    });
    rmSync(bin, { recursive: true, force: true });
    return { out: r.stdout.trim() || "skips", code: r.status, stderr: r.stderr };
  }
  const does = (spec: string, installed: string | undefined) => install(spec, installed).out;

  it.skipIf(process.platform === "win32")(
    "installs the pinned version unless the runner has exactly that one",
    () => {
      expect(does("launchset@1.4.0", undefined)).toBe("installs launchset@1.4.0");
      expect(does("launchset@1.4.0", "1.4.0")).toBe("skips");
      // A runner that kept an older launchset (a shell executor) gets the pinned one.
      expect(does("launchset@1.4.0", "1.3.2")).toBe("installs launchset@1.4.0");
      expect(does("launchset@1.4.0-beta.1", "1.4.0-beta.1")).toBe("skips");
      expect(does("@demonsters/launchset@1.2.0", "1.2.0")).toBe("skips");
      // No exact version (a tag, a range, a URL): any launchset on the PATH will do.
      for (const spec of [
        "launchset@latest",
        "launchset@1",
        "launchset@1.x",
        "launchset@^1.2.0",
        "launchset@1.2.3 || 2.0.0",
        "launchset@1.2.3 - 1.9.9",
        "https://example.com/pkg@1.2.3",
      ]) {
        expect(does(spec, "1.3.2")).toBe("skips");
      }
      expect(does("https://example.com/launchset.tgz", "1.3.2")).toBe("skips");
      expect(does("launchset@latest", undefined)).toBe("installs launchset@latest");
    },
  );

  const hasPwsh = spawnSync("pwsh", ["-Version"]).status === 0;
  it.skipIf(!hasPwsh)(
    "honors ranges, case-sensitive pins and install failures in PowerShell",
    () => {
      function run(spec: string, cli: boolean, npm: boolean) {
        const script = [
          "$ErrorActionPreference = 'Stop'",
          "$env:PATH = ''",
          cli ? "function launchset { $global:LASTEXITCODE = 0; '1.2.3-beta' }" : "",
          npm ? "function npm { $global:LASTEXITCODE = 0; 'install called' }" : "",
          ...POWERSHELL_INSTALL_LINES,
        ].join("\n");
        return spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", script], {
          env: { ...process.env, LAUNCHSET_CLI: spec },
          encoding: "utf8",
        });
      }
      const range = run("launchset@1.2.3 - 1.9.9", true, true);
      expect(range.status).toBe(0);
      expect(range.stdout).not.toContain("install called");
      const pin = run("@scope/launchset@1.2.3-BETA", true, true);
      expect(pin.stdout).toContain("install called");
      const fallback = run("launchset@2.0.0", true, false);
      expect(fallback.status).toBe(0);
      expect(fallback.stdout).toContain("could not install launchset@2.0.0");
      expect(run("launchset@2.0.0", false, false).status).not.toBe(0);
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps a launchset it can't replace, with a warning, and fails without one",
    () => {
      // npm's global folder isn't writable for the job's user (installed by an admin).
      const kept = install("launchset@1.4.0", "1.3.2", false);
      expect(kept.code).toBe(0);
      expect(kept.stderr).toContain(
        "warning: could not install launchset@1.4.0, so this job runs launchset 1.3.2 from the PATH",
      );
      const none = install("launchset@1.4.0", undefined, false);
      expect(none.code).not.toBe(0);
      expect(none.stderr).toContain("npm error EACCES");
    },
  );
});
