/**
 * A run that dispatched background work does not complete on the root's first success: the server runs the parent again
 * to take each child's notice in (probe P2). It completes only when every child is terminal and the root is idle after
 * the last turn a notice triggered. Drives the real loop and the real drain gate against the captured frames.
 */

import type {OwnershipLedger} from '@fro-bot/runtime'

import {createOwnershipLedger, createRemoteOpenCodeV2Client, DRAIN_WAITING_MESSAGE, ok} from '@fro-bot/runtime'
import {
  SUBAGENT_CHILD_CREATED_FRAME,
  SUBAGENT_FOREGROUND_SUCCESS_FRAME,
  SUBAGENT_FOREGROUND_SUCCESS_FRAME_241,
} from '@fro-bot/runtime/event-v2-fixtures'
import {afterEach, describe, expect, it, vi} from 'vitest'

import {toOperatorWaitReason} from '../operator-contract/wait-reason.js'
import {LIVE_RECONCILE_TIMEOUT_MS} from './live-reconcile.js'
import {
  CHILD,
  failure,
  frames,
  onSession,
  OTHER_CHILD,
  ROOT,
  startWindowedRun,
  STRANGER,
  succeeded,
} from './run-core-v2.fixture.js'
import {getWaitReason, onWaitReasonChange} from './wait-reason-registry.js'

function states(ledger: OwnershipLedger): Record<string, string> {
  return Object.fromEntries(ledger.snapshot().map(entry => [entry.sessionId, entry.state]))
}

/** Root dispatches `child` in the background and finishes its first turn. */
async function dispatchAndIdle(run: ReturnType<typeof startWindowedRun>, child = CHILD): Promise<void> {
  run.emit(
    frames.started(),
    frames.toolStarted('subagent', 'call_dispatch'),
    frames.toolCalled('call_dispatch', {description: 'bg child', prompt: 'work', background: true}),
    frames.dispatch(child),
    frames.delta('Dispatched.'),
    frames.succeeded(),
  )
  await vi.advanceTimersByTimeAsync(10)
}

/** The server enqueues the child's notice, runs the parent to take it in, and the parent answers. */
function noticeTurn(
  run: ReturnType<typeof startWindowedRun>,
  child = CHILD,
  state = 'completed',
  inbox = 'msg_notice',
): void {
  run.emit(
    frames.notice(child, state, inbox),
    frames.started(),
    frames.delivered(inbox),
    frames.delta('The child finished.', ROOT, 0, 'msg_followup'),
    frames.succeeded(),
  )
}

afterEach(() => {
  vi.useRealTimers()
})

describe('runOpenCodeCoreV2: adopting background work', () => {
  it('adopts the child of a successful background dispatch and registers it with the coordinator', async () => {
    // #given
    const ledger = createOwnershipLedger()
    const onOwnershipChange = vi.fn()
    const run = startWindowedRun({ownershipLedger: ledger, onOwnershipChange, active: [CHILD], children: [CHILD]})
    await vi.advanceTimersByTimeAsync(10)

    // #when
    await dispatchAndIdle(run)

    // #then
    expect(states(ledger)).toEqual({[CHILD]: 'outstanding'})
    expect(run.coordinator.addOwnedSession).toHaveBeenCalledWith(CHILD)
    expect(onOwnershipChange).toHaveBeenCalledWith({rootSessionId: ROOT, ownedSessionIds: [CHILD]})
    run.close()
    await vi.advanceTimersByTimeAsync(20_000)
  })

  it.each([
    ['2.3.2 `<subagent …>`', SUBAGENT_FOREGROUND_SUCCESS_FRAME],
    ['2.4.1 `<background-result kind="subagent" …>`', SUBAGENT_FOREGROUND_SUCCESS_FRAME_241],
  ])('does not adopt a foreground subagent call, whose result text claims a completion (%s)', async (_form, frame) => {
    // #given — the foreground result has completed metadata and a tagged text a child could forge
    const ledger = createOwnershipLedger()
    const run = startWindowedRun({ownershipLedger: ledger})
    await vi.advanceTimersByTimeAsync(10)

    // #when
    run.emit(frames.toolStarted('subagent', 'call_16_0'), onSession(frame, ROOT), frames.succeeded())
    await vi.advanceTimersByTimeAsync(1_000)

    // #then — nothing was adopted, so once the directory has stayed quiet the root's success completes the run
    expect(ledger.snapshot()).toEqual([])
    expect(succeeded(run)).toBe(true)
  })

  it('does not adopt a failed subagent call that kept its running progress metadata', async () => {
    // #given
    const ledger = createOwnershipLedger()
    const run = startWindowedRun({ownershipLedger: ledger})
    await vi.advanceTimersByTimeAsync(10)

    // #when
    run.emit(
      frames.toolStarted('subagent', 'call_x'),
      {
        type: 'session.tool.failed',
        data: {
          sessionID: ROOT,
          assistantMessageID: 'msg_tool',
          id: 'call_x',
          error: {type: 'tool.execution', message: 'Failed to prompt subagent'},
          metadata: {sessionID: CHILD, status: 'running'},
          executed: false,
        },
      },
      frames.succeeded(),
    )
    await vi.advanceTimersByTimeAsync(1_000)

    // #then
    expect(ledger.snapshot()).toEqual([])
    expect(succeeded(run)).toBe(true)
  })
})

