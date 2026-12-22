import type {ActionOpenCodeV2Client} from '@fro-bot/runtime'
import type {Logger} from '../../shared/logger.js'
import {toErrorMessage} from '../../shared/errors.js'

/** How long a wait that only background shells hold may last, in the completion poll and in the drain. */
export const SHELL_GRACE_MS = 10 * 60_000
export const SHELL_CANCEL_NOTICE_MS = 30_000
const SHELL_REQUEST_TIMEOUT_MS = 5_000

export type ShellGraceV2 = ReturnType<typeof createShellGraceV2>

/**
 * The poll's side of that wait. It cancels the shells' jobs: without `quiet`, the owning session gets a `cancelled`
 * notice that wakes it for one more turn. A shell whose notice never comes is deleted.
 */
export function createShellGraceV2(options: {
  readonly client: Pick<ActionOpenCodeV2Client, 'cancelJob' | 'deleteShell'>
  readonly directory: string | undefined
  readonly logger: Logger
  readonly graceMs?: number
}) {
  const {client, directory, logger, graceMs = SHELL_GRACE_MS} = options
  const cancelledAt = new Map<string, number>()
  const seen = new Set<string>()
  let since: number | null = null
  let seenRevision: number | undefined

  /** One request per shell, each under its own timeout. A failure is logged and changes nothing else. */
  const requestAll = async (what: 'cancel' | 'delete', shellIds: readonly string[], signal: AbortSignal) => {
    await Promise.all(
      shellIds.map(async shellId => {
        const bounded = AbortSignal.any([signal, AbortSignal.timeout(SHELL_REQUEST_TIMEOUT_MS)])
        try {
          let result: Awaited<ReturnType<typeof client.cancelJob>> | undefined
          if (what === 'cancel') result = await client.cancelJob({jobId: shellId, signal: bounded})
          else if (directory !== undefined) result = await client.deleteShell({directory, shellId, signal: bounded})
          if (result?.success === false)
            logger.warning(`Background shell ${what} failed`, {shellId, error: result.error.kind})
        } catch (error) {
          logger.warning(`Background shell ${what} failed`, {shellId, error: toErrorMessage(error)})
        }
      }),
    )
  }

  const isNoticeOverdue = (shellId: string): boolean => {
    const at = cancelledAt.get(shellId)
    return at !== undefined && Date.now() - at >= SHELL_CANCEL_NOTICE_MS
  }

  return {
    /** Cancelled, and its notice is still awaited: reconciliation must not settle its entry. */
    isAwaitingNotice: (shellId: string): boolean => cancelledAt.has(shellId) && !isNoticeOverdue(shellId),
    /**
     * One look. `shellIds` are the shells that are all there is to wait for, or `null` when anything else is. A new
     * `revision` restarts the clock and forgets earlier cancels, as do `null` and an unseen shell for the clock.
     * Shells whose cancel brought no notice are deleted and returned, for the caller to settle. Never rejects.
     */
    look: async (shellIds: readonly string[] | null, signal: AbortSignal, revision?: number) => {
      if (revision !== seenRevision) {
        cancelledAt.clear()
        since = null
      }
      seenRevision = revision
      const overdue = shellIds?.filter(isNoticeOverdue) ?? []
      if (overdue.length > 0) {
        logger.warning('No notice for a cancelled background shell; deleting it', {shellIds: overdue})
        await requestAll('delete', overdue, signal)
        return overdue
      }
      const pending = shellIds?.filter(shellId => !cancelledAt.has(shellId)) ?? []
      if (pending.length === 0 || pending.some(shellId => !seen.has(shellId))) since = null
      if (pending.length === 0) return overdue
      for (const shellId of pending) seen.add(shellId)
      since ??= Date.now()
      const elapsedMs = Date.now() - since
      if (elapsedMs < graceMs) return overdue
      // Marked before the request: the notice, or a reconcile pass, can arrive before the response does.
      for (const shellId of pending) cancelledAt.set(shellId, Date.now())
      logger.warning('Cancelling background shells that are all the run is waiting for', {shellIds: pending, elapsedMs})
      await requestAll('cancel', pending, signal)
      return overdue
    },
  }
}
