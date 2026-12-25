/**
 * The OpenCode server of one run, seen from the gateway: started after the repo lock is held and the checkout is
 * ready, and confirmed stopped before the lock is released. The lock holder is the only one that starts a server for
 * the repo, so holding it means no other server runs there.
 */

import type {Result} from '@fro-bot/runtime'
import type {GatewayLogger} from '../discord/client.js'
import type {WorkspaceClient} from '../workspace-api/client.js'
import type {StartOpencodeError, StopOpencodeError} from '../workspace-api/types.js'

import {err} from '@fro-bot/runtime'

export interface RunServerCalls {
  readonly start: WorkspaceClient['startOpencode']
  readonly stop: WorkspaceClient['stopOpencode']
}

/** `cancelled`: the run's signal aborted (operator cancel or deadline) before the server was ready. */
export type RunServerStartFailure = StartOpencodeError | {readonly kind: 'cancelled'}

export interface RunServerStop {
  /** No server of this run, and no leftover one it met, can still be running. */
  readonly confirmed: boolean
  /** This run's server had died on its own. */
  readonly exited: boolean
  /** The workspace said it is shutting down: the service is restarting. */
  readonly restarting: boolean
}

export interface RunServer {
  readonly start: (signal: AbortSignal) => Promise<Result<void, RunServerStartFailure>>
  /** Stop whatever may still run. Safe to repeat; needs no call when nothing was started. */
  readonly stop: () => Promise<RunServerStop>
}

export interface RunServerOptions {
  readonly calls: RunServerCalls
  readonly owner: string
  readonly repo: string
  readonly runId: string
  /** Whether this process is still running that run. Such a run's server is never stopped here. */
  readonly isRunOwned: (runId: string) => boolean
  readonly logger: GatewayLogger
}

const NOT_PROCESSED: ReadonlySet<number> = new Set([400, 401, 413])

export function createRunServer(options: RunServerOptions): RunServer {
  const {calls, owner, repo, runId, isRunOwned, logger} = options
  // Run ids whose server may exist: this run once a start is sent, and a leftover one a start reported.
  const unconfirmed = new Set<string>()
  let exited = false
  let restarting = false

  /** `undefined` when the stop is confirmed. */
  async function stopServer(id: string): Promise<StopOpencodeError['kind'] | 'threw' | undefined> {
    const result = await calls.stop(id).catch(() => undefined)
    if (result?.success === true && result.data === 'shutting-down') restarting = true
    if (result?.success === false && result.error.kind === 'exit-unconfirmed' && result.error.shuttingDown === true) {
      restarting = true
    }
    if (result === undefined || result.success === false) {
      const failure = result === undefined ? 'threw' : result.error.kind
      logger.warn({runId, stoppedRunId: id, err: failure}, 'run-server: stop not confirmed')
      return failure
    }
    unconfirmed.delete(id)
    if (id === runId && result.data === 'exited') exited = true
    logger.info({runId, stoppedRunId: id, server: result.data}, 'run-server: server stopped')
    return undefined
  }

  async function sendStart(signal: AbortSignal): Promise<Result<void, RunServerStartFailure>> {
    // A function, not a property read: narrowing would hide an abort during the await.
    const cancelled = (): boolean => signal.aborted
    if (cancelled()) return err({kind: 'cancelled'})
    unconfirmed.add(runId)
    // A disconnect does not cancel a start: a stop does. The workspace refuses a start for a run it was told to stop,
    // so once that stop has answered the start's own answer, minutes away at worst, is not waited for.
    let cancel = (): void => undefined
    const stoppedByAbort = new Promise<Result<void, RunServerStartFailure>>(resolve => {
      cancel = () => {
        // eslint-disable-next-line no-void
        void stopServer(runId).then(() => resolve(err({kind: 'cancelled'})))
      }
    })
    signal.addEventListener('abort', cancel, {once: true})
    // The race also handles a rejection of the start it leaves behind.
    const result = await Promise.race([calls.start({owner, repo, runId}), stoppedByAbort])
    signal.removeEventListener('abort', cancel)
    // The workspace is ending every process in its container: there is no server to stop, and no one to ask.
    if (result.success === false && result.error.kind === 'start-refused' && result.error.code === 'shutting-down') {
      restarting = true
      unconfirmed.delete(runId)
    }
    if (cancelled()) return err({kind: 'cancelled'})
    // Refused before the request was read (bad request, bad bearer, body too large): no server was asked for.
    if (result.success === false && result.error.kind === 'http-error' && NOT_PROCESSED.has(result.error.status)) {
      unconfirmed.delete(runId)
    }
    return result
  }

  return {
    start: async signal => {
      const first = await sendStart(signal)
      if (first.success || first.error.kind !== 'repository-busy') return first
      // This run holds the repo lock, so another run's server here is a leftover.
      const holder = first.error.runId
      logger.warn({runId, holderRunId: holder}, 'run-server: the repository still has another run’s server')
      let stopFailure: Awaited<ReturnType<typeof stopServer>>
      if (!isRunOwned(holder)) {
        unconfirmed.add(holder)
        stopFailure = await stopServer(holder)
      }
      const second = await sendStart(signal)
      if (second.success || second.error.kind !== 'repository-busy') return second
      if (!isRunOwned(second.error.runId)) unconfirmed.add(second.error.runId)
      // The workspace answers busy for a server whose exit it cannot confirm: only a container restart clears that.
      return stopFailure === 'exit-unconfirmed' ? err({kind: 'start-refused', code: 'exit-unconfirmed'}) : second
    },

    stop: async () => {
      await Promise.all([...unconfirmed].map(stopServer))
      return {confirmed: unconfirmed.size === 0, exited, restarting}
    },
  }
}