describe('runOpenCodeCoreV2: a child a Code Mode script made', () => {
  it("tracks it as settled, so the root's success does not wait for it", async () => {
    // #given a child of the root, created by a script
    const ledger = createOwnershipLedger()
    const run = startWindowedRun({ownershipLedger: ledger})
    await vi.advanceTimersByTimeAsync(10)

    // #when
    run.emit(frames.started(), frames.scriptChildCreated(), frames.delta('Done.'), frames.succeeded())
    await vi.advanceTimersByTimeAsync(5_000)

    // #then
    expect(states(ledger)).toEqual({[CHILD]: 'settled'})
    expect(run.coordinator.addOwnedSession).toHaveBeenCalledWith(CHILD)
    expect(succeeded(run)).toBe(true)
  })

  it("forwards the child's approval request", async () => {
    const run = startWindowedRun()
    await vi.advanceTimersByTimeAsync(10)

    // #when
    run.emit(frames.started(), frames.scriptChildCreated(), frames.permissionAsked('per_child', CHILD))
    await vi.advanceTimersByTimeAsync(10)

    // #then
    expect(run.coordinator.onPermissionAsked).toHaveBeenCalledWith(
      expect.objectContaining({requestID: 'per_child', sessionID: CHILD}),
    )
  })

  it("keeps the child's text out of the reply, which is data for the script", async () => {
    const run = startWindowedRun()
    await vi.advanceTimersByTimeAsync(10)

    // #when the child streams one part and ends another without deltas
    run.emit(
      frames.started(),
      frames.scriptChildCreated(),
      frames.delta('CHILD-DELTA', CHILD, 0, 'msg_child'),
      frames.textEnded('CHILD-ENDED', CHILD, 1, 'msg_child'),
      frames.delta('Root answer.', ROOT, 0, 'msg_root'),
      frames.succeeded(),
    )
    await vi.advanceTimersByTimeAsync(5_000)

    // #then
    expect(run.sink.text()).toContain('Root answer.')
    expect(run.sink.text()).not.toContain('CHILD-')
  })

  it("counts the child's text as activity", async () => {
    // #given a 1 s inactivity window and a root that is blocked on its script
    const run = startWindowedRun({inactivityTimeoutMs: 1_000})
    await vi.advanceTimersByTimeAsync(10)
    run.emit(frames.started(), frames.scriptChildCreated())

    // #when the child alone speaks, for three windows
    for (let step = 0; step < 6; step++) {
      await vi.advanceTimersByTimeAsync(500)
      run.emit(frames.delta('working', CHILD, step, 'msg_child'))
    }
    await vi.advanceTimersByTimeAsync(10)

    // #then
    expect(run.outcome()).toBeUndefined()
  })

  it('ignores a child whose parent the run does not own', async () => {
    const ledger = createOwnershipLedger()
    const run = startWindowedRun({ownershipLedger: ledger})
    await vi.advanceTimersByTimeAsync(10)

    // #when
    run.emit(frames.started(), frames.scriptChildCreated(CHILD, STRANGER), frames.permissionAsked('per_child', CHILD))
    await vi.advanceTimersByTimeAsync(10)

    // #then
    expect(states(ledger)).toEqual({})
    expect(run.coordinator.onPermissionAsked).not.toHaveBeenCalled()
  })

  it('stays settled when the child is interrupted', async () => {
    const ledger = createOwnershipLedger()
    const run = startWindowedRun({ownershipLedger: ledger})
    await vi.advanceTimersByTimeAsync(10)

    // #when
    run.emit(frames.started(), frames.scriptChildCreated(), frames.interrupted(CHILD))
    await vi.advanceTimersByTimeAsync(10)

    // #then
    expect(states(ledger)).toEqual({[CHILD]: 'settled'})
  })

  it('still waits for a `subagent` background child and appends its text', async () => {
    // #given the creation frame of a `subagent` child, which carries no marker, then its dispatch
    const ledger = createOwnershipLedger()
    const run = startWindowedRun({ownershipLedger: ledger, active: [CHILD], children: [CHILD]})
    await vi.advanceTimersByTimeAsync(10)

    // #when
    run.emit({...SUBAGENT_CHILD_CREATED_FRAME, data: {sessionID: CHILD, parentID: ROOT}})
    await dispatchAndIdle(run)
    run.emit(frames.delta('From the subagent.', CHILD, 0, 'msg_child'))
    await vi.advanceTimersByTimeAsync(5_000)

    // #then
    expect(states(ledger)).toEqual({[CHILD]: 'outstanding'})
    expect(run.outcome()).toBeUndefined()
    expect(run.sink.text()).toContain('From the subagent.')
  })
})

