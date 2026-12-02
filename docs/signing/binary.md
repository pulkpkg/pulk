# Binary signing

Pulk signs release bins for Windows and macOS. Unit tests never use prod keys.

## Windows

Release jobs sign Windows bins with Azure (`sign-azure-artifact` env).

Required secrets in `sign-azure-artifact`:

- `AZURE_CLIENT_ID`
- `AZURE_CLIENT_SECRET`
- `AZURE_TENANT_ID`
- `AZURE_CODE_SIGNING_ENDPOINT`
- `AZURE_CODE_SIGNING_ACCOUNT`
- `AZURE_CERT_PROFILE`

## macOS

Release jobs sign macOS bins with Apple (`sign-apple-developer-id` env).

Required secrets in `sign-apple-developer-id`:

- `APPLE_CERTIFICATE_P12`
- `APPLE_CERTIFICATE_PASSWORD`
- `APPLE_SIGNING_IDENTITY`
- `APPLE_KEYCHAIN_PASSWORD`
- `APPLE_API_KEY_ID`
- `APPLE_API_ISSUER_ID`
- `APPLE_API_KEY_P8`
- `APPLE_TEAM_ID`

Local macOS tests use ad-hoc signing (`codesign -s -`). They never use prod keys.

## Setup guide

See [Setup signing](setup.md) for the full steps.
