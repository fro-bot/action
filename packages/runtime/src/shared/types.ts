import type {Result} from '@bfra.me/es/result'

// Re-export Result type and helpers for convenience
export type {Err, Ok, Result} from '@bfra.me/es/result'
export {err, isErr, isOk, ok} from '@bfra.me/es/result'

// Agent identity for cache scoping
export type AgentIdentity = 'discord' | 'github'

// AWS credential identity for explicit S3 authentication
export interface AwsCredentials {
  readonly accessKeyId: string
  readonly secretAccessKey: string
  readonly sessionToken?: string
}

// Object store configuration (pure data shape; adapter lives in services/object-store/)
export interface ObjectStoreConfig {
  readonly enabled: boolean
  readonly bucket: string
  readonly region: string
  readonly prefix: string
  readonly endpoint?: string
  readonly expectedBucketOwner?: string
  readonly allowInsecureEndpoint?: boolean
  readonly sseEncryption?: 'aws:kms' | 'AES256'
  readonly sseKmsKeyId?: string
  readonly credentials?: AwsCredentials
}

// Cache restore result
export interface CacheResult {
  readonly hit: boolean
  readonly key: string | null
  readonly restoredPath: string | null
  readonly corrupted: boolean
  /** null on miss, 'cache' on Actions cache hit, 'storage' on S3 fallback hit */
  readonly source: 'cache' | 'storage' | null
  /**
   * What the object-store read found; absent when no object store was consulted. `failed` (a listing or main-database
   * download error) is not the same fact as `empty` (a confirmed listing with no main database): after `failed`, the
   * store may hold a newer session than whatever the Actions cache restored, so the run must not publish over it.
   */
  readonly objectStoreRead?: 'restored' | 'empty' | 'failed'
  /** The ETag of the main session database the object-store read restored; the save's upload is conditional on it. Only with `restored`. */
  readonly objectStoreEtag?: string | undefined
}

// Run context from GitHub Actions
export interface RunContext {
  readonly eventName: string
  readonly repo: string
  readonly ref: string
  readonly runId: number
  readonly actor: string
  readonly agentIdentity: AgentIdentity
}

// Author association for permission gating
export const ALLOWED_ASSOCIATIONS = ['OWNER', 'MEMBER', 'COLLABORATOR'] as const
export type AuthorAssociation = (typeof ALLOWED_ASSOCIATIONS)[number]

// Session pruning configuration
export interface PruningConfig {
  readonly maxSessions: number
  readonly maxAgeDays: number
}

// Model configuration for SDK execution (RFC-013)
export interface ModelConfig {
  readonly providerID: string
  readonly modelID: string
}

export type OutputMode = 'auto' | 'working-dir' | 'branch-pr'
export type ResolvedOutputMode = 'working-dir' | 'branch-pr'
export type OutputModeRequestState = 'omitted' | 'auto' | 'explicit'

export interface OutputModeMigrationState {
  readonly requested: OutputModeRequestState
  readonly resolved: ResolvedOutputMode | null
}

export type ResponseMode = 'github' | 'none'

/**
 * The raw event names an operator can opt into the model-held credential with the `credential-events` input. These are the
 * mention-driven events; `schedule` and `workflow_dispatch` always provision and are not listed. Exact names only: no
 * wildcards, no other event.
 */
export const CREDENTIAL_EVENTS = [
  'issue_comment',
  'issues',
  'pull_request_review_comment',
  'discussion_comment',
] as const

export type CredentialEvent = (typeof CREDENTIAL_EVENTS)[number]

/**
 * The parsed `expect-delivery` input: what a `model-gh` run owes GitHub. `off` is the default and changes nothing.
 * `comment` and `update` name an existing issue or PR by number; `infer` makes the agent list what it delivered.
 */
export type DeliveryExpectation =
  | {readonly kind: 'off'}
  | {readonly kind: 'comment'; readonly number: number}
  | {readonly kind: 'update'; readonly number: number}
  | {readonly kind: 'infer'}

/**
 * The parsed `trace-endpoint` and `trace-headers` inputs. Off covers an empty endpoint and every input the relay's own rules
 * refuse (the parser has already warned once). On carries the collector's traces URL and its credential headers, held for the
 * relay alone: the headers are masked secrets and are never logged.
 */
export type TracingInputs =
  | {readonly enabled: false}
  | {
      readonly enabled: true
      readonly url: string
      readonly headers: readonly {readonly name: string; readonly value: string}[]
    }

