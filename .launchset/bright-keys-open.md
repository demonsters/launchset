---
bump: minor
---

GitLab commands accept OAuth tokens, such as glab's (`GITLAB_TOKEN=$(glab config get token)`). launchset now sends GitLab tokens as `Authorization: Bearer` instead of `PRIVATE-TOKEN`; `CI_JOB_TOKEN` is still sent as `JOB-TOKEN`.
