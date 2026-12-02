---
bump: patch
---

GitLab: a job installs `LAUNCHSET_CLI` unless the runner already has exactly that version. Before, any `launchset` on the `PATH` was used, so a runner that keeps npm's global folder between jobs (a shell executor, such as a self-managed Mac or Windows runner) kept running the first version it installed.
  A spec without an exact version (`launchset@latest`) still uses any `launchset` on the `PATH`, and when the install fails but the runner has a `launchset`, the job warns and uses it.
