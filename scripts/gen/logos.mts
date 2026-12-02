#!/usr/bin/env node
/**
 * @file Generate or check drift for the pulk brand and repository SVGs
 *   (`assets/icon.svg`, `assets/logo.svg`, and `assets/brand/*`).
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const BLUE = '#3b82f6';
const DARK_INK = '#f5f5f5';
const LIGHT_INK = '#111827';

// C3 Mark (x0 = 202, 126.875 x 101.5)
const MARK_HULL = '0,84 42,84 105,0 126.875,0 50.75,101.5 0,101.5';
const MARK_PAYLOAD = '0,0 90,0 36,72 0,72';

// C4 Lockup (x0 = 220, 452.875 x 101.5)
const LOCKUP_HULL = '0,84 368,84 431,0 452.875,0 376.75,101.5 0,101.5';
const LOCKUP_PAYLOAD = '0,0 72,0 18,72 0,72';

const WEDGES = [
  '72,0 78,0 78,72 18,72',
  '146,0 152,0 152,72 92,72',
  '228,0 234,0 234,72 202,72 202,34.7',
  '292,0 298,0 298,72 238,72',
];

function pulkPaths(fillAttr: string): string {
  return [
    `<path d="M72,0 H108 C121.5,0 132,9.5 132,24 C132,38.5 121.5,48 108,48 H89.5 V72 H72 Z M89.5,13.5 H104 C110.5,13.5 114.5,17.8 114.5,24 C114.5,30.2 110.5,34.5 104,34.5 H89.5 Z" ${fillAttr} fill-rule="evenodd"/>`,
    `<path d="M146,0 H163.5 V43 C163.5,52 170,57.5 179,57.5 C188,57.5 194.5,52 194.5,43 V0 H212 V44 C212,61.5 198.5,72 179,72 C159.5,72 146,61.5 146,44 Z" ${fillAttr}/>`,
    `<path d="M228,0 H245.5 V57.5 H278 V72 H228 Z" ${fillAttr}/>`,
    `<path d="M292,0 H309.5 V30 L333.5,0 H353.5 L326,32 L355,72 H334.5 L314,42 L309.5,47.5 V72 H292 Z" ${fillAttr}/>`,
  ].join('\n    ');
}

function z4Gradient(endColor: string, endOpacity: string): string {
  return `<linearGradient id="pulk-z4" x1="0" y1="1" x2="0.75" y2="0"><stop offset="0%" stop-color="#60a5fa" stop-opacity="0.72"/><stop offset="55%" stop-color="#2563eb" stop-opacity="0.36"/><stop offset="100%" stop-color="${endColor}" stop-opacity="${endOpacity}"/></linearGradient>`;
}

const ADAPTIVE_STYLE = `<style>.ink{fill:${LIGHT_INK}}@media(prefers-color-scheme:dark){.ink{fill:${DARK_INK}}}</style>`;

function renderMarkSvg(inkMode: 'adaptive' | 'dark' | 'light'): string {
  const style = inkMode === 'adaptive' ? `\n  ${ADAPTIVE_STYLE}` : '';
  const fillAttr =
    inkMode === 'adaptive'
      ? 'class="ink"'
      : `fill="${inkMode === 'dark' ? DARK_INK : LIGHT_INK}"`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 102">${style}
  <g transform="translate(0.56, 0.25)">
    <polygon points="${MARK_HULL}" ${fillAttr}/>
    <polygon points="${MARK_PAYLOAD}" fill="${BLUE}"/>
  </g>
</svg>
`;
}

function renderLogoSvg(inkMode: 'adaptive' | 'dark' | 'light'): string {
  const style = inkMode === 'adaptive' ? `\n  ${ADAPTIVE_STYLE}` : '';
  const fillAttr =
    inkMode === 'adaptive'
      ? 'class="ink"'
      : `fill="${inkMode === 'dark' ? DARK_INK : LIGHT_INK}"`;
  const grad =
    inkMode === 'light'
      ? z4Gradient('#1d4ed8', '0.04')
      : z4Gradient('#0f172a', '0.06');
  const wedgesSvg = WEDGES.map(
    (pts) => `<polygon points="${pts}" fill="url(#pulk-z4)"/>`,
  ).join('\n    ');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 454 102">${style}
  <defs>
    ${grad}
  </defs>
  <g transform="translate(0.56, 0.25)">
    <polygon points="${LOCKUP_HULL}" ${fillAttr}/>
    ${wedgesSvg}
    ${pulkPaths(fillAttr)}
    <polygon points="${LOCKUP_PAYLOAD}" fill="${BLUE}"/>
  </g>
</svg>
`;
}

function renderAvatarSvg(theme: 'dark' | 'light'): string {
  const bg = theme === 'dark' ? '#0c0e12' : '#f6f7f9';
  const ink = theme === 'dark' ? DARK_INK : LIGHT_INK;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 180 180">
  <rect width="180" height="180" fill="${bg}"/>
  <g transform="translate(26.56, 39.25)">
    <polygon points="${MARK_HULL}" fill="${ink}"/>
    <polygon points="${MARK_PAYLOAD}" fill="${BLUE}"/>
  </g>
</svg>
`;
}

const markAdaptive = renderMarkSvg('adaptive');
const logoAdaptive = renderLogoSvg('adaptive');

export const LOGO_OUTPUTS = new Map<string, string>([
  ['assets/icon.svg', markAdaptive],
  ['assets/logo.svg', logoAdaptive],
  ['assets/brand/pulk-mark.svg', markAdaptive],
  ['assets/brand/pulk-mark-dark.svg', renderMarkSvg('dark')],
  ['assets/brand/pulk-mark-light.svg', renderMarkSvg('light')],
  ['assets/brand/pulk-logo.svg', logoAdaptive],
  ['assets/brand/pulk-logo-dark.svg', renderLogoSvg('dark')],
  ['assets/brand/pulk-logo-light.svg', renderLogoSvg('light')],
  ['assets/brand/pulk-avatar-dark.svg', renderAvatarSvg('dark')],
  ['assets/brand/pulk-avatar-light.svg', renderAvatarSvg('light')],
]);

async function readOptional(filename: string): Promise<string | undefined> {
  try {
    return await fs.readFile(filename, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

export async function runLogos({
  check = false,
  json = false,
  rootDir = REPO_ROOT,
}: {
  check?: boolean;
  json?: boolean;
  rootDir?: string;
} = {}): Promise<number> {
  const changed: string[] = [];
  for (const [relativePath, svg] of LOGO_OUTPUTS) {
    const filename = path.join(rootDir, relativePath);
    const current = await readOptional(filename);
    if (current === svg) {
      continue;
    }
    changed.push(relativePath);
    if (!check) {
      await fs.mkdir(path.dirname(filename), { recursive: true });
      await fs.writeFile(filename, svg, 'utf8');
    }
  }
  const ok = !check || changed.length === 0;
  if (json) {
    console.log(
      JSON.stringify({ ok, check, count: LOGO_OUTPUTS.size, changed }, null, 2),
    );
    return ok ? 0 : 1;
  }
  if (!ok) {
    console.error(`Logo SVGs out of date: ${changed.join(', ')}`);
    return 1;
  }
  console.log(
    check
      ? 'Logo SVGs are current.'
      : `Generated ${LOGO_OUTPUTS.size} pulk logo SVGs${changed.length ? ` (${changed.join(', ')})` : ' (already current)'}.`,
  );
  return 0;
}

export const meta = {
  describe:
    'Generate or verify drift for the pulk brand and repository logo SVGs',
  help: 'Usage: node scripts/gen/logos.mts [--check] [--json]',
  json: 'native',
  mutates: true,
  intents: ['generate brand logo svgs', 'check logo svgs for drift'],
} as const;

const args = process.argv.slice(2);
const allowed = new Set(['--check', '--json']);
const extraArgs = args.filter((arg) => !allowed.has(arg));
if (extraArgs.length > 0) {
  throw new Error(`Unknown arguments: ${extraArgs.join(' ')}`);
}
process.exitCode = await runLogos({
  check: args.includes('--check'),
  json: args.includes('--json'),
});
