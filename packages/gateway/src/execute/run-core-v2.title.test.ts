/**
 * The root session's title, as the V2 loop hands it to its caller: from the stream, or from one read when the run ends
 * before the stream carried it.
 */

import {err, ok} from '@fro-bot/runtime'
import {afterEach, describe, expect, it, vi} from 'vitest'

import {CHILD, frames, ROOT, startRun, succeeded, type Run, type StartOptions} from './run-core-v2.fixture.js'

afterEach(() => {
  vi.useRealTimers()
})

const PLACEHOLDER = 'New session - 2026-12-22T10:00:00.000Z'

async function finish(run: Run, ...events: readonly object[]): Promise<void> {
  await vi.advanceTimersByTimeAsync(10)
  run.emit(frames.started(), ...events, frames.delta('all done'), frames.succeeded())
  await vi.advanceTimersByTimeAsync(10)
}

function titled(options: StartOptions = {}) {
  const onSessionTitle = vi.fn()
  return {onSessionTitle, run: startRun({onSessionTitle, ...options})}
}

describe('runOpenCodeCoreV2: the session title on the stream', () => {
  it('passes on the root session’s title, and reads nothing at the end', async () => {
    // #given
    const {run, onSessionTitle} = titled({sessionTitle: 'stored title'})

    // #when
    await finish(run, frames.renamed('Fix the login bug'))

    // #then
    expect(succeeded(run)).toBe(true)
    expect(onSessionTitle).toHaveBeenCalledExactlyOnceWith('Fix the login bug')
    expect(run.client.getSession).not.toHaveBeenCalled()
  })

  it('ignores the title of a child session, owned or not', async () => {
    // #given
    const {run, onSessionTitle} = titled()
    await vi.advanceTimersByTimeAsync(10)
    run.coordinator.addOwnedSession(CHILD)

    // #when
    await finish(run, frames.renamed('subagent title', CHILD), frames.renamed('stranger title', 'ses_elsewhere'))

    // #then
    expect(succeeded(run)).toBe(true)
    expect(onSessionTitle).not.toHaveBeenCalled()
  })

  it('completes the run when the caller throws on a title', async () => {
    // #given
    const onSessionTitle = vi.fn(() => {
      throw new Error('boom')
    })
    const run = startRun({onSessionTitle})

    // #when
    await finish(run, frames.renamed('Fix the login bug'))

    // #then
    expect(succeeded(run)).toBe(true)
  })
})

describe('runOpenCodeCoreV2: the session title read when the run ends', () => {
  it('reads the session once, with a bound, when the stream carried no title', async () => {
    // #given
    const {run, onSessionTitle} = titled({sessionTitle: 'Fix the login bug'})

    // #when
    await finish(run)

    // #then
    expect(succeeded(run)).toBe(true)
    expect(run.client.getSession).toHaveBeenCalledExactlyOnceWith({
      sessionId: ROOT,
      signal: expect.any(AbortSignal) as AbortSignal,
    })
    expect(onSessionTitle).toHaveBeenCalledExactlyOnceWith('Fix the login bug')
  })

  it('reads it after a failed run too', async () => {
    // #given
    const {run, onSessionTitle} = titled({sessionTitle: 'Fix the login bug'})
    await vi.advanceTimersByTimeAsync(10)

    // #when
    run.emit(frames.started(), frames.failed())
    await vi.advanceTimersByTimeAsync(60_000)

    // #then
    expect(run.outcome()?.ok).toBe(false)
    expect(onSessionTitle).toHaveBeenCalledExactlyOnceWith('Fix the login bug')
  })

  it.each([
    ['the untitled placeholder', PLACEHOLDER],
    ['no title', null],
  ])('treats %s as no title', async (_label, sessionTitle) => {
    // #given
    const {run, onSessionTitle} = titled({sessionTitle})

    // #when
    await finish(run)

    // #then
    expect(run.client.getSession).toHaveBeenCalledOnce()
    expect(onSessionTitle).not.toHaveBeenCalled()
  })

  it('treats a placeholder on the stream as no title either', async () => {
    // #given
    const {run, onSessionTitle} = titled({sessionTitle: 'Fix the login bug'})

    // #when
    await finish(run, frames.renamed(PLACEHOLDER))

    // #then — the read still happens and supplies the real one
    expect(onSessionTitle).toHaveBeenCalledExactlyOnceWith('Fix the login bug')
  })

  it.each([
    ['an error result', async () => err({kind: 'http', status: 500} as const)],
    [
      'a thrown error',
      async () => {
        throw new Error('socket hang up')
      },
    ],
  ])('completes the run when the read ends in %s', async (_label, read) => {
    // #given
    const {run, onSessionTitle} = titled()
    vi.mocked(run.client.getSession).mockImplementation(read)

    // #when
    await finish(run)

    // #then
    expect(succeeded(run)).toBe(true)
    expect(onSessionTitle).not.toHaveBeenCalled()
  })

  it('waits for the read, since the server stops once the run returns', async () => {
    // #given — a read that answers after the turn is over
    const {run, onSessionTitle} = titled()
    let answer: (() => void) | undefined
    vi.mocked(run.client.getSession).mockImplementation(
      async () =>
        new Promise(resolve => {
          answer = () => resolve(ok({id: ROOT, parentId: null, directory: null, outcome: null, title: 'late title'}))
        }),
    )

    // #when
    await finish(run)

    // #then
    expect(succeeded(run)).toBe(false)
    answer?.()
    await vi.advanceTimersByTimeAsync(0)
    expect(succeeded(run)).toBe(true)
    expect(onSessionTitle).toHaveBeenCalledExactlyOnceWith('late title')
  })

  it('reads nothing for a caller that takes no title', async () => {
    // #given
    const run = startRun({sessionTitle: 'Fix the login bug'})

    // #when
    await finish(run)

    // #then
    expect(succeeded(run)).toBe(true)
    expect(run.client.getSession).not.toHaveBeenCalled()
  })
})
