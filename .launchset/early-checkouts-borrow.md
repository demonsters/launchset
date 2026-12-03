---
bump: patch
---

GitLab: a build job that retries an unfinished release (or a merged results pipeline) no longer fails when its image runs as another user than the runner's clone, such as `cimg/android` as `circleci`. Before, its `git checkout` of the release commit stopped the job with `.git/index.lock: Permission denied` before anything was built.
  When `.git` isn't writable, the job now keeps HEAD and the index in a temporary folder of its own and sets `GIT_DIR` and `GIT_WORK_TREE` to it for the rest of the job. The checkout also runs before your `before_script` now, so a `before_script` that installs dependencies installs the release commit's, not the pipeline commit's. If the image only gets git, or trusts the checkout (`safe.directory`), in your `before_script`, the checkout comes right after it. In a job that takes the `GIT_DIR` path, a step that runs git in another repository (a git dependency, `fastlane match`) needs `unset GIT_DIR GIT_WORK_TREE` first.
