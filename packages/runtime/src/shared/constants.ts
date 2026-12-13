import type {PruningConfig} from './types.js'
import v2PinFile from './opencode-v2-pin.json'

// Storage paths
export const OPENCODE_STORAGE_PATH = '~/.local/share/opencode/storage' as const
export const OPENCODE_AUTH_PATH = '~/.local/share/opencode/auth.json' as const

// Files to exclude from cache (security-sensitive)
export const CACHE_EXCLUSIONS = ['auth.json', '.env', '*.key', '*.pem'] as const

// Default configuration - per RFC-001
export const DEFAULT_SESSION_RETENTION = 50
export const DEFAULT_MAX_AGE_DAYS = 30
export const DEFAULT_PRUNING_CONFIG: PruningConfig = {
  maxSessions: DEFAULT_SESSION_RETENTION,
  maxAgeDays: DEFAULT_MAX_AGE_DAYS,
}

// SDK execution defaults - per RFC-013
export const DEFAULT_TIMEOUT_MS = 1800000 // 30 minutes

// OpenCode server bootstrap budget: how long the server gets to start listening. Passed explicitly so the
// budget is observable and adjustable through the `server-bootstrap-timeout` input.
export const DEFAULT_SERVER_BOOTSTRAP_TIMEOUT_MS = 5000

// Default model for OpenCode Zen - ensures inference starts
export const DEFAULT_MODEL = {
  providerID: 'opencode',
  modelID: 'big-pickle',
} as const

// Setup consolidation defaults
// DEFAULT_OPENCODE_VERSION is the stock OpenCode V2 pin, read from opencode-v2-pin.json: the one place the
// version and the per-asset sha256 digests are recorded (Renovate bumps it and regenerates the digests; the
// workspace Dockerfile reads the same file). A V2 install succeeds only against those digests.
export const DEFAULT_OPENCODE_VERSION: string = v2PinFile.version
export const DEFAULT_SYSTEMATIC_VERSION = '3.42.0'

// Systematic for OpenCode V2. 3.27.x loads on both V1 and V2, so the V2 path installs DEFAULT_SYSTEMATIC_VERSION too
// and there is no separate V2 pin. The plugin id is the `id` of the object the package's default export carries
// (`systematicPlugin = {id: "systematic", ...}` in `@fro.bot/systematic` `dist/index.js`); `GET /api/plugin` lists it
// under that id. Dockerfile ARG SYSTEMATIC_VERSION in deploy/workspace.Dockerfile must equal DEFAULT_SYSTEMATIC_VERSION,
// and deploy/scripts/workspace-v2-image.test.mjs keeps them in step.
export const SYSTEMATIC_PACKAGE = '@fro.bot/systematic'
export const SYSTEMATIC_V2_PLUGIN_ID = 'systematic'

// The fro-bot OpenCode V2 plugin (packages/opencode-plugin); the package duplicates the id and a test keeps them equal.
// The version is the one published to npm, installed at image build time. Dockerfile ARG FRO_BOT_PLUGIN_VERSION must
// equal it.
export const FRO_BOT_PLUGIN_PACKAGE = '@fro.bot/opencode-plugin'
export const FRO_BOT_PLUGIN_ID = 'fro-bot.opencode-plugin'
export const FRO_BOT_PLUGIN_VERSION = '0.3.19'

// The variable a launcher (the Action, the workspace) uses to tell the plugin its host and whether tracing is on. The
// plugin duplicates the name (`TRACING_LAUNCHER_ENV`) and a test keeps them equal. `OPENCODE_`-prefixed so `filterAgentEnv`
// admits it, and not ending in a denied suffix. It carries no credential: host, on or off, a loopback relay address and run
// identity.
export const FRO_BOT_TRACING_LAUNCHER_ENV = 'OPENCODE_FROBOT_TRACING'

// Retry configuration lives in the Action layer's src/features/agent/retry-v2.ts,
// colocated with the retry logic that consumes the values.

// Cache key components
export const CACHE_PREFIX = 'opencode-storage' as const
// Must not start with CACHE_PREFIX, and CACHE_PREFIX must not start with it: each generation's restore-key
// prefixes then never match the other's entries. Distinct from TOOLS_CACHE_PREFIX ('opencode-tools-v2').
export const CACHE_V2_PREFIX = 'opencode-v2-storage' as const
export const DEFAULT_S3_PREFIX = 'fro-bot-state' as const
export const TOOLS_CACHE_PREFIX = 'opencode-tools-v2' as const

// Dedup execution defaults
export const DEFAULT_DEDUP_WINDOW_MS = 600_000 // 10 minutes
export const DEDUP_CACHE_PREFIX = 'fro-bot-dedup-v1' as const

// Storage version (increment on breaking changes)
export const STORAGE_VERSION = 1
