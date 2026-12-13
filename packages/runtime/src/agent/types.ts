import type {LogicalSessionKey, SessionSearchResult, SessionSummary} from '../session/index.js'
import type {DeliveryExpectation, ModelConfig, ResolvedOutputMode, ResponseMode, TokenUsage} from '../shared/types.js'
import type {ErrorInfo} from './error-format/types.js'
import type {ResponseDelivery} from './response-delivery.js'
import type {ResponseSurface} from './response-file.js'

export type {LogicalSessionKey, SessionSearchResult, SessionSummary} from '../session/index.js'
export type {OutputMode, ResolvedOutputMode, ResponseMode} from '../shared/types.js'

/**
 * A file attached to a prompt, as `{type, mime, url, filename}`. The V2 prompt takes `{uri, name}`, and the Action maps
 * this shape onto it (`execution-v2.ts`).
 */
export interface FilePartInput {
  readonly type: 'file'
  readonly mime: string
  readonly url: string
  readonly filename?: string
}

/** A text part of a prompt, alongside {@link FilePartInput}. */
export interface TextPartInput {
  readonly type: 'text'
  readonly text: string
}

// Canonically owned by `./error-format/types.js`; re-exported for `./types.js` callers.
export type {ErrorInfo, ErrorType} from './error-format/types.js'
export {ERROR_TYPES} from './error-format/types.js'

export const EVENT_TYPES = [
  'discussion_comment',
  'issue_comment',
  'issues',
  'pull_request',
  'pull_request_review_comment',
  'schedule',
  'unsupported',
  'workflow_dispatch',
] as const

export type EventType = (typeof EVENT_TYPES)[number]

export interface ContextBudget {
  readonly maxComments: number
  readonly maxCommits: number
  readonly maxFiles: number
  readonly maxReviews: number
  readonly maxBodyBytes: number
  readonly maxTotalBytes: number
}

export const DEFAULT_CONTEXT_BUDGET: ContextBudget = {
  maxComments: 50,
  maxCommits: 100,
  maxFiles: 100,
  maxReviews: 100,
  maxBodyBytes: 10 * 1024,
  maxTotalBytes: 100 * 1024,
} as const

export interface ContextComment {
  readonly id: string
  readonly author: string | null
  readonly body: string
  readonly createdAt: string
  readonly authorAssociation: string
  readonly isMinimized: boolean
}

export interface ContextLabel {
  readonly name: string
  readonly color?: string
}

export interface ContextAssignee {
  readonly login: string
}

export interface ContextCommit {
  readonly oid: string
  readonly message: string
  readonly author: string | null
}

export interface ContextFile {
  readonly path: string
  readonly additions: number
  readonly deletions: number
  readonly status?: string
}

export interface ContextReviewComment {
  readonly id: string
  readonly author: string | null
  readonly body: string
  readonly path: string
  readonly line: number | null
  readonly createdAt: string
}

export interface ContextReview {
  readonly author: string | null
  readonly state: string
  readonly body: string
  readonly createdAt: string
  /** SHA of the commit the review was submitted against; null when GitHub reports none. */
  readonly commitId: string | null
  readonly comments: readonly ContextReviewComment[]
}

export interface IssueContext {
  readonly type: 'issue'
  readonly number: number
  readonly title: string
  readonly body: string
  readonly bodyTruncated: boolean
  readonly state: string
  readonly author: string | null
  readonly createdAt: string
  readonly labels: readonly ContextLabel[]
  readonly assignees: readonly ContextAssignee[]
  readonly comments: readonly ContextComment[]
  readonly commentsTruncated: boolean
  readonly totalComments: number
}

export interface DiscussionContext {
  readonly type: 'discussion'
  readonly number: number
  readonly title: string
  readonly body: string
  readonly bodyTruncated: boolean
  readonly author: string | null
  readonly comments: readonly Pick<ContextComment, 'id' | 'author' | 'body' | 'createdAt'>[]
  readonly commentsTruncated: boolean
  readonly totalComments: number
}

export interface PullRequestContext {
  readonly type: 'pull_request'
  readonly number: number
  readonly title: string
  readonly body: string
  readonly bodyTruncated: boolean
  readonly state: string
  readonly author: string | null
  readonly createdAt: string
  readonly baseBranch: string
  readonly headBranch: string
  /** Head commit SHA of the PR at hydration time -- the revision this run was handed. */
  readonly headSha: string
  readonly isFork: boolean
  readonly labels: readonly ContextLabel[]
  readonly assignees: readonly ContextAssignee[]
  readonly comments: readonly ContextComment[]
  readonly commentsTruncated: boolean
  readonly totalComments: number
  readonly commits: readonly ContextCommit[]
  readonly commitsTruncated: boolean
  readonly totalCommits: number
  readonly files: readonly ContextFile[]
  readonly filesTruncated: boolean
  readonly totalFiles: number
  readonly reviews: readonly ContextReview[]
  readonly reviewsTruncated: boolean
  readonly totalReviews: number
  readonly authorAssociation: string
  readonly requestedReviewers: readonly string[]
  readonly requestedReviewerTeams: readonly string[]
}

