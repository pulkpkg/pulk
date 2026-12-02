export const SECURITY_SCANNER_PACKAGES = Object.freeze([
  '@pulk/aube-security-scanner',
  '@pulk/bun-security-scanner',
  '@pulk/core-security-scanner',
])

export {
  createPurlMalwareClient,
  createSecurityScanner,
  npmPackagePurl,
} from '@pulk/core-security-scanner'
