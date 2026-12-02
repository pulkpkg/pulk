# @pulk/aube-security-scanner

<picture><img src="https://raw.githubusercontent.com/pulkpkg/pulk/HEAD/assets/badges/aube-security-scanner.svg?v=4b7ce6d0e5bf" height="20" alt="Coverage" /></picture>

Scan npm installs for malware in Aube.

## Install

```sh
pnpm add -D @pulk/aube-security-scanner
```

## Usage

Requires Aube 2.9.0 or newer. Add this to `package.json`:

```json
{
  "engines": {
    "aube": ">=2.9.0"
  }
}
```

Add this to `aube-workspace.yaml`:

```yaml
engineStrict: true
securityScanner: "@pulk/aube-security-scanner"
```

## License

MIT
