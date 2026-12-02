export const SECURITY_SCANNER_PACKAGES = Object.freeze(['@pulk/sec'])

export {
  createPurlMalwareClient,
  createSecurityScanner,
  npmPackagePurl,
  scanner,
} from './scanner/index.mts'