/** A start failure only the operator can fix. */
export function needsOperator(failure: StartOpencodeError): boolean {
  if (failure.kind === 'http-error') return failure.status === 401
  return (
    failure.kind === 'start-refused' &&
    (failure.code === 'credential-missing' ||
      failure.code === 'model-config-invalid' ||
      failure.code === 'exit-unconfirmed')
  )
}

const NOT_REACHABLE = 'The workspace is not reachable right now. Please try again later.'
const COULD_NOT_START = 'The workspace could not start OpenCode for this task. Please try again.'
const NOT_READY = 'The workspace is not ready to start tasks right now. Please try again later.'

/** The thread's reply for a server that did not start. No ids, paths or internal reasons. */
export function formatStartFailureReply(failure: StartOpencodeError): string {
  switch (failure.kind) {
    case 'repository-busy':
      return 'Another task is still using this repository in the workspace. Please try again in a few minutes.'
    case 'timeout':
      return 'OpenCode did not start in time. Please try again.'
    case 'network-error':
    case 'parse-error':
      return NOT_REACHABLE
    case 'http-error':
      return failure.status === 401
        ? 'The workspace refused the gateway’s request. The operator needs to check the workspace configuration.'
        : NOT_REACHABLE
    case 'start-refused':
      break
  }
  switch (failure.code) {
    case 'credential-missing':
      return 'OpenCode has no credentials for its model. The operator needs to fix the workspace configuration.'
    case 'model-config-invalid':
      return 'The workspace’s model configuration is invalid. The operator needs to fix it.'
    case 'exit-unconfirmed':
      return 'The workspace could not confirm that an earlier OpenCode server stopped. The operator needs to restart the workspace container.'
    case 'server-start-failed':
      return 'OpenCode did not start. Please try again.'
    case 'server-exited':
      return 'OpenCode stopped while it was starting. Please try again.'
    case 'not-ready':
    case 'shutting-down':
      return NOT_READY
    case 'no-checkout':
      return 'The workspace lost this repository’s checkout before OpenCode could start. Please try again.'
    case 'prepare-failed':
    case 'permission-gate':
    case 'run-mismatch':
    case 'stopped':
      return COULD_NOT_START
  }
}
