---
name: setting-up-binary-signing
description: Onboard Azure Artifact Signing (Windows) and Apple Developer ID + Notarization (macOS) for a repository using OpenCode Browse or agent-browser.
user-invocable: true
model: claude-haiku-4-5
effort: low
metadata:
  internal: 'true'
---

# Setting up binary signing

Use this skill to set up Windows Authenticode signing (Azure Artifact Signing)
and macOS Developer ID signing + notarization for a repository. Read the guide
first:

[`docs/pulk/binary-signing.md`](../../../../../../docs/signing/binary.md)

## Windows signing with Azure Artifact Signing

1. Inspect Azure Portal with OpenCode Browse (`--browse`) or `agent-browser` (`--agent-browser`):

   ```sh
   node .pulk/scripts/registry/azure/artifact-signing.mts status --browse
   ```

2. Preview the durable GitHub OIDC subject and `sign-azure-artifact` secrets:

   ```sh
   node .pulk/scripts/registry/azure/artifact-signing.mts plan --repo OWNER/REPO --owner-id OWNER_ID --repo-id REPO_ID
   ```

3. Provision `sign-azure-artifact` and verify all 6 `AZURE_*` secrets (`--apply`):

   ```sh
   node .pulk/scripts/registry/azure/artifact-signing.mts setup --repo OWNER/REPO --env-file ~/.pulk/repo-backups/azure-env.json --apply
   ```

4. Recreating a GitHub repository changes its numeric `repo_id`. Re-run `plan`
   and update the Entra App Federated Credential subject before running CI.
5. Sign `.exe` and `.node` binaries in CI with:

   ```sh
   node .pulk/scripts/windows/sign.mts --arch x64 <file...>
   ```

## macOS signing with Apple Developer ID

1. Inspect your local keychain and Apple Developer Portal status:

   ```sh
   node .pulk/scripts/registry/apple/repo-signing.mts status --browse
   ```

2. If your keychain lacks the `Developer ID - G2` intermediate certificate,
   import `https://www.apple.com/certificateauthority/DeveloperIDG2CA.cer`.
3. Bundle the `.cer`, `.p12`, and `.p8` into an outside-repo `0600` JSON file,
   then provision `sign-apple-developer-id` and all 8 `APPLE_*` secrets:

   ```sh
   node .pulk/scripts/registry/apple/repo-signing.mts bundle --cert developerID_application.cer --p12 developer-id.p12 --p8 AuthKey.p8 --env-file ~/.pulk/repo-backups/apple-signing-env.json
   node .pulk/scripts/registry/apple/repo-signing.mts setup --repo OWNER/REPO --env-file ~/.pulk/repo-backups/apple-signing-env.json --apply
   ```

4. Sign and notarize Mach-O binaries in CI with:

   ```sh
   node .pulk/scripts/apple/ci-sign.mts --notarize <file...>
   ```

## GitHub secrets for an environment, repo, or organization

Both drivers support `--scope env` (default), `--scope repo`, and `--scope org`:

- `--scope env` (`sign-azure-artifact` / `sign-apple-developer-id`): required for Azure OIDC jobs so GitHub mints an OIDC token matching `repo:<owner>@<ownerId>/<repo>@<repoId>:environment:sign-azure-artifact`, and restricts secret exposure to `main`.
- `--scope org`: shares the 8 `APPLE_*` secrets (or shared `AZURE_*` account settings) across multiple repos in an organization (`https://github.com/organizations/<org>/settings/secrets/actions`):

  ```sh
  node .pulk/scripts/registry/apple/repo-signing.mts setup --scope org --org ORG --visibility selected --repos repo1,repo2 --env-file ~/.pulk/repo-backups/apple-signing-env.json --apply
  ```

- `--scope repo`: sets repository-wide Actions secrets (`https://github.com/<owner>/<repo>/settings/secrets/actions`).
- Audit configured secrets and open the GitHub Actions secrets page with `--browse` or `--agent-browser`:

  ```sh
  node .pulk/scripts/registry/azure/artifact-signing.mts secrets --scope repo --repo OWNER/REPO --browse
  node .pulk/scripts/registry/apple/repo-signing.mts secrets --scope org --org ORG --agent-browser
  ```

## Avoid oversigning

- Never burn Azure HSM or Apple Notary quota on PRs, branch pushes, or dry-run builds: use `ci-sign.mts --ad-hoc` on macOS and `windows/sign.mts --dry-run` on Windows.
- Gate real signing on `release` / tag / explicit publish dispatch, and run a post-sign smoke test (`scripts/ci/native-binaries.mts smoke`) right after signing.
