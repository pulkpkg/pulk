# Install path enforcement

1. Hydrate the pulk payload with `pnpm run pulk:update`.
2. Apply the Pulk package-script sync for the member. The canonical `check:paths` script runs `.pulk/scripts/check/paths-are-valid.mts`.
3. Verify that `pnpm check` and preflight use that aggregate entry. Hydrate the registered path hooks through the pulk payload.
4. Run `pnpm run check:paths --json`. Inspect each entry in `data.checks` and fix failed checks.

Path exemptions live in `pathsAllowlist` within `.config/repo/pulk.json`.
An absent key means no exemptions. Each exemption requires a reason.
Use the pulk payload for the runner, checks, shared helpers, hooks, and doctrine.