export type HydratedContext = DiscussionContext | IssueContext | PullRequestContext

export interface TriggerTarget {
  readonly kind: 'discussion' | 'issue' | 'manual' | 'pr'
  readonly number: number
  readonly title: string
  readonly body: string | null
  readonly locked: boolean
  readonly isDraft?: boolean
  /** Login of the PR author, distinct from the event sender (pull_request only). */
  readonly authorLogin?: string
  readonly requestedReviewerLogin?: string
  readonly requestedTeamSlug?: string
  readonly requestedReviewerLogins?: readonly string[]
  /** PR label names (pull_request only) */
  readonly labels?: readonly string[]
  readonly path?: string
  readonly line?: number
  readonly diffHunk?: string
  readonly commitId?: string
  /** Head commit SHA from the `pull_request` event payload (pull_request only). */
  readonly headSha?: string
  /** `before` SHA from a `pull_request.synchronize` payload (synchronize only). */
  readonly beforeSha?: string
}

export interface ParsedCommand {
  readonly raw: string
  readonly action: string | null
  readonly args: string
}

export interface TriggerContext {
  readonly eventType: EventType
  readonly eventName: string
  readonly repo: {readonly owner: string; readonly repo: string}
  readonly ref: string
  readonly sha: string
  readonly runId: number
  readonly actor: string
  readonly action: string | null
  readonly author: {
    readonly login: string
    readonly association: string
    readonly isBot: boolean
  } | null
  readonly target: TriggerTarget | null
  readonly commentBody: string | null
  readonly commentId: number | null
  readonly hasMention: boolean
  readonly command: ParsedCommand | null
  readonly isBotReviewRequested: boolean
  readonly raw: unknown
}

export interface AgentContext {
  readonly eventName: string
  readonly repo: string
  readonly ref: string
  readonly actor: string
  readonly runId: string
  readonly issueNumber: number | null
  readonly issueTitle: string | null
  readonly issueType: 'issue' | 'pr' | null
  readonly commentBody: string | null
  readonly commentAuthor: string | null
  readonly commentId: number | null
  readonly defaultBranch: string
  readonly diffContext: DiffContext | null
  readonly hydratedContext: HydratedContext | null
  readonly authorAssociation: string | null
  readonly isRequestedReviewer: boolean
}

export interface AgentResult {
  readonly success: boolean
  readonly exitCode: number
  readonly duration: number
  readonly sessionId: string | null
  readonly error: string | null
  readonly tokenUsage: TokenUsage | null
  readonly model: string | null
  readonly cost: number | null
  readonly prsCreated: readonly string[]
  readonly commitsCreated: readonly string[]
  readonly commentsPosted: number
  readonly llmError: ErrorInfo | null
  readonly classificationPath?: ClassificationPath
  /**
   * `true` when any event stream observing this execution recorded an unexpected
   * discontinuity (`EventStreamResult.discontinuity`) -- the observation channel closed
   * without an intentional local shutdown and without a terminal signal. Sticky across LLM
   * retry attempts within a single `executeOpenCode` call: once an attempt records a gap, a
   * later attempt completing cleanly does not clear it -- selecting a clean result never
   * proves the earlier gap didn't happen. Feeds `InvocationVerificationFacts.observationGap`
   * in the harness's invocation-outcome assessment (`src/harness/outcome.ts`); this field
   * itself carries no other behavior.
   */
  readonly observationGap: boolean
}

export type ClassificationPath = 'structured' | 'name' | 'fallback' | 'unclassified'

export interface ReactionContext {
  readonly repo: string
  /** Selects the reaction/label endpoints; each event type's comment and thread ids belong to a different resource. */
  readonly eventType: EventType
  readonly commentId: number | null
  readonly issueNumber: number | null
  readonly issueType: 'issue' | 'pr' | null
  readonly botLogin: string | null
}

export interface SessionContext {
  readonly recentSessions: readonly SessionSummary[]
  readonly priorWorkContext: readonly SessionSearchResult[]
}

