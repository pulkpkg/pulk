# Setup signing

Set up Azure and Apple signing for a repo.

## Azure

1. Make an Azure Artifact Signing account and cert profile.
2. Make a service principal and give it the `Artifact Signing Certificate Profile Signer` role.
3. Add the six `AZURE_*` secrets to the `sign-azure-artifact` GitHub env.

## Apple

1. Join the Apple Dev Program.
2. Make a `Developer ID Application` cert and save it as `.p12`.
3. Make an App Store Connect API key (`.p8`).
4. Add the eight `APPLE_*` secrets to the `sign-apple-developer-id` GitHub env.

## Check

Run a release job in dry-run or tag mode and check that both sign jobs pass.
