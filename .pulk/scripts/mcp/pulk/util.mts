import type { McpToolResult } from '../protocol.mts'

export type PulkScriptRunner = (
  script: string,
  args?: string[] | undefined,
) => Promise<McpToolResult>