export interface PromptOptions {
  readonly context: AgentContext
  readonly customPrompt: string | null
  /** Operator-only `system-prompt-append` text; goes into a session instruction entry, never into the user turn. */
  readonly systemPromptAppend?: string | null
  readonly cacheStatus: 'corrupted' | 'hit' | 'miss'
  readonly sessionContext?: SessionContext
  readonly logicalKey?: LogicalSessionKey | null
  readonly isContinuation?: boolean
  readonly currentThreadSessionId?: string | null
  readonly sessionId?: string
  readonly triggerContext?: TriggerContext
  /** Login this run's review is submitted as; `verified` is false when it is the lookup-failure fallback. */
  readonly botLogin?: {readonly login: string; readonly verified: boolean} | null
  readonly resolvedOutputMode?: ResolvedOutputMode | null
  readonly fileParts?: readonly FilePartInput[]
  readonly responseMode?: ResponseMode
  /**
   * The response-delivery mechanism for this run, resolved once at bootstrap
   * (see `resolveResponseDelivery`) and threaded through unchanged. Gates
   * which posting instructions the prompt renders: `file-convention` tells
   * the model to write `responseFilePath` synchronously instead of calling
   * `gh`; `model-gh` keeps the current `gh` posting instructions unchanged;
   * `none` renders neither. Defaults to `model-gh` when omitted so existing
   * callers that don't thread this field keep today's behavior.
   */
  readonly responseDelivery?: ResponseDelivery
  /**
   * The trusted response surface for this run. Action execution always
   * supplies this value. Prompt construction consumes it without deriving or
   * changing the delivery authority selected by the Action layer.
   */
  readonly responseSurface: ResponseSurface
  /**
   * The exact run-scoped path (outside the checkout) the model must write
   * its response to. Required and non-null whenever
   * `responseDelivery === 'file-convention'`; ignored otherwise.
   */
  readonly responseFilePath?: string | null
  /**
   * The `expect-delivery` declaration in force for this run (always `off` unless the run is `model-gh`). Anything but
   * `off` adds the `expected_delivery` selector field. Omitted means `off`.
   */
  readonly expectDelivery?: DeliveryExpectation
  /** The absolute, run-scoped path the agent writes its delivery receipt to. Rendered only under `infer`. */
  readonly deliveryReceiptPath?: string | null
  /**
   * `true` only when the Action will attempt a brokered push of this run's changes to the PR branch
   * (credentials are withheld from the agent, so it cannot push itself). Resolved once per invocation by
   * the harness from the same decision finalize uses to run the broker, so the prompt and the broker
   * cannot disagree. Gates the Response Protocol bullet telling the agent to commit and not push; only
   * rendered under `file-convention` delivery. Defaults to `false`.
   */
  readonly brokeredPushActive?: boolean
  /**
   * `true` when the run holds the GitHub credential although its reply is delivered through the response file (a mention
   * event the operator listed in `credential-events`). Adds the `credential: provisioned` selector line, which tells the
   * model `gh` and `git` work for the requested changes but never for posting its reply. Only rendered under
   * `file-convention` delivery: a `model-gh` run always holds the credential. Defaults to `false`, which leaves the
   * selector exactly as it was.
   */
  readonly credentialProvisioned?: boolean
}

export interface ReferenceFile {
  readonly filename: string
  readonly content: string
}

export interface PromptResult {
  /** The per-run user turn: the delivery selector, GitHub context and task. It holds no policy text. */
  readonly text: string
  /** The invariant system policy. The caller writes it to the session as an instruction entry; it is never sent as user text. */
  readonly policy: string
  readonly referenceFiles: readonly ReferenceFile[]
}

export interface DiffContext {
  readonly changedFiles: number
  readonly additions: number
  readonly deletions: number
  readonly truncated: boolean
  readonly files: readonly DiffFileSummary[]
}

export interface DiffFileSummary {
  readonly filename: string
  readonly status: string
  readonly additions: number
  readonly deletions: number
}

export type AcknowledgmentState = 'acknowledged' | 'completed' | 'failed' | 'pending'

export const WORKING_LABEL = 'agent: working' as const
export const WORKING_LABEL_COLOR = 'fcf2e1' as const
export const WORKING_LABEL_DESCRIPTION = 'Agent is currently working on this' as const

export interface ExecutionConfig {
  readonly agent: string | null
  readonly model: ModelConfig | null
  readonly timeoutMs: number
  readonly continueSessionId?: string
  readonly sessionTitle?: string
  /** Whether the agent can directly affect external GitHub state during execution. */
  readonly credentialProvisioned?: boolean
}

export interface EnsureOpenCodeResult {
  /** Executable path, never the install directory — callers may spawn it. */
  readonly path: string
  readonly version: string
}
