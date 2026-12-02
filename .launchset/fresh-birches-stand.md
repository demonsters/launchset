---
bump: patch
---

- GitLab runners keep their installed CLI when the requested package is a range or tarball URL. PowerShell also compares prerelease identifiers case-sensitively.
- PowerShell runners warn and use the installed CLI when npm is missing or throws during installation.
