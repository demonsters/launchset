---
bump: patch
---

GitLab: `launchset-finalize` and `launchset-preview-comment` in the child pipeline no longer get a `default: cache` from `.gitlab/launchset-targets.yml` or a `gitlab.include` file. A restored cache made the checkout dirty, so the changelog backport of a maintenance release failed.