describe('runOpenCodeCoreV2: draining', () => {
  it("does not treat the root's first success as terminal while a child is outstanding", async () => {
    // #given
    const ledger = createOwnershipLedger()
    const onBusy = vi.fn()
    const run = startWindowedRun({ownershipLedger: ledger, onBusy, active: [CHILD], children: [CHILD]})
    await vi.advanceTimersByTimeAsync(10)

    // #when
    await dispatchAndIdle(run)
    await vi.advanceTimersByTimeAsync(5_000)

    // #then — still running, and not busy: the run is waiting, not working
    expect(run.outcome()).toBeUndefined()
    expect(onBusy).toHaveBeenLastCalledWith(false)
    run.close()
    await vi.advanceTimersByTimeAsync(20_000)
  })

  it('completes after the turn the notice triggered, with one reply carrying the follow-up text', async () => {
    // #given — the child ends after the root went idle; nothing is active any more
    const ledger = createOwnershipLedger()
    const run = startWindowedRun({ownershipLedger: ledger, active: [], children: [CHILD]})
    await vi.advanceTimersByTimeAsync(10)
    await dispatchAndIdle(run)
    expect(run.outcome()).toBeUndefined()

    // #when
    noticeTurn(run)
    await vi.advanceTimersByTimeAsync(2_000)

    // #then — one reply, the follow-up after the dispatch text, and the child settled by its notice
    expect(succeeded(run)).toBe(true)
    expect(run.sink.text()).toContain('Dispatched.')
    expect(run.sink.text()).toContain('The child finished.')
    expect(run.sink.text().indexOf('The child finished.')).toBeGreaterThan(run.sink.text().indexOf('Dispatched.'))
    expect(states(ledger)).toEqual({[CHILD]: 'settled'})
    expect(run.interrupt).not.toHaveBeenCalled()
  })

  it("completes on a cancelled child's notice as it does on a completed one", async () => {
    // #given
    const ledger = createOwnershipLedger()
    const run = startWindowedRun({ownershipLedger: ledger, active: [], children: [CHILD]})
    await vi.advanceTimersByTimeAsync(10)
    await dispatchAndIdle(run)

    // #when
    noticeTurn(run, CHILD, 'cancelled', 'msg_cancel')
    await vi.advanceTimersByTimeAsync(2_000)

    // #then
    expect(succeeded(run)).toBe(true)
    expect(states(ledger)).toEqual({[CHILD]: 'settled'})
  })

  it('does not complete on a notice alone: the parent must run the turn that takes it in', async () => {
    // #given — the notice is queued, the parent has not run again
    const ledger = createOwnershipLedger()
    const run = startWindowedRun({ownershipLedger: ledger, active: [], children: [CHILD]})
    await vi.advanceTimersByTimeAsync(10)
    await dispatchAndIdle(run)

    // #when
    run.emit(frames.notice(CHILD))
    await vi.advanceTimersByTimeAsync(5_000)

    // #then
    expect(run.outcome()).toBeUndefined()
    run.close()
    await vi.advanceTimersByTimeAsync(20_000)
  })

  it('waits for every child: one notice of two does not complete the run', async () => {
    // #given
    const ledger = createOwnershipLedger()
    const run = startWindowedRun({ownershipLedger: ledger, active: [OTHER_CHILD], children: [CHILD, OTHER_CHILD]})
    await vi.advanceTimersByTimeAsync(10)
    await dispatchAndIdle(run, CHILD)
    run.emit(frames.toolStarted('subagent', 'call_dispatch_2'), frames.dispatch(OTHER_CHILD, ROOT, 'call_dispatch_2'))
    await vi.advanceTimersByTimeAsync(10)

    // #when — only the first child ends
    noticeTurn(run, CHILD, 'completed', 'msg_a')
    await vi.advanceTimersByTimeAsync(2_000)

    // #then
    expect(run.outcome()).toBeUndefined()
    expect(states(ledger)).toEqual({[CHILD]: 'settled', [OTHER_CHILD]: 'outstanding'})
    run.close()
    await vi.advanceTimersByTimeAsync(20_000)
  })

  it('ignores a notice about a child it never adopted', async () => {
    // #given — this run's own child is still running
    const ledger = createOwnershipLedger()
    const run = startWindowedRun({ownershipLedger: ledger, active: [CHILD], children: [CHILD]})
    await vi.advanceTimersByTimeAsync(10)
    await dispatchAndIdle(run)

    // #when — a notice for somebody else's child, then the turn it triggers
    noticeTurn(run, STRANGER, 'completed', 'msg_x')
    await vi.advanceTimersByTimeAsync(2_000)

    // #then — this run's own child is still outstanding
    expect(run.outcome()).toBeUndefined()
    expect(states(ledger)).toEqual({[CHILD]: 'outstanding'})
    run.close()
    await vi.advanceTimersByTimeAsync(20_000)
  })

  it('ignores a notice delivered to a session this run does not own', async () => {
    // #given — the child is still running
    const ledger = createOwnershipLedger()
    const run = startWindowedRun({ownershipLedger: ledger, active: [CHILD], children: [CHILD]})
    await vi.advanceTimersByTimeAsync(10)
    await dispatchAndIdle(run)

    // #when
    run.emit(frames.notice(CHILD, 'completed', 'msg_y', STRANGER))
    await vi.advanceTimersByTimeAsync(2_000)

    // #then
    expect(states(ledger)).toEqual({[CHILD]: 'outstanding'})
    run.close()
    await vi.advanceTimersByTimeAsync(20_000)
  })

  it('settles a child whose notice arrived before its dispatch result', async () => {
    // #given — the notice reaches the stream first
    const ledger = createOwnershipLedger()
    const run = startWindowedRun({ownershipLedger: ledger, active: [], children: [CHILD]})
    await vi.advanceTimersByTimeAsync(10)

    // #when
    run.emit(
      frames.started(),
      frames.toolStarted('subagent', 'call_dispatch'),
      frames.notice(CHILD),
      frames.dispatch(CHILD),
      frames.delivered('msg_notice'),
      frames.succeeded(),
    )
    await vi.advanceTimersByTimeAsync(2_000)

    // #then
    expect(states(ledger)).toEqual({[CHILD]: 'settled'})
  })

  it('marks an owned child unknown when its execution fails, and keeps the run going', async () => {
    // #given
    const ledger = createOwnershipLedger()
    const run = startWindowedRun({ownershipLedger: ledger, active: [CHILD], children: [CHILD]})
    await vi.advanceTimersByTimeAsync(10)
    await dispatchAndIdle(run)

    // #when
    run.emit(frames.failed(CHILD))
    await vi.advanceTimersByTimeAsync(10)

    // #then — not settled: an error is evidence something went wrong, not proof the child stopped writing
    expect(states(ledger)).toEqual({[CHILD]: 'unknown'})
    expect(run.outcome()).toBeUndefined()
    run.close()
    await vi.advanceTimersByTimeAsync(20_000)
  })

  it('lets a later notice settle a child that was marked unknown, and then completes', async () => {
    // #given
    const ledger = createOwnershipLedger()
    const run = startWindowedRun({ownershipLedger: ledger, active: [], children: [CHILD]})
    await vi.advanceTimersByTimeAsync(10)
    await dispatchAndIdle(run)
    run.emit(frames.failed(CHILD))
    await vi.advanceTimersByTimeAsync(10)

    // #when
    noticeTurn(run, CHILD, 'error', 'msg_err')
    await vi.advanceTimersByTimeAsync(2_000)

    // #then
    expect(succeeded(run)).toBe(true)
    expect(states(ledger)).toEqual({[CHILD]: 'settled'})
  })

  it('marks an owned child unknown, not settled, when something else interrupts it', async () => {
    // #given
    const ledger = createOwnershipLedger()
    const run = startWindowedRun({ownershipLedger: ledger, active: [CHILD], children: [CHILD]})
    await vi.advanceTimersByTimeAsync(10)
    await dispatchAndIdle(run)

    // #when
    run.emit(frames.interrupted(CHILD, 'user'))
    await vi.advanceTimersByTimeAsync(10)

    // #then
    expect(states(ledger)).toEqual({[CHILD]: 'unknown'})
    expect(run.outcome()).toBeUndefined()
    run.close()
    await vi.advanceTimersByTimeAsync(20_000)
  })

  it("streams an owned child's text and ignores a stranger's", async () => {
    // #given
    const ledger = createOwnershipLedger()
    const run = startWindowedRun({ownershipLedger: ledger, active: [CHILD], children: [CHILD]})
    await vi.advanceTimersByTimeAsync(10)
    await dispatchAndIdle(run)

    // #when
    run.emit(frames.delta('child says hi', CHILD, 0, 'msg_c'), frames.delta('stranger says hi', STRANGER, 0, 'msg_s'))
    await vi.advanceTimersByTimeAsync(10)

    // #then
    expect(run.sink.text()).toContain('child says hi')
    expect(run.sink.text()).not.toContain('stranger says hi')
    run.close()
    await vi.advanceTimersByTimeAsync(20_000)
  })

  it('fails with drain-timeout at the deadline and interrupts the unsettled child', async () => {
    // #given — the child never ends
    const ledger = createOwnershipLedger()
    const controller = new AbortController()
    const run = startWindowedRun({ownershipLedger: ledger, controller, active: [CHILD], children: [CHILD]})
    await vi.advanceTimersByTimeAsync(10)
    await dispatchAndIdle(run)

    // #when
    controller.abort()
    await vi.advanceTimersByTimeAsync(20_000)

    // #then
    const error = failure(run)
    expect(error.kind).toBe('drain-timeout')
    expect(run.interrupt).toHaveBeenCalledWith(expect.objectContaining({sessionId: CHILD}))
    // the root is idle while it drains, so there is nothing to interrupt on it
    expect(run.interrupt).not.toHaveBeenCalledWith(expect.objectContaining({sessionId: ROOT}))
  })

  it('does not trip the inactivity timer while it waits on a quiet child', async () => {
    // #given
    const ledger = createOwnershipLedger()
    const controller = new AbortController()
    const run = startWindowedRun({
      ownershipLedger: ledger,
      controller,
      inactivityTimeoutMs: 5_000,
      active: [CHILD],
      children: [CHILD],
    })
    await vi.advanceTimersByTimeAsync(10)
    await dispatchAndIdle(run)

    // #when — far past the inactivity window
    await vi.advanceTimersByTimeAsync(60_000)

    // #then — still draining: only the run's own deadline bounds a drain
    expect(run.outcome()).toBeUndefined()
    controller.abort()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(failure(run).kind).toBe('drain-timeout')
  })

  it('reports why it has not finished while draining, and clears it on exit', async () => {
    // #given
    const ledger = createOwnershipLedger()
    const controller = new AbortController()
    const run = startWindowedRun({
      ownershipLedger: ledger,
      controller,
      runId: 'run-drain',
      active: [CHILD],
      children: [CHILD],
    })
    await vi.advanceTimersByTimeAsync(10)

    // #when
    await dispatchAndIdle(run)
    await vi.advanceTimersByTimeAsync(2_000)

    // #then — the child is not settled yet
    expect(getWaitReason('run-drain')).toBe('ledger-not-drained')

    // #when
    controller.abort()
    await vi.advanceTimersByTimeAsync(20_000)

    // #then
    expect(getWaitReason('run-drain')).toBeUndefined()
  })

  it('reports the confirmation window once the ledger is drained, and does not wait for a notice', async () => {
    // #given — reconciliation settled the child, but its notice never came
    const ledger = createOwnershipLedger()
    const controller = new AbortController()
    const run = startWindowedRun({
      ownershipLedger: ledger,
      controller,
      runId: 'run-window',
      active: [],
      children: [CHILD],
    })
    await vi.advanceTimersByTimeAsync(10)

    // #when
    await dispatchAndIdle(run)
    await vi.advanceTimersByTimeAsync(200)

    // #then — the directory window is what the run waits on, not the missing notice, and it is confirmation rather
    // than background work: the ledger is already drained
    expect(run.outcome()).toBeUndefined()
    expect(getWaitReason('run-window')).toBe('directory-quiet-window')
    expect(toOperatorWaitReason(getWaitReason('run-window'))).toBe('confirming-completion')

    // #when — the window completes
    await vi.advanceTimersByTimeAsync(1_500)

    // #then — released on the directory alone
    expect(succeeded(run)).toBe(true)
  })
})

