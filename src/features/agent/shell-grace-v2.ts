import type {ActionOpenCodeV2Client} from '@fro-bot/runtime'
import type {Logger} from '../../shared/logger.js'
import {toErrorMessage} from '../../shared/errors.js'

/**
 * The bound on a wait that only background shells hold. Its callers (the completion poll and the drain) say on each look
 * which shells those are; after `SHELL_GRACE_MS` of the same answer their jobs are cancelled. A cancel without `quiet`
 * sends the owning session a `cancelled` notice, which wakes it for one more turn.
 */
export const SHELL_GRACE_MS = 10 * 60_000
/** How long a cancelled shell's notice is waited for before the wait goes on without it. */
export const SHELL_CANCEL_NOTICE_MS = 30_000
const CANCEL_REQUEST_TIMEOUT_MS = 5_000

export interface ShellGraceTimings {
  readonly graceMs?: number
  readonly noticeMs?: number
}

export type ShellGraceV2 = ReturnType<typeof createShellGraceV2>

export function createShellGraceV2(
  options: ShellGraceTimings & {
    readonly client: Pick<ActionOpenCodeV2Client, 'cancelJob'>
    readonly logger: Logger
  },
) {
  const {client, logger, graceMs = SHELL_GRACE_MS, noticeMs = SHELL_CANCEL_NOTICE_MS} = options
  const cancelledAt = new Map<string, number>()
  let since: number | null = null
  let seenRevision: number | undefined

  const cancel = async (shellId: string, signal: AbortSignal): Promise<void> => {
    try {
      const result = await client.cancelJob({
        jobId: shellId,
        signal: AbortSignal.any([signal, AbortSignal.timeout(CANCEL_REQUEST_TIMEOUT_MS)]),
      })
      if (!result.success) logger.warning('Background shell cancel failed', {shellId, error: result.error.kind})
    } catch (error) {
      logger.warning('Background shell cancel failed', {shellId, error: toErrorMessage(error)})
    }
  }

  const isNoticeOverdue = (shellId: string): boolean => {
    const at = cancelledAt.get(shellId)
    return at !== undefined && Date.now() - at >= noticeMs
  }

  return {
    /** The shell was cancelled and its notice is still awaited: reconciliation must not settle its entry. */
    isAwaitingNotice: (shellId: string): boolean => cancelledAt.has(shellId) && !isNoticeOverdue(shellId),
    /** The shell was cancelled and the wait for its notice has run out. */
    isNoticeOverdue,
    /**
     * One look. `shellIds` are the shells that are all there is to wait for, or `null` when anything else is. The clock
     * restarts on `null` and when `revision` differs from the last look. Never rejects.
     */
    look: async (shellIds: readonly string[] | null, signal: AbortSignal, revision?: number): Promise<void> => {
      if (shellIds === null || revision !== seenRevision) since = null
      seenRevision = revision
      if (shellIds === null) return
      const pending = shellIds.filter(shellId => !cancelledAt.has(shellId))
      if (pending.length === 0) return
      since ??= Date.now()
      const elapsedMs = Date.now() - since
      if (elapsedMs < graceMs) return
      since = null
      // Marked before the request: the notice, or a reconcile pass, can arrive before the response does.
      for (const shellId of pending) cancelledAt.set(shellId, Date.now())
      logger.warning('Cancelling background shells that are all the run is waiting for', {shellIds: pending, elapsedMs})
      await Promise.all(pending.map(async shellId => cancel(shellId, signal)))
    },
  }
}
