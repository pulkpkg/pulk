export const MCP_DOMAIN = 'mcp'

export const MCP_PRESETS = Object.freeze({
  recommended: Object.freeze({
    description:
      'Default Pulk MCP server over stdio with catalog and skill tools',
    domain: MCP_DOMAIN,
    id: 'mcp/recommended',
    packages: Object.freeze(['@pulk/ai']),
    servers: Object.freeze(['pulk-mcp']),
    transport: 'stdio',
  }),
})

export function listMcpPresets() {
  return Object.values(MCP_PRESETS)
}

export function getMcpPreset(name: string) {
  return Object.hasOwn(MCP_PRESETS, name)
    ? MCP_PRESETS[name as keyof typeof MCP_PRESETS]
    : undefined
}