describe('runOpenCodeCoreV2: the wait reason before the root has succeeded (#2007)', () => {
  it('reports a background child as awaiting-background-task while the root is still executing', async () => {
    // #given — the child is adopted mid-turn: the root has not succeeded, so the run is not draining yet
    const ledger = createOwnershipLedger()
    const run = startWindowedRun({
      ownershipLedger: ledger,
      runId: 'run-pre-success',
      active: [CHILD],
      children: [CHILD],
    })
    await vi.advanceTimersByTimeAsync(10)
    expect(getWaitReason('run-pre-success')).toBeUndefined()

    // #when — the root dispatches and goes on working (no success frame)
    run.emit(
      frames.started(),
      frames.toolStarted('subagent', 'call_dispatch'),
      frames.toolCalled('call_dispatch', {description: 'bg child', prompt: 'work', background: true}),
      frames.dispatch(CHILD),
      frames.delta('Dispatched, and still working.'),
    )
    await vi.advanceTimersByTimeAsync(10)

    // #then
    expect(states(ledger)).toEqual({[CHILD]: 'outstanding'})
    expect(toOperatorWaitReason(getWaitReason('run-pre-success'))).toBe('awaiting-background-task')

    // #when — the root's first success arrives while the child still runs
    run.emit(frames.succeeded())
    await vi.advanceTimersByTimeAsync(10)

    // #then — nothing changes: it was already the reason
    expect(toOperatorWaitReason(getWaitReason('run-pre-success'))).toBe('awaiting-background-task')
    run.close()
    await vi.advanceTimersByTimeAsync(20_000)
  })

  it('drops the reason when the child settles before the root has succeeded: nothing is left to wait for', async () => {
    // #given
    const ledger = createOwnershipLedger()
    const run = startWindowedRun({
      ownershipLedger: ledger,
      runId: 'run-pre-settle',
      active: [],
      children: [CHILD],
    })
    await vi.advanceTimersByTimeAsync(10)
    run.emit(
      frames.started(),
      frames.toolStarted('subagent', 'call_dispatch'),
      frames.toolCalled('call_dispatch', {description: 'bg child', prompt: 'work', background: true}),
      frames.dispatch(CHILD),
    )
    await vi.advanceTimersByTimeAsync(10)
    expect(toOperatorWaitReason(getWaitReason('run-pre-settle'))).toBe('awaiting-background-task')

    // #when — the child's notice lands while the root is still in its first turn
    run.emit(frames.notice(CHILD, 'completed', 'msg_notice'))
    await vi.advanceTimersByTimeAsync(10)

    // #then — the root is executing with no background work: no reason
    expect(states(ledger)).toEqual({[CHILD]: 'settled'})
    expect(getWaitReason('run-pre-settle')).toBeUndefined()
    run.close()
    await vi.advanceTimersByTimeAsync(20_000)
  })

  it('never reports awaiting-background-task on a run with no background work', async () => {
    // #given — a plain reply: nothing is adopted, the run drains through the directory window
    const ledger = createOwnershipLedger()
    const seen: (string | undefined)[] = []
    const stop = onWaitReasonChange(runId => {
      if (runId === 'run-plain') seen.push(getWaitReason(runId))
    })
    const run = startWindowedRun({ownershipLedger: ledger, runId: 'run-plain'})
    await vi.advanceTimersByTimeAsync(10)

    // #when
    run.emit(frames.started(), frames.delta('OK'), frames.succeeded())
    await vi.advanceTimersByTimeAsync(200)
    const midWindow = getWaitReason('run-plain')
    await vi.advanceTimersByTimeAsync(1_500)
    stop()

    // #then — confirmation while the window counts, then cleared; background work was never the reason
    expect(succeeded(run)).toBe(true)
    expect(ledger.snapshot()).toEqual([])
    expect(toOperatorWaitReason(midWindow)).toBe('confirming-completion')
    expect(seen.map(code => toOperatorWaitReason(code))).not.toContain('awaiting-background-task')
    expect(getWaitReason('run-plain')).toBeUndefined()
  })
})