// Action inputs (parsed and validated) - per RFC-001, RFC-013
export interface ActionInputs {
  readonly githubToken: string
  readonly authJson: string
  /** Trusted same-repository PR head SHA captured before model execution; empty when unavailable. */
  readonly trustedHeadSha: string
  readonly prompt: string | null
  // Operator-only policy text for the root session's system prompt (the `system-prompt-append` input); null when unset.
  readonly systemPromptAppend: string | null
  readonly outputMode: OutputMode
  readonly sessionRetention: number
  readonly storeConfig: ObjectStoreConfig
  // RFC-013: SDK execution configuration
  readonly agent: string | null
  readonly model: ModelConfig | null
  readonly timeoutMs: number
  // OpenCode server bootstrap budget in ms, passed through to createOpencode's
  // `timeout` option. Distinct from timeoutMs (agent execution timeout) — this
  // governs server startup only. Default 5000 mirrors the SDK's own default.
  readonly serverBootstrapTimeoutMs: number
  // Setup consolidation: auto-setup inputs
  readonly opencodeVersion: string
  readonly skipCache: boolean
  readonly systematicVersion: string
  // OpenCode config to merge with baseline
  readonly opencodeConfig: string | null
  readonly systematicConfig: string | null
  // Dedup execution: skip if agent already ran for this entity recently (0 = disabled)
  readonly dedupWindow: number
  // Response mode: controls whether the agent posts GitHub comments/reviews (default: 'github')
  readonly responseMode: ResponseMode
  // Opt-in: raw event names, beyond `schedule` and `workflow_dispatch`, on which the model holds the GitHub credential (the
  // `credential-events` input). Empty by default, so the default behaviour is unchanged.
  readonly credentialEvents: readonly CredentialEvent[]
  // Opt-in delivery check for `model-gh` runs (the `expect-delivery` input). `off` unless the caller declared a deliverable.
  readonly expectDelivery: DeliveryExpectation
  // Label name that suppresses automatic PR-event reviews when present (case-insensitive at
  // comparison time). null = feature disabled (trimmed-empty input).
  readonly reviewSkipLabel: string | null
  // Additional relative path prefixes allowed for brokered pushes after protected-surface checks.
  readonly brokeredPushExtraPaths: readonly string[]
  // Opt-in: admit the repository's `.agents/skills` on trusted OpenCode V2 runs (the `repo-skills` input).
  readonly repoSkills: boolean
  // Opt-in: run the OpenCode V2 server and its tools as a separate local user (the `isolate-agent` input).
  readonly isolateAgent: boolean
  // The resolved `agent-state-home` input: an absolute directory inside the checkout that becomes the isolated agent's
  // `XDG_STATE_HOME`. Null when unset, and always null without `isolate-agent` (the input is ignored there).
  readonly agentStateHome: string | null
  // Opt-in tracing of the run (the `trace-endpoint` and `trace-headers` inputs). Off unless the operator set an endpoint.
  readonly tracing: TracingInputs
}

// Action outputs
export type ResponseDeliveryKind = 'none' | 'comment' | 'review'

export interface ActionOutputs {
  readonly sessionId: string | null
  readonly resolvedOutputMode: ResolvedOutputMode | null
  readonly outputModeMigration?: OutputModeMigrationState | null
  readonly brokeredPushAllowlist?: BrokeredPushAllowlist | null
  readonly deliveryKind: ResponseDeliveryKind
  readonly cacheStatus: 'corrupted' | 'hit' | 'miss'
  readonly duration: number
}

export interface BrokeredPushAllowlist {
  readonly defaultPaths: readonly string[]
  readonly rootFiles: readonly string[]
  readonly extraPrefixes: readonly string[]
}

// Token usage tracking (matches OpenCode SDK structure)
export interface TokenUsage {
  readonly input: number
  readonly output: number
  readonly reasoning: number
  readonly cache: {
    readonly read: number
    readonly write: number
  }
}

// Run summary for session writeback (RFC-004)
export interface RunSummary {
  readonly eventType: string
  readonly repo: string
  readonly ref: string
  readonly runId: number
  readonly cacheStatus: 'corrupted' | 'hit' | 'miss'
  readonly sessionIds: readonly string[]
  readonly logicalKey?: string
  readonly createdPRs: readonly string[]
  readonly createdCommits: readonly string[]
  readonly duration: number
  readonly tokenUsage: TokenUsage | null
}

// Validation result type aliases for common use cases
export type ValidationResult<T> = Result<T, Error>
export type ParseResult<T> = Result<T, Error>
