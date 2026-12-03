---
bump: patch
---

`launchset mark` works in a checkout whose `.git` the job's user can't write, such as a GitLab build job whose image runs as another user than the runner that cloned it (`cimg/android` runs as `circleci`). It used to fail after the upload, so the release never finished.
  When git can't write `.git`, launchset runs it in a temporary copy that borrows the checkout's objects, so it can still fetch the tags and push the marker. A git command that fails because it can't write `.git` gets a hint about the checkout's owner, not one saying the token lacks push access.