/** A run whose root has dispatched a background child and has not succeeded yet, so the reason is showing. */
async function startWithPreSuccessChild(runId: string, options: {readonly stoppable: boolean}) {
  const ledger = createOwnershipLedger()
  const controller = new AbortController()
  const persisted: (readonly string[])[] = []
  const run = startWindowedRun({
    ownershipLedger: ledger,
    controller,
    runId,
    active: [CHILD],
    children: [CHILD],
    // A child the server will not stop keeps the directory busy, so the barrier cannot confirm it quiet.
    ...(options.stoppable ? {} : {interrupt: async () => ok({interrupted: true})}),
    onOwnershipChange: change => persisted.push(change.ownedSessionIds),
  })
  await vi.advanceTimersByTimeAsync(10)
  run.emit(
    frames.started(),
    frames.toolStarted('subagent', 'call_dispatch'),
    frames.toolCalled('call_dispatch', {description: 'bg child', prompt: 'work', background: true}),
    frames.dispatch(CHILD),
  )
  await vi.advanceTimersByTimeAsync(10)
  return {ledger, controller, run, persisted}
}

describe('runOpenCodeCoreV2: the wait reason through teardown (#2007)', () => {
  const ENDINGS = [
    [
      'the run deadline expires',
      'timeout',
      (_run: ReturnType<typeof startWindowedRun>, c: AbortController) => c.abort(),
    ],
    ['the stream closes early', 'stream-ended', (run: ReturnType<typeof startWindowedRun>) => run.close()],
  ] as const

  it.each(ENDINGS)(
    'leaves no reason behind when %s and the barrier cannot confirm the directory quiet',
    async (_label, kind, end) => {
      // #given — a pre-success background child, with its reason showing
      const {ledger, controller, run, persisted} = await startWithPreSuccessChild(`run-teardown-${kind}`, {
        stoppable: false,
      })
      expect(toOperatorWaitReason(getWaitReason(`run-teardown-${kind}`))).toBe('awaiting-background-task')

      // #when — the barrier gives up and marks the child unknown, which is a ledger mutation after the loop exited
      end(run, controller)
      await vi.advanceTimersByTimeAsync(30_000)

      // #then — the run rejects, quarantined, with the child still owned (unknown) and persisted; nothing reports
      expect(failure(run).kind).toBe(kind)
      expect(failure(run).quarantined).toBe(true)
      expect(states(ledger)).toEqual({[CHILD]: 'unknown'})
      expect(persisted.at(-1)).toEqual([CHILD])
      expect(getWaitReason(`run-teardown-${kind}`)).toBeUndefined()
    },
  )

  it.each(ENDINGS)(
    'leaves no reason behind when %s and the barrier confirms termination',
    async (_label, kind, end) => {
      // #given
      const {ledger, controller, run} = await startWithPreSuccessChild(`run-teardown-ok-${kind}`, {stoppable: true})
      expect(toOperatorWaitReason(getWaitReason(`run-teardown-ok-${kind}`))).toBe('awaiting-background-task')

      // #when
      end(run, controller)
      await vi.advanceTimersByTimeAsync(30_000)

      // #then
      expect(failure(run).kind).toBe(kind)
      expect(failure(run).quarantined).toBe(false)
      expect(states(ledger)).toEqual({[CHILD]: 'settled'})
      expect(getWaitReason(`run-teardown-ok-${kind}`)).toBeUndefined()
    },
  )
})

