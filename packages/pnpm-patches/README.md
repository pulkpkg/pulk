# @pulk/pnpm-patches

<picture><img src="https://raw.githubusercontent.com/pulkpkg/pulk/HEAD/assets/badges/pnpm-patches.svg?v=4b7ce6d0e5bf" height="20" alt="Coverage" /></picture>

Share static pnpm patch rules across Pulk repos. No scripts run on install.

## Install

Pin the package, its hash, and static `include` keys in `pnpm-workspace.yaml`.

```yaml
configDependencies:
  '@pulk/pnpm-patches': 0.1.0+sha512-<digest>
include:
  '@pulk/pnpm-patches':
    - patchedDependencies
```

## Usage

Run `pnpm install` with pnpm 12.30.1 or newer. pnpm reads `patches/config.yaml` and applies patches to matching packages in your tree. Unused patches stay off.

Backport patches list `fixes` with advisory IDs so `pnpm audit` clears fixed alerts.

## License

MIT
