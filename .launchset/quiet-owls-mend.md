---
bump: patch
---

`--ci` no longer fails with `EACCES` on `plan.json` in GitLab build jobs whose image runs as a non-root user, such as `cimg/android` for Android targets.
  `stamp`, `verify` and `mark` leave `plan.json` alone when it already holds the plan, and a `--ci` file the job's user can't write in place (an artifact the runner unpacked as root) is replaced instead. If its folder isn't writable either, the error names the file and what to do.