describe('runOpenCodeCoreV2: bounded reconcile passes', () => {
  it('bounds a reconcile pass that never answers: the child becomes unknown and the loop keeps reading', async () => {
    // #given — listing children hangs
    const ledger = createOwnershipLedger()
    const run = startWindowedRun({ownershipLedger: ledger, active: [CHILD], children: [CHILD]})
    await vi.advanceTimersByTimeAsync(10)
    vi.mocked(run.client.session.list).mockImplementation(async () => new Promise(() => undefined))
    await dispatchAndIdle(run)

    // #when — the bound passes
    await vi.advanceTimersByTimeAsync(LIVE_RECONCILE_TIMEOUT_MS + 1_000)

    // #then — unknown (it blocks the drain, as an outstanding entry would), and the loop still handles events
    expect(states(ledger)).toEqual({[CHILD]: 'unknown'})
    run.emit(frames.delta('still reading'))
    await vi.advanceTimersByTimeAsync(10)
    expect(run.sink.text()).toContain('still reading')
    run.close()
    await vi.advanceTimersByTimeAsync(20_000)
  })

  it('lets a late reconcile answer settle nothing after the run left the loop', async () => {
    // #given — the pass is in flight when the run ends
    const ledger = createOwnershipLedger()
    const controller = new AbortController()
    const run = startWindowedRun({ownershipLedger: ledger, controller, active: [CHILD], children: [CHILD]})
    await vi.advanceTimersByTimeAsync(10)
    let release: (() => void) | undefined
    vi.mocked(run.client.session.list).mockImplementation(
      async () =>
        new Promise(resolve => {
          release = () => resolve({data: [{id: CHILD, parentID: ROOT}]})
        }),
    )
    await dispatchAndIdle(run)

    // #when — the run is cancelled, then the late answer would have settled the child
    controller.abort()
    await vi.advanceTimersByTimeAsync(20_000)
    release?.()
    await vi.advanceTimersByTimeAsync(10)

    // #then — teardown owns the ledger from the moment the run ended
    expect(states(ledger)[CHILD]).not.toBe('settled')
  })
})

describe('runOpenCodeCoreV2: a notice queued into a busy child', () => {
  it('completes once the child takes the notice in, instead of waiting for a delivery it never forwarded', async () => {
    // #given — the root's child is still busy when its own child (a grandchild) ends, so that notice queues there
    const ledger = createOwnershipLedger()
    const run = startWindowedRun({ownershipLedger: ledger, active: [], children: [CHILD]})
    await vi.advanceTimersByTimeAsync(10)
    await dispatchAndIdle(run)

    // #when — the child takes the grandchild's notice in, then ends itself and the root takes that notice in
    run.emit(
      frames.notice('ses_grandchild', 'completed', 'msg_grandchild', CHILD),
      frames.delivered('msg_grandchild', CHILD),
    )
    noticeTurn(run)
    await vi.advanceTimersByTimeAsync(2_000)

    // #then
    expect(succeeded(run)).toBe(true)
  })

  it('does not complete while the notice is still queued in the child', async () => {
    // #given
    const ledger = createOwnershipLedger()
    const run = startWindowedRun({ownershipLedger: ledger, active: [], children: [CHILD]})
    await vi.advanceTimersByTimeAsync(10)
    await dispatchAndIdle(run)

    // #when — never delivered
    run.emit(frames.notice('ses_grandchild', 'completed', 'msg_grandchild', CHILD))
    noticeTurn(run)
    await vi.advanceTimersByTimeAsync(2_000)

    // #then
    expect(run.outcome()).toBeUndefined()
    run.close()
    await vi.advanceTimersByTimeAsync(20_000)
  })

  it('ignores a delivery in a session this run does not own', async () => {
    // #given — a notice queued in the child
    const ledger = createOwnershipLedger()
    const run = startWindowedRun({ownershipLedger: ledger, active: [], children: [CHILD]})
    await vi.advanceTimersByTimeAsync(10)
    await dispatchAndIdle(run)

    // #when — the id is "delivered" in a stranger's session
    run.emit(
      frames.notice('ses_grandchild', 'completed', 'msg_grandchild', CHILD),
      frames.delivered('msg_grandchild', STRANGER),
    )
    noticeTurn(run)
    await vi.advanceTimersByTimeAsync(2_000)

    // #then
    expect(run.outcome()).toBeUndefined()
    run.close()
    await vi.advanceTimersByTimeAsync(20_000)
  })
})

/**
 * The root dispatches a child in the background, then halts before it ever reports a success. Cancelling the child
 * delivers a notice that makes the server start a successor root turn; `successor` says when, relative to the cancel.
 */
async function haltWithChildRunning(
  halt: (run: ReturnType<typeof startWindowedRun>) => void,
  successor: {readonly afterMs: number; readonly stoppable: boolean},
) {
  const ledger = createOwnershipLedger()
  let rootBusy = false
  let rootInterrupts = 0
  const run: ReturnType<typeof startWindowedRun> = startWindowedRun({
    ownershipLedger: ledger,
    children: [CHILD],
    active: [CHILD],
    activeReply: async (): Promise<Record<string, {readonly type: string}>> => ({
      ...(rootBusy ? {[ROOT]: {type: 'running'}} : {}),
      ...(run.activeSet.has(CHILD) ? {[CHILD]: {type: 'running'}} : {}),
    }),
    interrupt: async sessionId => {
      if (sessionId === ROOT) {
        rootInterrupts += 1
        if (successor.stoppable) rootBusy = false
        return ok({interrupted: true})
      }
      // Cancelling the child delivers its notice, which wakes the root a moment later.
      run.activeSet.delete(CHILD)
      setTimeout(() => {
        rootBusy = true
      }, successor.afterMs)
      return ok({interrupted: true})
    },
  })
  await vi.advanceTimersByTimeAsync(10)
  run.emit(
    frames.started(),
    frames.toolStarted('subagent', 'call_dispatch'),
    frames.toolCalled('call_dispatch', {description: 'bg child', prompt: 'work', background: true}),
    frames.dispatch(CHILD),
  )
  await vi.advanceTimersByTimeAsync(10)
  expect(states(ledger)).toEqual({[CHILD]: 'outstanding'})
  halt(run)
  await vi.advanceTimersByTimeAsync(20_000)
  return {
    run,
    rootInterrupts: () => rootInterrupts,
    startSuccessor: () => {
      rootBusy = true
    },
  }
}

