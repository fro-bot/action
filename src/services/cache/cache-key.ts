import type {AgentIdentity} from '../../shared/types.js'
import {CACHE_V2_PREFIX} from '../../shared/constants.js'
import {getGitHubRefName, getGitHubRepository, getRunnerOS} from '../../shared/env.js'

export interface CacheKeyComponents {
  readonly agentIdentity: AgentIdentity
  readonly repo: string
  readonly ref: string
  readonly os: string
}

/**
 * Sanitize repository name for use in cache keys.
 * Replaces forward slashes with dashes to create valid cache key segments.
 */
function sanitizeRepoName(repo: string): string {
  return repo.replaceAll('/', '-')
}

/**
 * Generate primary cache key with full specificity.
 * Pattern: {prefix}-{agent}-{sanitizedRepo}-{ref}-{os}, where the prefix is `opencode-v2-storage`.
 */
export function buildPrimaryCacheKey(components: CacheKeyComponents): string {
  const {agentIdentity, repo, ref, os} = components
  const sanitizedRepo = sanitizeRepoName(repo)
  return `${CACHE_V2_PREFIX}-${agentIdentity}-${sanitizedRepo}-${ref}-${os}`
}

/**
 * Generate restore keys for fallback matching.
 * Ordered from most to least specific:
 * 1. Same branch, any run (branch-scoped)
 * 2. Same repo, any branch (repo-scoped)
 */
export function buildRestoreKeys(components: CacheKeyComponents): readonly string[] {
  const {branch, repo} = buildScopedRestoreKeys(components)
  return [branch, repo] as const
}

function buildScopedRestoreKeys(components: CacheKeyComponents): {readonly branch: string; readonly repo: string} {
  const {agentIdentity, repo, ref} = components
  const prefix = `${CACHE_V2_PREFIX}-${agentIdentity}-${sanitizeRepoName(repo)}-`
  return {branch: `${prefix}${ref}-`, repo: prefix}
}

export type RestoreScope = 'branch' | 'repo'

export interface RestoreTier {
  readonly scope: RestoreScope
  readonly key: string
}

/**
 * The Actions-cache restore tiers, in the order they are tried: V2 branch, then V2 repo. Entries an older V1 run
 * saved are never asked for.
 */
export function buildRestoreTiers(components: CacheKeyComponents): readonly RestoreTier[] {
  const {branch, repo} = buildScopedRestoreKeys(components)
  return [
    {scope: 'branch', key: branch},
    {scope: 'repo', key: repo},
  ]
}

export type RestoreHit = {readonly store: 'object-store'} | {readonly store: 'cache'; readonly key: string}

export type RestoreSource =
  | {readonly store: 'object-store'; readonly scope: 'repo'}
  | {readonly store: 'cache'; readonly scope: 'exact' | RestoreScope}

/**
 * Maps whichever entry a restore hit to the store it came from and its scope. An object-store hit is always
 * repo-scoped (one object per repo). A cache key is classified by the prefix that matches it, branch before repo
 * since the branch prefix is the narrower of the two. Returns null for a key no prefix matches.
 */
export function classifyRestoreHit(components: CacheKeyComponents, hit: RestoreHit): RestoreSource | null {
  if (hit.store === 'object-store') {
    return {store: 'object-store', scope: 'repo'}
  }

  if (hit.key === buildPrimaryCacheKey(components)) {
    return {store: 'cache', scope: 'exact'}
  }
  const {branch, repo} = buildScopedRestoreKeys(components)
  if (hit.key.startsWith(branch)) {
    return {store: 'cache', scope: 'branch'}
  }
  if (hit.key.startsWith(repo)) {
    return {store: 'cache', scope: 'repo'}
  }

  return null
}

/**
 * Generate the unique save key: `{primary}-{runId}-{runAttempt}[-{invocationIdentity}]`.
 *
 * - `runId` + `runAttempt` keep a re-run attempt (same GITHUB_RUN_ID, incremented
 *   GITHUB_RUN_ATTEMPT) on its own distinct cache entry instead of colliding with the first
 *   attempt's -- a re-run's save must stay possible.
 * - `invocationIdentity` (`getInvocationIdentity`: the sanitized `GITHUB_JOB`, plus a short matrix
 *   hash for a matrix leg) keeps two jobs of the *same* run and attempt apart. Without it a
 *   `needs:`-chained second job restores the first job's just-saved entry, then fails to save
 *   ("Unable to reserve cache ... another job may be creating this cache") and loses its own
 *   session state. It is a pure suffix, so it is deterministic per job and identical across
 *   the main step and the post-action retry. `null` (outside a runner) omits the segment.
 *
 * The identity goes AFTER the attempt so buildRestoreKeys' prefixes (ref-scoped and repo-scoped,
 * both stop before any run ID) match every save key -- new-format, and old-format entries that
 * carry no identity suffix. Each job/attempt creates its own entry against the repo's cache
 * budget; LRU eviction handles the growth, an accepted cost against losing a job's session state.
 */
export function buildSaveCacheKey(
  components: CacheKeyComponents,
  runId: number,
  runAttempt: number,
  invocationIdentity: string | null,
): string {
  const base = `${buildPrimaryCacheKey(components)}-${runId}-${runAttempt}`
  return invocationIdentity == null ? base : `${base}-${invocationIdentity}`
}

export function buildCacheKeyComponents(): CacheKeyComponents {
  return {
    agentIdentity: 'github',
    repo: getGitHubRepository(),
    ref: getGitHubRefName(),
    os: getRunnerOS(),
  }
}
