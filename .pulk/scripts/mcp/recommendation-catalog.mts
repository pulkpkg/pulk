export interface McpRecommendation {
  readonly binaries: readonly string[]
  readonly hosts: readonly string[]
  readonly label: string
  readonly pathMarkers: readonly string[]
  readonly payoff: readonly string[]
  readonly serverNames: readonly string[]
  readonly taskTerms: readonly string[]
  readonly toolPrefixes: readonly string[]
}

export const MCP_RECOMMENDATIONS: readonly McpRecommendation[] = [
  {
    binaries: [],
    hosts: [],
    label: 'Pulk',
    pathMarkers: [],
    payoff: [
      'Find documented local hook bypass phrases and their source README. The lookup never grants authorization.',
    ],
    serverNames: ['pulk'],
    taskTerms: [
      'bypass phrase',
      'force-push bypass',
      'guard bypass',
      'hook bypass',
      'hook authorization phrase',
      'non-pulk push bypass',
    ],
    toolPrefixes: ['mcp__pulk__hook_bypass'],
  },
  {
    binaries: [],
    hosts: [],
    label: 'Fallow',
    pathMarkers: [],
    payoff: ['Analyze dead code or find deterministic duplication.'],
    serverNames: ['pulk-fallow'],
    taskTerms: ['dead code', 'duplicate code', 'code duplication', 'fallow'],
    toolPrefixes: [
      'mcp__pulk-fallow__analyze',
      'mcp__pulk-fallow__find_duplicates',
    ],
  },
  {
    binaries: [],
    hosts: [],
    label: 'Grafana',
    pathMarkers: [],
    payoff: [
      'Use the exposed Grafana dashboard, Prometheus/Mimir, and Tempo tools.',
    ],
    serverNames: ['pulk-grafana'],
    taskTerms: [
      'grafana',
      'prometheus query',
      'mimir query',
      'tempo trace',
      'traceql',
    ],
    toolPrefixes: [
      'mcp__pulk-grafana__search_dashboards',
      'mcp__pulk-grafana__get_dashboard',
      'mcp__pulk-grafana__list_datasources',
      'mcp__pulk-grafana__query_prometheus',
      'mcp__pulk-grafana__query_prometheus_range',
      'mcp__pulk-grafana__search_traces',
      'mcp__pulk-grafana__get_trace',
    ],
  },
  {
    binaries: ['op'],
    hosts: ['1password.com'],
    label: '1Password',
    pathMarkers: ['op://'],
    payoff: [
      'Read approved vault fields without placing secrets in commands or files.',
    ],
    serverNames: ['pulk-1password'],
    taskTerms: ['1password', 'credential', 'secret reference', 'vault'],
    toolPrefixes: ['mcp__pulk-1password__'],
  },
  {
    binaries: [],
    hosts: [],
    label: 'Browser',
    pathMarkers: [],
    payoff: [
      'Use OpenCode Browse through pulk-browser for read-only work in the paired Chrome session. Use agent-browser for isolated flows and browser verification.',
    ],
    serverNames: ['pulk-agent-browser', 'pulk-browser'],
    taskTerms: [
      'agent-browser',
      'authenticated browser',
      'browser automation',
      'browser session',
      'browser flow',
      'saved flow',
      'web login',
    ],
    toolPrefixes: ['mcp__pulk-agent-browser__', 'mcp__pulk-browser__'],
  },
  {
    binaries: ['agent-desktop'],
    hosts: [],
    label: 'Desktop',
    pathMarkers: [],
    payoff: [
      'Inspect desktop accessibility state and control the host or an agent-desktop guest. The macOS guest isolates its desktop and disk but shares the host network; desktop actions require the explicit connector-write phrase.',
    ],
    serverNames: ['pulk-agent-desktop'],
    taskTerms: [
      'agent desktop',
      'computer use',
      'desktop automation',
      'desktop app',
      'desktop sandbox',
      'macos vm',
      'virtual machine',
    ],
    toolPrefixes: [
      'mcp__pulk-agent-desktop__desktop_get_',
      'mcp__pulk-agent-desktop__desktop_find',
      'mcp__pulk-agent-desktop__desktop_list_',
      'mcp__pulk-agent-desktop__desktop_sandbox_',
    ],
  },
  {
    binaries: [],
    hosts: [],
    label: 'FFF',
    pathMarkers: [],
    payoff: [
      'Search file names and contents with frecency ranking and multi-pattern queries.',
    ],
    serverNames: ['pulk-fff'],
    taskTerms: ['code search', 'find files', 'grep', 'ripgrep', 'search files'],
    toolPrefixes: [
      'mcp__pulk-fff__grep',
      'mcp__pulk-fff__find_files',
      'mcp__pulk-fff__multi_grep',
    ],
  },
  {
    binaries: [],
    hosts: ['linear.app'],
    label: 'Linear',
    pathMarkers: [],
    payoff: [
      'Read and update issues, projects, cycles, comments, and statuses.',
    ],
    serverNames: ['pulk-linear'],
    taskTerms: ['linear', 'project cycle', 'project issue'],
    toolPrefixes: ['mcp__pulk-linear__'],
  },
  {
    binaries: [],
    hosts: ['notion.com', 'notion.so'],
    label: 'Notion',
    pathMarkers: [],
    payoff: [
      'Search and update workspace pages, databases, and comments as structured blocks. If the Notion MCP is unavailable, use OpenCode Browse with a narrowly scoped, user-confirmed task.',
    ],
    serverNames: ['pulk-notion'],
    taskTerms: ['notion', 'workspace database', 'workspace page'],
    toolPrefixes: ['mcp__pulk-notion__'],
  },
  {
    binaries: [],
    hosts: ['docs.readme.com', 'readme.com'],
    label: 'ReadMe',
    pathMarkers: [],
    payoff: ['Query product and API documentation as structured content.'],
    serverNames: ['pulk-readme'],
    taskTerms: ['api documentation', 'readme docs'],
    toolPrefixes: ['mcp__pulk-readme__'],
  },
  {
    binaries: [],
    hosts: ['refero.design'],
    label: 'Refero',
    pathMarkers: [],
    payoff: ['Find reference screens, flows, styles, and similar designs.'],
    serverNames: ['pulk-refero'],
    taskTerms: ['design reference', 'refero', 'screen inspiration'],
    toolPrefixes: ['mcp__pulk-refero__'],
  },
  {
    binaries: [],
    hosts: ['sanity.io'],
    label: 'Sanity',
    pathMarkers: [],
    payoff: [
      'Query and update structured CMS content through the configured project.',
    ],
    serverNames: ['pulk-sanity'],
    taskTerms: ['cms content', 'content lake', 'sanity'],
    toolPrefixes: ['mcp__pulk-sanity__'],
  },
  {
    binaries: [],
    hosts: ['slack.com'],
    label: 'Slack',
    pathMarkers: [],
    payoff: [
      'Read channels and threads as typed records and post operator-authored messages. If the Slack MCP is unavailable, use OpenCode Browse with a narrowly scoped, user-confirmed task.',
    ],
    serverNames: ['pulk-slack', 'feet-slack'],
    taskTerms: ['channel message', 'slack', 'thread message'],
    toolPrefixes: ['mcp__pulk-slack__', 'mcp__feet-slack__'],
  },
]