describe('runOpenCodeCoreV2: a halted root with background work outstanding', () => {
  const HALTS = [
    ['execution.failed', (run: ReturnType<typeof startWindowedRun>) => run.emit(frames.failed())],
    [
      'execution.interrupted by a user',
      (run: ReturnType<typeof startWindowedRun>) => run.emit(frames.interrupted(ROOT, 'user')),
    ],
  ] as const

  it.each(HALTS)(
    'stops the successor root turn the child’s cancel wakes inside the window, on %s',
    async (_label, halt) => {
      // #given / #when — the root halts with the child running; the child's cancel wakes the root 200 ms later
      const {run, rootInterrupts} = await haltWithChildRunning(halt, {afterMs: 200, stoppable: true})

      // #then — the wake was seen in the window and interrupted, and the run released once the directory stayed quiet
      expect(rootInterrupts()).toBeGreaterThanOrEqual(1)
      expect(failure(run).quarantined).toBe(false)
    },
  )

  it.each(HALTS)(
    'quarantines on %s when the successor root turn cannot be stopped, and keeps interrupting through the hold',
    async (_label, halt) => {
      // #given / #when
      const {run, rootInterrupts, startSuccessor} = await haltWithChildRunning(halt, {afterMs: 200, stoppable: false})

      // #then
      expect(failure(run).quarantined).toBe(true)
      const interruptsAtQuarantine = rootInterrupts()

      // #when — the server starts yet another successor turn during the hold
      startSuccessor()
      await vi.advanceTimersByTimeAsync(2_000)

      // #then — the root is interrupted again
      expect(rootInterrupts()).toBeGreaterThan(interruptsAtQuarantine)
    },
  )

  it('has no fast path for a halted root that owns no background work: it still reads the directory', async () => {
    // #given
    const ledger = createOwnershipLedger()
    const run = startWindowedRun({ownershipLedger: ledger})
    await vi.advanceTimersByTimeAsync(10)

    // #when
    run.emit(frames.failed())
    await vi.advanceTimersByTimeAsync(1_000)

    // #then
    expect(failure(run).quarantined).toBe(false)
    expect(run.interrupt).not.toHaveBeenCalled()
  })
})

describe('runOpenCodeCoreV2: a notice that cannot be read', () => {
  it('fences the child it names, so the run completes instead of waiting out its deadline', async () => {
    // #given — the child ended, but its notice carries a state this client does not know
    const ledger = createOwnershipLedger()
    const run = startWindowedRun({ownershipLedger: ledger, active: [], children: [CHILD]})
    await vi.advanceTimersByTimeAsync(10)
    await dispatchAndIdle(run)

    // #when — the unreadable notice, then the turn that takes it in
    noticeTurn(run, CHILD, 'paused', 'msg_odd')
    await vi.advanceTimersByTimeAsync(2_000)

    // #then
    expect(succeeded(run)).toBe(true)
  })

  it('marks a still-running child unknown rather than settled, and keeps the run going', async () => {
    // #given
    const ledger = createOwnershipLedger()
    const run = startWindowedRun({ownershipLedger: ledger, active: [CHILD], children: [CHILD]})
    await vi.advanceTimersByTimeAsync(10)
    await dispatchAndIdle(run)

    // #when
    run.emit(frames.notice(CHILD, 'paused', 'msg_odd'))
    await vi.advanceTimersByTimeAsync(10)

    // #then — the notice proves nothing about the child, so it blocks the drain
    expect(states(ledger)).toEqual({[CHILD]: 'unknown'})
    expect(run.outcome()).toBeUndefined()
    run.close()
    await vi.advanceTimersByTimeAsync(20_000)
  })

  it('ignores an unreadable notice delivered to a session this run does not own', async () => {
    // #given
    const ledger = createOwnershipLedger()
    const run = startWindowedRun({ownershipLedger: ledger, active: [CHILD], children: [CHILD]})
    await vi.advanceTimersByTimeAsync(10)
    await dispatchAndIdle(run)

    // #when
    run.emit(frames.notice(CHILD, 'paused', 'msg_odd', STRANGER))
    await vi.advanceTimersByTimeAsync(10)

    // #then
    expect(states(ledger)).toEqual({[CHILD]: 'outstanding'})
    run.close()
    await vi.advanceTimersByTimeAsync(20_000)
  })
})

/** The root finished with no background work, then a queued inbox item that never wakes it shows up. */
async function idleWithQueuedItem(
  options: Parameters<typeof startWindowedRun>[0] = {},
): Promise<ReturnType<typeof startWindowedRun>> {
  const run = startWindowedRun({shellServer: {inbox: {[ROOT]: 1}}, ...options})
  await vi.advanceTimersByTimeAsync(10)
  run.emit(frames.started(), frames.delta('OK'), frames.succeeded())
  await vi.advanceTimersByTimeAsync(10)
  return run
}

