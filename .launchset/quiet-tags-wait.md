---
bump: patch
---

`launchset mark --version` for a manual target reads the release before it pushes the marker tag, so a missing or rejected token no longer leaves a pushed marker behind. When the release update still fails after the push, the error says the marker was pushed and that running the same `mark` again finishes it.
