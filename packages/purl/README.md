# @pulk/purl

<picture><img src="https://raw.githubusercontent.com/pulkpkg/pulk/HEAD/assets/badges/purl.svg?v=4b7ce6d0e5bf" height="20" alt="Coverage" /></picture>

Parse, build, and match Package URLs and version ranges.

## Install

```sh
pnpm add @pulk/purl
```

## Usage

```ts
import { PackageURL } from '@pulk/purl'

const purl = PackageURL.fromString('pkg:npm/%40pulk/purl@0.1.0')
console.log(purl.name, purl.version)
```

## License

MIT
