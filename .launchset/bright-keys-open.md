---
bump: minor
---

GitLab commands accept OAuth tokens, such as glab's (`LAUNCHSET_TOKEN=$(glab config get token --host gitlab.com)`). launchset now sends GitLab tokens as `Authorization: Bearer` instead of `PRIVATE-TOKEN`; `CI_JOB_TOKEN` is still sent as `JOB-TOKEN`.
