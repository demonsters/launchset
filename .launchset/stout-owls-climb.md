---
bump: patch
---

`launchset mark` works in a checkout whose `.git` the job's user can't write, such as a GitLab build job whose image runs as another user than the runner that cloned it (`cimg/android` runs as `circleci`). It used to fail after the upload, so the release never finished.
  When `git fetch --tags` can't write to `.git`, launchset reads the remote's tags with `git ls-remote`, and pushes the marker tag straight from the commit, without a local tag. A git command that fails because it can't write to `.git` now gets a hint about the checkout's owner, not one saying the token lacks push access.