describe('runOpenCodeCoreV2: drain progress logging (#2005)', () => {
  /** Info lines with this message: `[fields, message]` pairs of the pino-shaped logger. */
  const waitingLines = (run: ReturnType<typeof startWindowedRun>) =>
    vi.mocked(run.logger.info).mock.calls.filter(([, message]) => message === DRAIN_WAITING_MESSAGE)

  it('logs what the drain waits on once, not once per reading', async () => {
    // #given a root that finished, and a queued inbox item that never wakes it
    const controller = new AbortController()
    const run = await idleWithQueuedItem({controller})

    // #when the gate reads the directory for a while
    await vi.advanceTimersByTimeAsync(20_000)

    // #then many readings, one info line, naming the session and the count
    expect(vi.mocked(run.shellServer.listSessionInbox).mock.calls.length).toBeGreaterThan(10)
    const lines = waitingLines(run)
    expect(lines).toHaveLength(1)
    expect(lines[0]?.[0]).toMatchObject({
      sessionId: ROOT,
      sessions: {count: 0, ids: []},
      shells: {count: 0, ids: []},
      inbox: {count: 1, items: [{sessionId: ROOT, queued: 1}]},
      readings: expect.any(Number) as unknown,
      elapsedMs: expect.any(Number) as unknown,
    })

    controller.abort()
    await vi.advanceTimersByTimeAsync(20_000)
  })

  it('logs a heartbeat about every 60 s while the same item stays queued', async () => {
    // #given
    const controller = new AbortController()
    const run = await idleWithQueuedItem({controller})

    // #when
    await vi.advanceTimersByTimeAsync(185_000)

    // #then one line for the change, then one a minute, each with its elapsed time
    const lines = waitingLines(run)
    expect(lines).toHaveLength(4)
    const elapsed = lines.map(([fields]) => (fields as {elapsedMs: number}).elapsedMs)
    expect(elapsed[1]).toBeGreaterThanOrEqual(60_000)
    expect(elapsed[1]).toBeLessThan(62_000)
    expect(elapsed[3]).toBeGreaterThanOrEqual(180_000)

    controller.abort()
    await vi.advanceTimersByTimeAsync(20_000)
  })

  it('logs ids and closed-set fields only: no message text or command text from a queued item', async () => {
    // #given a queued item that carries text and a command
    const controller = new AbortController()
    const run = startWindowedRun({controller})
    vi.mocked(run.shellServer.listSessionInbox).mockImplementation(async ({sessionId}) => {
      const item = {
        type: 'synthetic',
        source: 'shell',
        text: 'SECRET-MESSAGE-TEXT',
        command: 'SECRET-COMMAND rm -rf /',
      } as const
      return ok({queued: sessionId === ROOT ? 1 : 0, ...(sessionId === ROOT ? {items: [item]} : {})})
    })
    await vi.advanceTimersByTimeAsync(10)
    run.emit(frames.started(), frames.delta('OK'), frames.succeeded())
    await vi.advanceTimersByTimeAsync(5_000)

    // #then
    const lines = waitingLines(run)
    expect(lines).toHaveLength(1)
    expect(lines[0]?.[0]).toMatchObject({
      inbox: {items: [{sessionId: ROOT, queued: 1, items: [{type: 'synthetic', source: 'shell'}]}]},
    })
    expect(JSON.stringify(vi.mocked(run.logger.info).mock.calls)).not.toContain('SECRET')

    controller.abort()
    await vi.advanceTimersByTimeAsync(20_000)
  })

  it('names no string a caller chose, on the progress line or the deadline line: a metadata source on a user or synthetic item', async () => {
    // #given an inbox read by the real client, whose items carry a token-shaped source next to allowlisted fields
    const hostile = createRemoteOpenCodeV2Client({
      baseUrl: 'http://example.invalid',
      fetch: async () =>
        new Response(
          JSON.stringify({
            data: [
              {type: 'user', delivery: 'queue', payload: {text: 'T', metadata: {source: 'PrivateCustomer'}}},
              {type: 'synthetic', delivery: 'steer', payload: {text: 'T', metadata: {source: 'PrivateCustomer'}}},
              {type: 'Tenant42', delivery: 'AcmeDelivery', payload: {text: 'T'}},
            ],
          }),
          {status: 200, headers: {'content-type': 'application/json'}},
        ),
    })
    const controller = new AbortController()
    const run = startWindowedRun({controller})
    vi.mocked(run.shellServer.listSessionInbox).mockImplementation(async ({sessionId}) =>
      sessionId === ROOT ? hostile.listSessionInbox({sessionId}) : ok({queued: 0}),
    )
    await vi.advanceTimersByTimeAsync(10)
    run.emit(frames.started(), frames.delta('OK'), frames.succeeded())
    await vi.advanceTimersByTimeAsync(5_000)

    // #when the run's deadline passes with the items still queued
    controller.abort()
    await vi.advanceTimersByTimeAsync(20_000)

    // #then the kinds are named on the progress line and the deadline line, the caller's strings on no line
    const lines = waitingLines(run)
    expect(lines).toHaveLength(1)
    expect(lines[0]?.[0]).toMatchObject({
      inbox: {
        items: [
          {
            sessionId: ROOT,
            queued: 3,
            items: [
              {type: 'user', delivery: 'queue'},
              {type: 'synthetic', delivery: 'steer', source: 'other'},
              {type: 'other', delivery: 'other'},
            ],
          },
        ],
      },
    })
    const expired = vi
      .mocked(run.logger.warn)
      .mock.calls.filter(([, message]) => String(message).includes('drain deadline expired'))
    expect(expired).toHaveLength(1)
    expect(expired[0]?.[0]).toHaveProperty('blocking')
    const everyLine = Object.values(run.logger as unknown as Record<string, {mock?: {calls: unknown[]}}>).map(
      method => method.mock?.calls ?? [],
    )
    expect(JSON.stringify(everyLine)).not.toMatch(/PrivateCustomer|Tenant42|AcmeDelivery/)
  })

  it('names the blocking set on the deadline line when the drain expires unquiet', async () => {
    // #given
    const controller = new AbortController()
    const run = await idleWithQueuedItem({controller})
    await vi.advanceTimersByTimeAsync(5_000)

    // #when the run's deadline passes
    controller.abort()
    await vi.advanceTimersByTimeAsync(20_000)

    // #then the failure line itself names the blocker
    expect(failure(run).kind).toBe('drain-timeout')
    const expired = vi
      .mocked(run.logger.warn)
      .mock.calls.filter(([, message]) => String(message).includes('drain deadline expired'))
    expect(expired).toHaveLength(1)
    expect(expired[0]?.[0]).toMatchObject({
      blocking: {
        sessions: {count: 0, ids: []},
        shells: {count: 0, ids: []},
        inbox: {count: 1, items: [{sessionId: ROOT, queued: 1}]},
      },
    })
  })

  it('leaves the blocking set off the deadline line when the directory never showed activity', async () => {
    // #given a child the ledger waits on: the gate never reads the directory
    const ledger = createOwnershipLedger()
    const controller = new AbortController()
    const run = startWindowedRun({ownershipLedger: ledger, controller, active: [CHILD], children: [CHILD]})
    await vi.advanceTimersByTimeAsync(10)
    await dispatchAndIdle(run)

    // #when
    controller.abort()
    await vi.advanceTimersByTimeAsync(20_000)

    // #then
    const expired = vi
      .mocked(run.logger.warn)
      .mock.calls.filter(([, message]) => String(message).includes('drain deadline expired'))
    expect(expired).toHaveLength(1)
    expect(expired[0]?.[0]).not.toHaveProperty('blocking')
  })
})
