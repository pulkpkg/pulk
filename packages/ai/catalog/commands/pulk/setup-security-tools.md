---
description: Install Pulk security tools and configure the local API token. Run /setup-repo for the full onboarding wizard.
---

Install Pulk's local security tools and configure the API token.

## What this sets up

AgentShield, Zizmor, TruffleHog, Trivy, OpenGrep, SkillSpector, uv, and the
native messaging host. The API token is stored in the OS keychain.

Package-manager Pulk Guard shims are configured separately by the local tool
bootstrap:

```sh
node .pulk/scripts/setup/tools.mts
```

## Run security setup

```sh
node .pulk/scripts/setup/security/run.mts
```

Use `/setup-token` to configure only the token, or `/setup-repo` for the full
onboarding workflow. Setup is safe to rerun.
