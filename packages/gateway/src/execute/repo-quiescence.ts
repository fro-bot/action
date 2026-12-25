/**
 * Repo workspace quiescence, used to corroborate an expired coordination lease before it is replaced or deleted, and
 * before recovery writes a dead run's record: only `clear` permits it; `busy` and `unknown` both block.
 *
 * No server exists between runs, so the check stops the server of the run the record names. A confirmed stop means
 * nothing of that run is left. A run this process still owns is never stopped: it is `busy`. Not fencing — it proves
 * nothing about later activity.
 */

import type {LockRecord} from '@fro-bot/runtime'
import type {GatewayLogger} from '../discord/client.js'
import type {RepoQuiescence} from '../runtime-effect.js'
import type {WorkspaceClient} from '../workspace-api/client.js'

import {isValidGitHubOwner, isValidGitHubRepoName, parseRepoSlug} from '@fro-bot/runtime'
import {canonicalWorkspaceDirectory} from '../workspace-api/client.js'

export interface RepoQuiescenceContext {
  readonly repo: string
  /** The record's run: its server is the one to stop. */
  readonly holder: Pick<LockRecord, 'run_id'>
  readonly signal: AbortSignal
}

/** Structurally compatible with the lock layer's `ConfirmExpiredHolder`, whose holder is the whole lock record. */
export type RepoQuiescenceChecker = (context: RepoQuiescenceContext) => Promise<RepoQuiescence>

export interface RepoQuiescenceCheckerOptions {
  readonly stopServer: WorkspaceClient['stopOpencode']
  readonly isRunOwned: (runId: string) => boolean
  readonly logger: GatewayLogger
  readonly now?: () => Date
}

const SOURCE = 'workspace-server-stop'

/**
 * Resolves `owner/repo` to the canonical workspace directory (shared with the run's session directory), or
 * `null` for anything that is not a valid slug (`parseRepoSlug`) or not a canonical workspace name.
 */
export function resolveRepoDirectory(repo: string): string | null {
  const parsed = parseRepoSlug(repo)
  if (parsed.success === false) return null
  // Validate the RAW names before the workspace helper lowercases them: Unicode case folding maps some non-ASCII
  // characters onto ASCII ones (the Kelvin sign U+212A lowercases to `k`), which would turn a name that is not a
  // GitHub name into a valid-looking directory.
  if (isValidGitHubOwner(parsed.data.owner) === false || isValidGitHubRepoName(parsed.data.repo) === false) return null
  return canonicalWorkspaceDirectory(parsed.data.owner, parsed.data.repo)
}

export function createRepoQuiescenceChecker(options: RepoQuiescenceCheckerOptions): RepoQuiescenceChecker {
  const {stopServer, isRunOwned, logger, now = () => new Date()} = options

  return async ({repo, holder, signal}) => {
    const directory = resolveRepoDirectory(repo)
    if (directory === null) {
      logger.warn({repo}, 'repo-quiescence: invalid repo; treating as unknown')
      return {kind: 'unknown', source: 'unavailable', directory: null, reason: 'invalid-repo'}
    }

    const runId = holder.run_id
    if (isRunOwned(runId)) {
      logger.info({repo, runId}, 'repo-quiescence: the run is still live in this process — not stopping its server')
      return {kind: 'busy', source: SOURCE, directory, checkedAt: now().toISOString(), sessionIds: []}
    }

    const unknown = (reason: string, detail: Record<string, unknown> = {}): RepoQuiescence => {
      logger.warn({repo, runId, reason, ...detail}, 'repo-quiescence: the run’s server is not confirmed stopped')
      return {kind: 'unknown', source: SOURCE, directory, reason}
    }

    // Raced against the abort so the caller is never stalled; the workspace finishes the stop either way.
    const aborted = new Promise<'aborted'>(resolve => {
      if (signal.aborted) resolve('aborted')
      else signal.addEventListener('abort', () => resolve('aborted'), {once: true})
    })
    const outcome = await Promise.race([stopServer(runId), aborted])
    if (outcome === 'aborted') return unknown('stop-request-aborted')
    if (outcome.success === false) {
      return unknown(outcome.error.kind === 'exit-unconfirmed' ? 'exit-unconfirmed' : 'stop-request-failed', {
        err: outcome.error.kind,
      })
    }
    return {kind: 'clear', source: SOURCE, directory, checkedAt: now().toISOString()}
  }
}
