---
bump: patch
---

`launchset stamp` replaces a build file it can't write in place (one another user owns, in a folder the job can write), as it already did for the `--ci` files, instead of failing with `EACCES`.
