---
bump: patch
---

`finalize` no longer releases a version when a target's marker tag points to another commit than the release commit. Before, a marker such as `launchset/web@2.0.0` left on another commit by an abandoned attempt, or pushed by hand, counted as shipped, and `finalize` pushed `v2.0.0` although `web` never shipped the release commit.
  Such a marker doesn't count anymore. `finalize` fails and names it, the release job refuses to publish (it would build and upload, then fail to mark), and `launchset status` shows it under the unfinished release. launchset never moves tags: delete the marker if nothing shipped from that commit, or release a new version.
