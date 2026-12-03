---
bump: patch
---

`launchset mark` no longer pushes the marker tag when it can't update the release. With `--version` for a manual target, it checks the token and reads the release before the push; when the release update still fails after the push, the error says the marker was pushed and that running the same `mark` again finishes it.
