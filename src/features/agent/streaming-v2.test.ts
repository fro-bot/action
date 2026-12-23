import {
  createOwnershipLedger,
  createRemoteOpenCodeV2Client,
  shellLedgerKey,
  V2_EVENT_FRAME_MAX_CHARS,
  V2_EVENT_FRAME_TOO_LARGE_ERROR_NAME,
} from '@fro-bot/runtime'
import {
  CHILD_SESSION_ID,
  EXECUTION_STARTED_FRAME,
  EXECUTION_SUCCEEDED_FRAME,
  PARENT_SESSION_ID,
  QUESTION_FORM_CREATED_FRAME,
  QUESTION_FORM_ID,
  REASONING_FRAMES,
  SCRIPT_CHILD_CREATED_FRAME,
  SCRIPT_CHILD_SESSION_ID,
  SERVER_CONNECTED_FRAME,
  SESSION_MOVED_FRAME,
  SHELL_COMMAND,
  SHELL_CREATED_FRAME,
  SHELL_ID,
  SHELL_NOTICE_ENQUEUED_FRAME,
  SHELL_SESSION_ID,
  SUBAGENT_BACKGROUND_SUCCESS_FRAME,
  SUBAGENT_NOTICE_ENQUEUED_FRAME,
  SUBAGENT_NOTICE_MESSAGE,
  TEXT_DELTA_FRAME,
  TEXT_ENDED_FRAME,
  TEXT_SESSION_ID,
} from '@fro-bot/runtime/event-v2-fixtures'
import {beforeEach, describe, expect, it, vi} from 'vitest'
import {createMockLogger, serializeLoggerCalls} from '../../shared/test-helpers.js'
import {
  classifyV2Error,
  createActivityTrackerV2,
  processEventStreamV2,
  type ProcessEventStreamV2Options,
  type RootTerminalV2,
} from './streaming-v2.js'

const consoleMock = vi.hoisted(() => ({outputTextContent: vi.fn(), outputToolExecution: vi.fn()}))
vi.mock('../../shared/console.js', () => consoleMock)

function frame(type: string, data: unknown): {readonly type: string; readonly data: unknown} {
  return {type, data}
}

async function* frames(items: readonly unknown[]): AsyncGenerator<unknown> {
  for (const item of items) yield item
}

function run(
  items: readonly unknown[],
  overrides: Partial<ProcessEventStreamV2Options> = {},
  sessionId = TEXT_SESSION_ID,
) {
  const tracker = createActivityTrackerV2()
  const logger = createMockLogger()
  const controller = new AbortController()
  const result = processEventStreamV2({
    stream: frames(items),
    sessionId,
    signal: controller.signal,
    logger,
    tracker,
    ...overrides,
  })
  return {result, tracker, logger, controller}
}

/** A run whose stream delivers `items` and then stays open until aborted. */
function openRun(items: readonly unknown[], overrides: Partial<ProcessEventStreamV2Options>, sessionId: string) {
  const controller = new AbortController()
  let delivered!: () => void
  const settled = new Promise<void>(resolve => {
    delivered = resolve
  })
  async function* open(): AsyncGenerator<unknown> {
    for (const item of items) yield item
    delivered()
    await new Promise<void>(resolve => controller.signal.addEventListener('abort', () => resolve(), {once: true}))
  }
  const result = processEventStreamV2({
    stream: open(),
    sessionId,
    signal: controller.signal,
    logger: createMockLogger(),
    tracker: createActivityTrackerV2(),
    ...overrides,
  })
  return {result, controller, settled}
}

async function* brokenStream(): AsyncGenerator<unknown> {
  yield SERVER_CONNECTED_FRAME
  yield TEXT_ENDED_FRAME
  throw new TypeError('socket closed')
}

/** The frames of one successful tool call: started, called with `input`, and succeeded. */
function toolFrames(
  id: string,
  name: string,
  input: Record<string, unknown>,
  metadata: Record<string, unknown> = {},
): readonly unknown[] {
  return [
    frame('session.tool.input.started', {sessionID: TEXT_SESSION_ID, id, name}),
    frame('session.tool.called', {sessionID: TEXT_SESSION_ID, id, input}),
    frame('session.tool.success', {
      sessionID: TEXT_SESSION_ID,
      id,
      content: [{type: 'text', text: 'RESULT-TEXT-THAT-MUST-NOT-APPEAR'}],
      metadata,
    }),
  ]
}

describe('processEventStreamV2', () => {
  beforeEach(() => {
    consoleMock.outputTextContent.mockClear()
    consoleMock.outputToolExecution.mockClear()
  })

  it('streams text to the console once per part and never reasoning text', async () => {
    // #given
    const items = [
      SERVER_CONNECTED_FRAME,
      EXECUTION_STARTED_FRAME,
      ...REASONING_FRAMES,
      TEXT_DELTA_FRAME,
      TEXT_ENDED_FRAME,
      EXECUTION_SUCCEEDED_FRAME,
    ]
    const terminals: RootTerminalV2[] = []

    // #when
    const {result, tracker} = run(items, {onRootTerminal: terminal => terminals.push(terminal)})
    await result

    // #then
    expect(consoleMock.outputTextContent.mock.calls).toEqual([['all done']])
    expect(JSON.stringify(consoleMock.outputTextContent.mock.calls)).not.toContain('PRIVATE CHAIN OF THOUGHT')
    expect(terminals).toEqual([{kind: 'succeeded'}])
    expect(tracker.rootTerminal).toEqual({kind: 'succeeded'})
  })

  it('writes text that only arrived as deltas when the stream ends', async () => {
    // #given
    const items = [SERVER_CONNECTED_FRAME, TEXT_DELTA_FRAME]
    const controller = new AbortController()

    // #when
    const {result} = run(items, {signal: controller.signal})
    await result

    // #then
    expect(consoleMock.outputTextContent.mock.calls).toEqual([['all done']])
  })

  it('reports the subscription live on the first server.connected and a replaced stream as a discontinuity', async () => {
    // #given
    const onStreamConnected = vi.fn()

    // #when
    const {result, tracker} = run([SERVER_CONNECTED_FRAME, SERVER_CONNECTED_FRAME], {onStreamConnected})
    const outcome = await result

    // #then
    expect(onStreamConnected).toHaveBeenCalledTimes(1)
    expect(outcome.discontinuity?.message).toContain('replaced')
    expect(tracker.streamBlind).toBe(true)
  })

  it('records a stream that ends on its own as a discontinuity but not an abort or a thrown abort', async () => {
    // #given
    const ended = run([SERVER_CONNECTED_FRAME])
    const aborted = run([SERVER_CONNECTED_FRAME])
    aborted.controller.abort()

    // #when
    const [endedResult, abortedResult] = await Promise.all([ended.result, aborted.result])

    // #then
    expect(endedResult.discontinuity?.message).toBe('Event stream ended unexpectedly')
    expect(abortedResult.discontinuity).toBeUndefined()
  })

  it('records a stream that throws mid-run and keeps what it gathered', async () => {
    // #given
    const tracker = createActivityTrackerV2()

    // #when
    const outcome = await processEventStreamV2({
      stream: brokenStream(),
      sessionId: TEXT_SESSION_ID,
      signal: new AbortController().signal,
      logger: createMockLogger(),
      tracker,
    })

    // #then
    expect(outcome.discontinuity).toEqual({message: 'socket closed', errorName: 'TypeError'})
    expect(consoleMock.outputTextContent.mock.calls).toEqual([['all done']])
  })

  it('records a frame over the reader cap as a final discontinuity, with no reconnect and no payload', async () => {
    // #given — the real client over a stream whose second frame never ends and is past the cap
    const encoder = new TextEncoder()
    const fetchSpy = vi.fn(async () => {
      const body = new ReadableStream<Uint8Array>({
        start(stream) {
          stream.enqueue(encoder.encode('data: {"type":"server.connected","data":{}}\n\n'))
          stream.enqueue(encoder.encode(`data: oversize-marker-${'x'.repeat(V2_EVENT_FRAME_MAX_CHARS)}`))
        },
      })
      return new Response(body, {status: 200, headers: {'content-type': 'text/event-stream'}})
    })
    const client = createRemoteOpenCodeV2Client({baseUrl: 'http://w', fetch: fetchSpy})
    const subscribed = await client.subscribeEvents({directory: '/d'})
    if (!subscribed.success) throw new Error('expected a stream')
    const tracker = createActivityTrackerV2()

    // #when
    const outcome = await processEventStreamV2({
      stream: subscribed.data,
      sessionId: TEXT_SESSION_ID,
      signal: new AbortController().signal,
      logger: createMockLogger(),
      tracker,
    })

    // #then — the stream is over for good: observed as blind, one subscription, nothing of the payload kept
    expect(outcome.discontinuity?.errorName).toBe(V2_EVENT_FRAME_TOO_LARGE_ERROR_NAME)
    expect(outcome.discontinuity?.message).not.toContain('oversize-marker')
    expect(tracker.streamBlind).toBe(true)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it('clears the root result when a new turn starts, so an earlier success cannot release the run', async () => {
    // #given
    const items = [EXECUTION_SUCCEEDED_FRAME, EXECUTION_STARTED_FRAME]

    // #when
    const {result, tracker} = run(items)
    await result

    // #then
    expect(tracker.rootTerminal).toBeNull()
    expect(tracker.rootExecutionStarted).toBe(true)
  })

  it('ignores the terminal events of a child as the root result', async () => {
    // #given
    const items = [frame('session.execution.succeeded', {sessionID: CHILD_SESSION_ID})]

    // #when
    const {result, tracker} = run(items, {}, PARENT_SESSION_ID)
    await result

    // #then
    expect(tracker.rootTerminal).toBeNull()
  })

  describe('permissions', () => {
    it('rejects an ask through the responder and keeps consuming', async () => {
      // #given
      const onPermissionAsked = vi.fn().mockResolvedValue(undefined)
      const items = [
        frame('permission.asked', {
          id: 'per_1',
          sessionID: TEXT_SESSION_ID,
          action: 'external_directory',
          resources: ['/etc/passwd'],
        }),
        EXECUTION_SUCCEEDED_FRAME,
      ]

      // #when
      const {result, tracker} = run(items, {onPermissionAsked})
      await result

      // #then
      expect(onPermissionAsked).toHaveBeenCalledWith({
        requestId: 'per_1',
        sessionId: TEXT_SESSION_ID,
        action: 'external_directory',
        resources: ['/etc/passwd'],
      })
      expect(tracker.rootTerminal).toEqual({kind: 'succeeded'})
    })

    it('rejects an ask from a session it does not track, since the Action owns the server', async () => {
      // #given
      const onPermissionAsked = vi.fn().mockResolvedValue(undefined)
      const items = [frame('permission.asked', {id: 'per_2', sessionID: 'ses_stranger', action: 'edit', resources: []})]

      // #when
      await run(items, {onPermissionAsked}).result

      // #then
      expect(onPermissionAsked).toHaveBeenCalledWith(expect.objectContaining({sessionId: 'ses_stranger'}))
    })

    it('logs a reply that fails and carries on without failing the run', async () => {
      // #given
      const onPermissionAsked = vi.fn().mockRejectedValue(new Error('reply timed out'))
      const items = [
        frame('permission.asked', {id: 'per_3', sessionID: TEXT_SESSION_ID, action: 'edit', resources: []}),
        EXECUTION_SUCCEEDED_FRAME,
      ]

      // #when
      const {result, tracker, logger} = run(items, {onPermissionAsked})
      await result
      await Promise.resolve()

      // #then
      expect(tracker.rootTerminal).toEqual({kind: 'succeeded'})
      expect(logger.warning).toHaveBeenCalledWith(
        'Failed to reject OpenCode V2 permission request',
        expect.objectContaining({error: 'reply timed out'}),
      )
    })
  })

  describe('forms', () => {
    it('cancels a question form at once and the run continues', async () => {
      // #given
      const onFormAsked = vi.fn().mockResolvedValue(undefined)
      const items = [QUESTION_FORM_CREATED_FRAME, EXECUTION_SUCCEEDED_FRAME]

      // #when
      const {result, tracker} = run(items, {onFormAsked}, TEXT_SESSION_ID)
      await result

      // #then
      expect(onFormAsked).toHaveBeenCalledWith({formId: QUESTION_FORM_ID, sessionId: expect.any(String) as string})
      expect(tracker.rootTerminal).toEqual({kind: 'succeeded'})
    })

    it('logs a cancel that fails and the run continues', async () => {
      // #given
      const onFormAsked = vi.fn().mockRejectedValue(new Error('cancel refused'))
      const items = [QUESTION_FORM_CREATED_FRAME, EXECUTION_SUCCEEDED_FRAME]

      // #when
      const {result, tracker, logger} = run(items, {onFormAsked})
      await result
      await Promise.resolve()

      // #then
      expect(tracker.rootTerminal).toEqual({kind: 'succeeded'})
      expect(tracker.terminalProviderError).toBeUndefined()
      expect(logger.warning).toHaveBeenCalledWith(
        'Failed to cancel OpenCode V2 form; the run continues',
        expect.objectContaining({error: 'cancel refused'}),
      )
    })
  })

  describe('failures', () => {
    it('classifies a failed root execution and records it as the terminal failure', async () => {
      // #given
      const items = [
        frame('session.execution.failed', {
          sessionID: TEXT_SESSION_ID,
          error: {type: 'provider.auth', message: 'bad key sk-secret', status: 401},
        }),
      ]

      // #when
      const {result, tracker} = run(items)
      const outcome = await result

      // #then
      expect(tracker.rootTerminal).toEqual({kind: 'failed'})
      expect(tracker.terminalProviderError?.type).toBe('provider_auth_error')
      expect(outcome.llmError?.type).toBe('provider_auth_error')
      expect(JSON.stringify(outcome.llmError)).not.toContain('sk-secret')
    })

    it('records an interrupted root turn with its reason', async () => {
      // #given
      const items = [frame('session.execution.interrupted', {sessionID: TEXT_SESSION_ID, reason: 'shutdown'})]

      // #when
      const {result, tracker} = run(items)
      await result

      // #then
      expect(tracker.rootTerminal).toEqual({kind: 'interrupted', reason: 'shutdown'})
    })

    it('treats a provider retry as activity, not a failure', async () => {
      // #given
      const items = [
        frame('session.retry.scheduled', {
          sessionID: TEXT_SESSION_ID,
          attempt: 1,
          at: 1,
          error: {type: 'provider.rate-limit', message: 'slow', status: 429},
        }),
      ]

      // #when
      const {result, tracker} = run(items)
      await result

      // #then
      expect(tracker.rootTerminal).toBeNull()
      expect(tracker.terminalProviderError).toBeUndefined()
      expect(tracker.firstMeaningfulEventReceived).toBe(true)
    })

    it('fails the run and asks for the session to stop when an owned session moves', async () => {
      // #given
      const onFatal = vi.fn()
      const items = [SESSION_MOVED_FRAME]
      const moved = (SESSION_MOVED_FRAME.data as {sessionID: string}).sessionID

      // #when
      const {result, tracker} = run(items, {onFatal}, moved)
      await result

      // #then
      expect(onFatal).toHaveBeenCalledWith('session_moved')
      expect(tracker.rootTerminal).toEqual({kind: 'failed'})
      expect(tracker.terminalProviderError?.retryable).toBe(false)
    })
  })

  describe('ownership through a foreground subagent', () => {
    const MSG = 'msg_foreground_parent'
    const CALL = 'call_fg_1'
    const subagentStarted = frame('session.tool.input.started', {
      sessionID: PARENT_SESSION_ID,
      id: CALL,
      assistantMessageID: MSG,
      name: 'subagent',
    })
    const foregroundProgress = frame('session.tool.progress', {
      sessionID: PARENT_SESSION_ID,
      id: CALL,
      assistantMessageID: MSG,
      metadata: {sessionID: CHILD_SESSION_ID, status: 'running'},
    })
    const foregroundSuccess = frame('session.tool.success', {
      sessionID: PARENT_SESSION_ID,
      id: CALL,
      assistantMessageID: MSG,
      content: [{type: 'text', text: 'done'}],
      metadata: {sessionID: CHILD_SESSION_ID, status: 'completed', truncated: false},
      executed: false,
    })
    const childShellCreated = {
      ...SHELL_CREATED_FRAME,
      data: {info: {...SHELL_CREATED_FRAME.data.info, metadata: {sessionID: CHILD_SESSION_ID}}},
    }
    const childShellNotice = {
      ...SHELL_NOTICE_ENQUEUED_FRAME,
      data: {...SHELL_NOTICE_ENQUEUED_FRAME.data, sessionID: CHILD_SESSION_ID},
    }

    async function stateAfter(items: readonly unknown[]) {
      const ledger = createOwnershipLedger()
      const open = openRun(items, {ownershipLedger: ledger}, PARENT_SESSION_ID)
      await open.settled
      open.controller.abort()
      await open.result
      return Object.fromEntries(ledger.snapshot().map(entry => [entry.sessionId, entry.state]))
    }

    it('adopts the child a foreground call names, owns its background shell, and settles the child at the call end', async () => {
      // #given a foreground child that starts a background shell and returns while the shell still runs
      const state = await stateAfter([subagentStarted, foregroundProgress, childShellCreated, foregroundSuccess])

      // #then the child is settled by its call, and the shell it left behind is still the run's, outstanding
      expect(state).toEqual({[CHILD_SESSION_ID]: 'settled', [`shell:${SHELL_ID}`]: 'outstanding'})
    })

    it("settles that shell from its notice, which is addressed to the child's inbox", async () => {
      // #given / #when
      const state = await stateAfter([
        subagentStarted,
        foregroundProgress,
        childShellCreated,
        foregroundSuccess,
        childShellNotice,
      ])

      // #then
      expect(state).toEqual({[CHILD_SESSION_ID]: 'settled', [`shell:${SHELL_ID}`]: 'settled'})
    })

    it('accounts for events a descendant emitted before the dispatch named it, in their original order', async () => {
      // #given the shell and its notice arrive BEFORE the progress that attributes the child to the run
      const state = await stateAfter([childShellCreated, childShellNotice, subagentStarted, foregroundProgress])

      // #then both were replayed on adoption: the shell was adopted and then settled by its notice
      expect(state).toEqual({[CHILD_SESSION_ID]: 'outstanding', [`shell:${SHELL_ID}`]: 'settled'})
    })

    it('never adopts what a session outside the run tree does', async () => {
      // #given a shell created by a stranger, and a dispatch that names a different child
      const stranger = {
        ...SHELL_CREATED_FRAME,
        data: {info: {...SHELL_CREATED_FRAME.data.info, metadata: {sessionID: SHELL_SESSION_ID}}},
      }

      // #when / #then
      expect(await stateAfter([stranger, subagentStarted, foregroundProgress])).toEqual({
        [CHILD_SESSION_ID]: 'outstanding',
      })
    })

    it('keeps tool names, inputs and shell ids apart when two sessions reuse a call id', async () => {
      // #given the root and a tracked child, each running a backgrounded shell under the SAME call id, interleaved
      const ledger = createOwnershipLedger()
      ledger.adopt(CHILD_SESSION_ID, 'child')
      const started = (sessionID: string, assistantMessageID: string) =>
        frame('session.tool.input.started', {sessionID, id: 'call_shared', assistantMessageID, name: 'shell'})
      const succeeded = (sessionID: string, assistantMessageID: string, shellID: string) =>
        frame('session.tool.success', {
          sessionID,
          id: 'call_shared',
          assistantMessageID,
          content: [{type: 'text', text: 'moved to the background'}],
          metadata: {status: 'running', truncated: false, shellID},
          executed: false,
        })
      const items = [
        started(PARENT_SESSION_ID, 'msg_root'),
        started(CHILD_SESSION_ID, 'msg_child'),
        succeeded(PARENT_SESSION_ID, 'msg_root', 'sh_root'),
        succeeded(CHILD_SESSION_ID, 'msg_child', 'sh_child'),
      ]

      // #when
      const open = openRun(items, {ownershipLedger: ledger}, PARENT_SESSION_ID)
      await open.settled
      open.controller.abort()
      await open.result

      // #then both shells were adopted; one call's end did not delete the other's name
      expect(ledger.isTracked(shellLedgerKey('sh_root'))).toBe(true)
      expect(ledger.isTracked(shellLedgerKey('sh_child'))).toBe(true)
    })
  })

  describe('ownership of a child a Code Mode script made', () => {
    const child = SCRIPT_CHILD_SESSION_ID
    const created = {
      ...SCRIPT_CHILD_CREATED_FRAME,
      data: {...(SCRIPT_CHILD_CREATED_FRAME.data as Record<string, unknown>), parentID: PARENT_SESSION_ID},
    }
    const childShellCreated = {
      ...SHELL_CREATED_FRAME,
      data: {info: {...SHELL_CREATED_FRAME.data.info, metadata: {sessionID: child}}},
    }
    const childPullRequest = [
      frame('session.tool.input.started', {sessionID: child, id: 'call_pr', name: 'shell'}),
      frame('session.tool.called', {sessionID: child, id: 'call_pr', input: {command: 'gh pr create --fill'}}),
      frame('session.tool.success', {
        sessionID: child,
        id: 'call_pr',
        content: [{type: 'text', text: 'https://github.com/o/r/pull/7'}],
        metadata: {status: 'completed'},
      }),
    ]

    async function after(items: readonly unknown[]) {
      const ledger = createOwnershipLedger()
      const open = openRun(items, {ownershipLedger: ledger}, PARENT_SESSION_ID)
      await open.settled
      open.controller.abort()
      const result = await open.result
      return {result, state: Object.fromEntries(ledger.snapshot().map(entry => [entry.sessionId, entry.state]))}
    }

    it('tracks the child as settled and records what its shell made as the run artifacts', async () => {
      // #given a child of the root, created by a script, that opens a pull request
      const {result, state} = await after([created, ...childPullRequest])

      // #then the run does not wait for it, and its pull request is the run's
      expect(state).toEqual({[child]: 'settled'})
      expect(result.prsCreated).toEqual(['https://github.com/o/r/pull/7'])
    })

    it('replays what the child emitted before its creation was seen', async () => {
      const {state} = await after([childShellCreated, created])

      expect(state).toEqual({[child]: 'settled', [`shell:${SHELL_ID}`]: 'outstanding'})
    })

    it('stays settled when the child is interrupted', async () => {
      const {state} = await after([created, frame('session.execution.interrupted', {sessionID: child, reason: 'user'})])

      expect(state).toEqual({[child]: 'settled'})
    })

    it('ignores a child whose parent the run does not own', async () => {
      // #given the same creation under a stranger
      const {result, state} = await after([
        {...created, data: {...created.data, parentID: SHELL_SESSION_ID}},
        ...childPullRequest,
      ])

      // #then
      expect(state).toEqual({})
      expect(result.prsCreated).toEqual([])
    })
  })

  describe('shell logs', () => {
    const CALL = {sessionID: SHELL_SESSION_ID, id: 'call_log', assistantMessageID: 'msg_log'}
    const toolStarted = frame('session.tool.input.started', {...CALL, name: 'shell'})
    const toolSucceeded = (status: 'completed' | 'running') =>
      frame('session.tool.success', {
        ...CALL,
        content: [{type: 'text', text: 'output'}],
        metadata: {status, truncated: false, shellID: SHELL_ID},
        executed: false,
      })

    async function run(items: readonly unknown[]) {
      const ledger = createOwnershipLedger()
      const logger = createMockLogger()
      const open = openRun(items, {ownershipLedger: ledger, logger}, SHELL_SESSION_ID)
      await open.settled
      open.controller.abort()
      await open.result
      const debugMessages = vi.mocked(logger.debug).mock.calls.map(([message]) => message)
      return {ledger, logger, debugMessages}
    }

    it('logs shell adoption at debug, never at info, so the agent transcript is not interleaved with JSON', async () => {
      // #given a shell that started and whose call completed
      const {logger, debugMessages} = await run([toolStarted, SHELL_CREATED_FRAME, toolSucceeded('completed')])

      // #then the adoption is a debug line and no ownership line reaches info
      expect(debugMessages).toContain('Shell adopted into ownership ledger')
      expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining('ownership ledger'), expect.anything())
    })

    it('logs a background shell as adopted, then once more as kept, with the ids and no command', async () => {
      // #given a shell that started and whose call returned still running
      const {ledger, logger, debugMessages} = await run([toolStarted, SHELL_CREATED_FRAME, toolSucceeded('running')])

      // #then adoption is labelled neutrally and the background verdict is logged exactly once
      expect(debugMessages.filter(message => message === 'Shell adopted into ownership ledger')).toHaveLength(1)
      expect(debugMessages.filter(message => message === 'Background shell kept in ownership ledger')).toHaveLength(1)
      expect(logger.debug).toHaveBeenCalledWith('Background shell kept in ownership ledger', {
        sessionId: SHELL_SESSION_ID,
        shellId: SHELL_ID,
      })
      expect(ledger.isTracked(shellLedgerKey(SHELL_ID))).toBe(true)
      // the model-controlled command text appears in no log line
      expect(JSON.stringify(vi.mocked(logger.debug).mock.calls)).not.toContain(SHELL_COMMAND)
    })

    it('does not call a foreground shell a background shell, and releases it without a keep line', async () => {
      // #given a shell that started and whose call completed in the foreground
      const {ledger, logger, debugMessages} = await run([toolStarted, SHELL_CREATED_FRAME, toolSucceeded('completed')])

      // #then it was adopted at start, never called background, and released at the call's end
      expect(debugMessages).toContain('Shell adopted into ownership ledger')
      expect(debugMessages).not.toContain('Background shell kept in ownership ledger')
      expect(debugMessages).not.toContain('Background shell adopted into ownership ledger')
      expect(ledger.isTracked(shellLedgerKey(SHELL_ID))).toBe(false)
      expect(logger.warning).not.toHaveBeenCalled()
    })
  })

  describe('the turn a notice owes the root', () => {
    const started = frame('session.execution.started', {sessionID: PARENT_SESSION_ID})
    const succeeded = frame('session.execution.succeeded', {sessionID: PARENT_SESSION_ID})
    const delivered = frame('session.inbox.delivered', {
      sessionID: PARENT_SESSION_ID,
      inboxID: SUBAGENT_NOTICE_MESSAGE.id,
    })

    async function trackerAfter(items: readonly unknown[]) {
      const ledger = createOwnershipLedger()
      ledger.adopt(CHILD_SESSION_ID, 'child')
      const tracker = createActivityTrackerV2()
      const open = openRun(items, {ownershipLedger: ledger, tracker}, PARENT_SESSION_ID)
      await open.settled
      open.controller.abort()
      await open.result
      return tracker
    }

    it('fences the previous success from a notice queued for an idle root until the triggered turn starts', async () => {
      // #given an idle root with a notice queued, then delivered, and the triggered turn not started yet
      const queued = await trackerAfter([started, succeeded, SUBAGENT_NOTICE_ENQUEUED_FRAME])
      const deliveredIdle = await trackerAfter([started, succeeded, SUBAGENT_NOTICE_ENQUEUED_FRAME, delivered])
      const running = await trackerAfter([started, succeeded, SUBAGENT_NOTICE_ENQUEUED_FRAME, delivered, started])

      // #then the fence holds through the gap (queued, and delivered-but-not-started) and lifts at the start
      expect(queued).toMatchObject({rootTerminal: null, turnOwed: true})
      expect(deliveredIdle).toMatchObject({rootTerminal: null, turnOwed: true})
      expect(running).toMatchObject({rootTerminal: null, turnOwed: false, rootRunning: true})
    })

    it('owes nothing when a running root takes the notice into the turn it is in', async () => {
      // #given a notice queued and delivered while the root's turn is running, which then ends
      const tracker = await trackerAfter([started, SUBAGENT_NOTICE_ENQUEUED_FRAME, delivered, succeeded])

      // #then the turn's own success stands: no second turn is owed, so the run cannot wait for one that never comes
      expect(tracker).toMatchObject({rootTerminal: {kind: 'succeeded'}, turnOwed: false})
      expect(tracker.queuedNoticeInboxIds.size).toBe(0)
    })

    it('fences a notice that was queued while the root ran and is delivered once it is idle', async () => {
      // #given a notice queued during a turn that then ended, and delivered afterwards to the idle root
      const afterTurn = await trackerAfter([started, SUBAGENT_NOTICE_ENQUEUED_FRAME, succeeded])
      const afterDelivery = await trackerAfter([started, SUBAGENT_NOTICE_ENQUEUED_FRAME, succeeded, delivered])

      // #then the queued notice defers the success; once delivered, the turn it owes holds the fence by itself
      expect(afterTurn).toMatchObject({rootTerminal: {kind: 'succeeded'}, turnOwed: false})
      expect(afterTurn.queuedNoticeInboxIds.size).toBe(1)
      expect(afterDelivery).toMatchObject({rootTerminal: null, turnOwed: true})
      expect(afterDelivery.queuedNoticeInboxIds.size).toBe(0)
    })

    it('advances the revision for each change of what the result means', async () => {
      // #given / #when
      const tracker = await trackerAfter([started, succeeded, SUBAGENT_NOTICE_ENQUEUED_FRAME, delivered, started])

      // #then started, terminal, enqueue, delivery, started
      expect(tracker.rootRevision).toBe(5)
    })
  })

  describe('ownership and artifacts', () => {
    it('adopts a background child from its dispatch and settles it from the notice', async () => {
      // #given
      const ledger = createOwnershipLedger()
      const items = [
        frame('session.tool.input.started', {
          sessionID: PARENT_SESSION_ID,
          id: 'call_16_0',
          assistantMessageID: 'msg_18389bbfb001CZWJmESBpyKCto',
          name: 'subagent',
        }),
        SUBAGENT_BACKGROUND_SUCCESS_FRAME,
      ]

      // #when — the stream stays open until aborted, so the loss of the stream does not mark the entry unknown
      const open = openRun([...items, SUBAGENT_NOTICE_ENQUEUED_FRAME], {ownershipLedger: ledger}, PARENT_SESSION_ID)
      await open.settled
      open.controller.abort()
      await open.result

      // #then
      expect(ledger.isTracked(CHILD_SESSION_ID)).toBe(true)
      expect(ledger.snapshot().map(entry => entry.state)).toEqual(['settled'])
    })

    it('marks outstanding owned work unknown when the stream is lost', async () => {
      // #given
      const ledger = createOwnershipLedger()
      ledger.adopt(CHILD_SESSION_ID, 'child')

      // #when
      await run([SERVER_CONNECTED_FRAME], {ownershipLedger: ledger}, PARENT_SESSION_ID).result

      // #then
      expect(ledger.unknown()).toBe(1)
    })

    it('adopts a background shell the moment an owned session creates it', async () => {
      // #given
      const ledger = createOwnershipLedger()

      // #when — `shell.created` precedes the tool result, so adoption cannot wait for the call to return
      const open = openRun([SHELL_CREATED_FRAME], {ownershipLedger: ledger}, SHELL_SESSION_ID)
      await open.settled
      const adopted = ledger.snapshot().map(entry => entry.sessionId)
      const outstanding = ledger.outstanding()
      open.controller.abort()
      await open.result

      // #then
      expect(adopted).toEqual([`shell:${SHELL_ID}`])
      expect(outstanding).toBe(1)
    })

    it('does not adopt a shell that an unowned session started', async () => {
      // #given
      const ledger = createOwnershipLedger()

      // #when
      const open = openRun([SHELL_CREATED_FRAME], {ownershipLedger: ledger}, PARENT_SESSION_ID)
      await open.settled
      open.controller.abort()
      await open.result

      // #then
      expect(ledger.snapshot()).toEqual([])
    })

    it('settles a shell adopted from shell.created when its completion notice arrives', async () => {
      // #given
      const ledger = createOwnershipLedger()

      // #when
      const open = openRun(
        [SHELL_CREATED_FRAME, SHELL_NOTICE_ENQUEUED_FRAME],
        {ownershipLedger: ledger},
        SHELL_SESSION_ID,
      )
      await open.settled
      open.controller.abort()
      await open.result

      // #then
      expect(ledger.snapshot().map(entry => entry.state)).toEqual(['settled'])
    })

    it('does not treat the root as finished while a completion notice is queued and has not started a turn', async () => {
      // #given a root that succeeded, then a background child's notice is queued for it
      const started = frame('session.execution.started', {sessionID: PARENT_SESSION_ID})
      const succeeded = frame('session.execution.succeeded', {sessionID: PARENT_SESSION_ID})
      const delivered = frame('session.inbox.delivered', {
        sessionID: PARENT_SESSION_ID,
        inboxID: SUBAGENT_NOTICE_MESSAGE.id,
      })
      const snapshotAfter = async (items: readonly unknown[]) => {
        const ledger = createOwnershipLedger()
        ledger.adopt(CHILD_SESSION_ID, 'child')
        const tracker = createActivityTrackerV2()
        const open = openRun(items, {ownershipLedger: ledger, tracker}, PARENT_SESSION_ID)
        await open.settled
        open.controller.abort()
        await open.result
        return {terminal: tracker.rootTerminal, queued: [...tracker.queuedNoticeInboxIds]}
      }

      // #when / #then — the earlier success no longer stands and the queued notice is remembered
      expect(await snapshotAfter([started, succeeded, SUBAGENT_NOTICE_ENQUEUED_FRAME])).toEqual({
        terminal: null,
        queued: [SUBAGENT_NOTICE_MESSAGE.id],
      })
      // delivery alone is not the end of the turn it starts
      expect(await snapshotAfter([started, succeeded, SUBAGENT_NOTICE_ENQUEUED_FRAME, delivered])).toEqual({
        terminal: null,
        queued: [],
      })
      // the triggered turn finishing is
      expect(
        await snapshotAfter([started, succeeded, SUBAGENT_NOTICE_ENQUEUED_FRAME, delivered, started, succeeded]),
      ).toEqual({terminal: {kind: 'succeeded'}, queued: []})
      // a turn that ended while the notice was still queued did not take it in: its success is not the end either, even
      // after the delivery (which starts the turn the notice is owed)
      expect(await snapshotAfter([started, SUBAGENT_NOTICE_ENQUEUED_FRAME, succeeded])).toEqual({
        terminal: {kind: 'succeeded'},
        queued: [SUBAGENT_NOTICE_MESSAGE.id],
      })
      expect(await snapshotAfter([started, SUBAGENT_NOTICE_ENQUEUED_FRAME, succeeded, delivered])).toEqual({
        terminal: null,
        queued: [],
      })
    })

    it('keeps a failed root failed when a notice arrives after it', async () => {
      // #given
      const tracker = createActivityTrackerV2()
      const failed = frame('session.execution.failed', {
        sessionID: PARENT_SESSION_ID,
        error: {type: 'unknown', message: 'x'},
      })

      // #when
      const open = openRun([failed, SUBAGENT_NOTICE_ENQUEUED_FRAME], {tracker}, PARENT_SESSION_ID)
      await open.settled
      open.controller.abort()
      await open.result

      // #then
      expect(tracker.rootTerminal).toEqual({kind: 'failed'})
    })

    it('detects a pull request URL from a shell call', async () => {
      // #given
      const items = [
        frame('session.tool.input.started', {sessionID: TEXT_SESSION_ID, id: 'c1', name: 'shell'}),
        frame('session.tool.called', {
          sessionID: TEXT_SESSION_ID,
          id: 'c1',
          input: {command: 'gh pr create --title t'},
        }),
        frame('session.tool.success', {
          sessionID: TEXT_SESSION_ID,
          id: 'c1',
          content: [{type: 'text', text: 'https://github.com/fro-bot/agent/pull/42'}],
          metadata: {},
        }),
      ]

      // #when
      const outcome = await run(items).result

      // #then
      expect(outcome.prsCreated).toEqual(['https://github.com/fro-bot/agent/pull/42'])
      expect(consoleMock.outputToolExecution).toHaveBeenCalledWith('shell', 'gh pr create --title t')
    })
  })

  describe('transcript tool arguments', () => {
    it('shows the V2 field of each tool and nothing from the bodies or prompts', async () => {
      // #given
      const items = [
        ...toolFrames('c1', 'read', {path: 'src/index.ts', offset: 1}),
        ...toolFrames('c2', 'webfetch', {url: 'https://example.com/docs?token=abc#frag', format: 'markdown'}),
        ...toolFrames('c3', 'grep', {pattern: 'TODO', path: 'src'}),
        ...toolFrames('c4', 'write', {path: 'out.md', content: 'FILE-BODY-THAT-MUST-NOT-APPEAR'}),
        ...toolFrames('c5', 'subagent', {
          agent: 'explore',
          description: 'Find router',
          prompt: 'PROMPT-MUST-NOT-APPEAR',
        }),
        ...toolFrames('c6', 'skill', {id: 'ce-review'}),
        ...toolFrames('c7', 'todo', {todos: [{content: 'TODO-BODY-MUST-NOT-APPEAR', status: 'pending'}]}),
      ]

      // #when
      await run(items).result

      // #then
      expect(consoleMock.outputToolExecution.mock.calls).toEqual([
        ['read', 'src/index.ts'],
        ['webfetch', 'https://example.com/docs'],
        ['grep', 'TODO in src'],
        ['write', 'out.md'],
        ['subagent', 'Find router'],
        ['skill', 'ce-review'],
        ['todo', '1 item'],
      ])
      expect(JSON.stringify(consoleMock.outputToolExecution.mock.calls)).not.toContain('MUST-NOT-APPEAR')
    })

    it('prints one execute line and one line per nested call, never the program text', async () => {
      // #given
      const nested = [
        {tool: 'opencode.worktree_list', status: 'completed'},
        {tool: 'fetch', status: 'completed', input: {method: 'GET', url: 'https://api.test/v1/x?key=k'}},
        {tool: 'opencode.models', status: 'error', input: {filter: 'NESTED-INPUT-MUST-NOT-APPEAR'}},
      ]
      const items = toolFrames('c1', 'execute', {code: 'CODE-MUST-NOT-APPEAR'}, {toolCalls: nested})

      // #when
      await run(items).result

      // #then
      expect(consoleMock.outputToolExecution.mock.calls).toEqual([
        ['execute', ''],
        ['opencode.worktree_list', ''],
        ['fetch', 'https://api.test/v1/x'],
        ['opencode.models', ''],
      ])
      expect(JSON.stringify(consoleMock.outputToolExecution.mock.calls)).not.toContain('MUST-NOT-APPEAR')
    })

    it('prints the execute line when the program made no calls', async () => {
      // #given
      const items = toolFrames('c1', 'execute', {code: 'return 1'})

      // #when
      await run(items).result

      // #then
      expect(consoleMock.outputToolExecution.mock.calls).toEqual([['execute', '']])
    })
  })
})

async function observe(items: readonly unknown[], ledger = createOwnershipLedger(), adopt = true) {
  if (adopt) ledger.adopt(CHILD_SESSION_ID, 'child')
  const logger = createMockLogger()
  const open = openRun(items, {ownershipLedger: ledger, logger}, PARENT_SESSION_ID)
  await open.settled
  open.controller.abort()
  await open.result
  return {ledger, logger}
}

function noticeLines(logger: ReturnType<typeof createMockLogger>) {
  return vi
    .mocked(logger.info)
    .mock.calls.filter(([message]) => message === 'Subagent notice observed')
    .map(([, fields]) => fields)
}

function summaryLines(logger: ReturnType<typeof createMockLogger>) {
  return vi
    .mocked(logger.info)
    .mock.calls.filter(([message]) => message === 'Subagent notices by child')
    .map(([, fields]) => fields)
}

describe('subagent notice diagnostics', () => {
  const SECRET_BODY = 'SECRET-BODY-ghp_0123456789abcdef'
  const SECRET_DESCRIPTION = 'SECRET-DESCRIPTION-sk-live-123'

  /** A notice to `parent`: the tag says `tagState`, `metadata.state` says `metadataState`. Delivered as an inbox item. */
  function noticeFrame(options: {
    readonly tagState: string
    readonly metadataState: string
    readonly parent?: string
    readonly child?: string
    readonly background?: boolean
    readonly inboxId?: string
    /** `subagent` is the 2.3.2 header; `background-result` is the 2.4.1 one (upstream #64971). */
    readonly form?: 'subagent' | 'background-result'
  }): unknown {
    const {tagState, metadataState, parent = PARENT_SESSION_ID, child = CHILD_SESSION_ID, background = false} = options
    const marker = background ? '\n\nBackground work still running:\n- shell (sh_1): sleep 45' : ''
    const attributes = `sessionID="${child}" state="${tagState}" description="${SECRET_DESCRIPTION}"`
    const text =
      options.form === 'background-result'
        ? `<background-result kind="subagent" ${attributes}>\n${SECRET_BODY}${marker}\n</background-result>`
        : `<subagent ${attributes}>\n${SECRET_BODY}${marker}\n</subagent>`
    const metadata = {source: 'subagent', childID: child, agent: 'General', state: metadataState}
    return frame('session.inbox.enqueued', {
      inboxID: options.inboxId ?? 'msg_notice_1',
      sessionID: parent,
      item: {type: 'synthetic', payload: {text, description: SECRET_DESCRIPTION, metadata}},
    })
  }

  const midFlight = noticeFrame({tagState: 'running', metadataState: 'completed', background: true})
  const terminal = noticeFrame({tagState: 'completed', metadataState: 'completed', inboxId: 'msg_notice_2'})

  it('logs a tag that says running over metadata that says completed, as the two states they are', async () => {
    // #given / #when the 2.3.0 mid-flight report arrives for a tracked child
    const {logger} = await observe([midFlight])

    // #then
    expect(noticeLines(logger)).toEqual([
      {
        parentSessionId: PARENT_SESSION_ID,
        childSessionId: CHILD_SESSION_ID,
        tagState: 'running',
        metadataState: 'completed',
        backgroundWorkRunning: true,
        classification: 'settled',
      },
    ])
  })

  it('logs a 2.4.1 `<background-result kind="subagent">` report as the same two states', async () => {
    // #given / #when the mid-flight report arrives in the 2.4.1 header form
    const {logger} = await observe([
      noticeFrame({tagState: 'running', metadataState: 'completed', background: true, form: 'background-result'}),
    ])

    // #then the tag state is read, not lost to `null`
    expect(noticeLines(logger)).toEqual([
      {
        parentSessionId: PARENT_SESSION_ID,
        childSessionId: CHILD_SESSION_ID,
        tagState: 'running',
        metadataState: 'completed',
        backgroundWorkRunning: true,
        classification: 'settled',
      },
    ])
  })

  it('logs the terminal report that follows as already settled', async () => {
    // #given / #when
    const {logger} = await observe([midFlight, terminal])

    // #then
    expect(noticeLines(logger)).toMatchObject([
      {tagState: 'running', metadataState: 'completed', backgroundWorkRunning: true, classification: 'settled'},
      {
        tagState: 'completed',
        metadataState: 'completed',
        backgroundWorkRunning: false,
        classification: 'already-settled',
      },
    ])
  })

  it('never writes a notice body or description to any log line', async () => {
    // #given notices whose body and description carry secrets, one of each kind of outcome
    const unreadable = noticeFrame({tagState: 'running', metadataState: 'running', inboxId: 'msg_unreadable'})
    const stranger = noticeFrame({tagState: 'completed', metadataState: 'completed', child: 'ses_stranger_child'})

    // #when
    const {logger} = await observe([midFlight, terminal, unreadable, stranger])

    // #then
    const everything = serializeLoggerCalls(logger)
    expect(noticeLines(logger)).toHaveLength(4)
    expect(everything).not.toContain('SECRET')
    expect(everything).not.toContain('ghp_')
    expect(everything).not.toContain('sk-live')
    expect(everything).not.toContain('sleep 45')
  })

  it('logs a notice the reader cannot take as unreadable, and settles nothing', async () => {
    // #given metadata state `running`, which the reader never accepts
    const unreadable = noticeFrame({tagState: 'running', metadataState: 'running', background: true})

    // #when
    const {ledger, logger} = await observe([unreadable])

    // #then
    expect(noticeLines(logger)).toEqual([
      {
        parentSessionId: PARENT_SESSION_ID,
        childSessionId: CHILD_SESSION_ID,
        tagState: 'running',
        metadataState: 'running',
        backgroundWorkRunning: true,
        classification: 'unreadable',
      },
    ])
    expect(ledger.snapshot().map(entry => entry.state)).toEqual(['outstanding'])
  })

  it('logs a notice for a child the ledger never tracked as untracked', async () => {
    // #given
    const stranger = noticeFrame({tagState: 'completed', metadataState: 'completed', child: 'ses_not_adopted'})

    // #when
    const {ledger, logger} = await observe([stranger])

    // #then
    expect(noticeLines(logger)).toMatchObject([{childSessionId: 'ses_not_adopted', classification: 'untracked'}])
    expect(ledger.isTracked('ses_not_adopted')).toBe(false)
  })

  it('logs a notice for a session that is not owned yet as deferred, and again when it is replayed', async () => {
    // #given a notice to the child, before the root's dispatch names that child
    const MSG = 'msg_dispatch'
    const started = frame('session.tool.input.started', {
      sessionID: PARENT_SESSION_ID,
      id: 'call_1',
      assistantMessageID: MSG,
      name: 'subagent',
    })
    const progress = frame('session.tool.progress', {
      sessionID: PARENT_SESSION_ID,
      id: 'call_1',
      assistantMessageID: MSG,
      metadata: {sessionID: CHILD_SESSION_ID, status: 'running'},
    })
    const early = noticeFrame({
      tagState: 'completed',
      metadataState: 'completed',
      parent: CHILD_SESSION_ID,
      child: 'ses_grandchild',
    })

    // #when
    const {logger} = await observe([early, started, progress], createOwnershipLedger(), false)

    // #then held back first, then taken in once its parent was adopted
    expect(noticeLines(logger)).toMatchObject([
      {parentSessionId: CHILD_SESSION_ID, childSessionId: 'ses_grandchild', classification: 'deferred'},
      {parentSessionId: CHILD_SESSION_ID, childSessionId: 'ses_grandchild', classification: 'untracked'},
    ])
  })

  it('summarizes each child when the observation stops', async () => {
    // #given a child that got the mid-flight and the terminal report
    // #when
    const {logger} = await observe([midFlight, terminal])

    // #then
    expect(summaryLines(logger)).toEqual([
      {
        sessionId: PARENT_SESSION_ID,
        children: [
          {
            childSessionId: CHILD_SESSION_ID,
            notices: 2,
            lastTagState: 'completed',
            lastMetadataState: 'completed',
            settledByNotice: true,
            ledgerState: 'settled',
          },
        ],
      },
    ])
  })

  it('summarizes a child that was never noticed, so a settlement without a notice shows', async () => {
    // #given a tracked child that no notice reached
    // #when
    const {logger} = await observe([])

    // #then
    expect(summaryLines(logger)).toMatchObject([
      {children: [{childSessionId: CHILD_SESSION_ID, notices: 0, settledByNotice: false}]},
    ])
  })

  describe('settlement is the same with the logging in place', () => {
    it.each([
      ['completed', 'settled'],
      ['error', 'settled'],
      ['cancelled', 'settled'],
    ])('settles a tracked child on a %s notice', async (state, expected) => {
      // #given / #when
      const {ledger} = await observe([noticeFrame({tagState: state, metadataState: state})])

      // #then
      expect(ledger.snapshot().map(entry => entry.state)).toEqual([expected])
    })

    it('still settles on metadata alone when the tag says running (the behavior the log exists to explain)', async () => {
      // #given / #when
      const {ledger} = await observe([midFlight])

      // #then the log changes nothing about this
      expect(ledger.snapshot().map(entry => entry.state)).toEqual(['settled'])
    })

    it('adopts nothing from a notice for an untracked child', async () => {
      // #given / #when
      const {ledger} = await observe(
        [noticeFrame({tagState: 'completed', metadataState: 'completed', child: 'ses_other'})],
        createOwnershipLedger(),
        false,
      )

      // #then
      expect(ledger.snapshot()).toEqual([])
    })

    it('fences the root the same way for a queued notice', async () => {
      // #given a root that succeeded, then a mid-flight notice queued for it
      const started = frame('session.execution.started', {sessionID: PARENT_SESSION_ID})
      const succeeded = frame('session.execution.succeeded', {sessionID: PARENT_SESSION_ID})
      const tracker = createActivityTrackerV2()
      const ledger = createOwnershipLedger()
      ledger.adopt(CHILD_SESSION_ID, 'child')
      const open = openRun([started, succeeded, midFlight], {ownershipLedger: ledger, tracker}, PARENT_SESSION_ID)
      await open.settled
      open.controller.abort()
      await open.result

      // #then
      expect(tracker).toMatchObject({rootTerminal: null, turnOwed: true})
      expect([...tracker.queuedNoticeInboxIds]).toEqual(['msg_notice_1'])
    })
  })

  describe('the event trail the deadline line reads', () => {
    const SECRET = 'CANARY-trail-payload-3c1f'

    it('records events the mapper drops, and a compaction that started and never ended', async () => {
      // #given a root turn that began a compaction (a family the mapper maps to nothing) and then went quiet
      const {result, tracker} = run([
        SERVER_CONNECTED_FRAME,
        EXECUTION_STARTED_FRAME,
        frame('session.step.started', {sessionID: TEXT_SESSION_ID}),
        frame('session.compaction.started', {sessionID: TEXT_SESSION_ID, reason: 'auto'}),
      ])

      // #when
      await result

      // #then
      expect(tracker.eventTrail.entries.map(entry => [entry.type, entry.role])).toEqual([
        ['server.connected', 'server'],
        ['session.execution.started', 'root'],
        ['session.step.started', 'root'],
        ['session.compaction.started', 'root'],
      ])
      expect(tracker.eventTrail.rootCompaction).toMatchObject({role: 'root', reason: 'auto'})
    })

    it('tells a tracked child from the root, and drops a session the run does not own', async () => {
      // #given a ledger that tracks one child
      const ledger = createOwnershipLedger()
      ledger.adopt(CHILD_SESSION_ID, 'child')
      const {result, tracker} = run(
        [
          frame('session.reasoning.delta', {sessionID: CHILD_SESSION_ID}),
          frame('session.reasoning.delta', {sessionID: 'ses_stranger'}),
          frame('session.reasoning.delta', {sessionID: TEXT_SESSION_ID}),
        ],
        {ownershipLedger: ledger},
      )

      // #when
      await result

      // #then
      expect(tracker.eventTrail.entries.map(entry => entry.role)).toEqual(['child', 'root'])
    })

    it('keeps no text, input or output from any frame', async () => {
      // #given frames that carry model text, tool input and output, and compaction text
      const {result, tracker} = run([
        frame('session.text.delta', {sessionID: TEXT_SESSION_ID, ordinal: 0, delta: SECRET}),
        frame('session.tool.called', {sessionID: TEXT_SESSION_ID, callID: 'c1', input: {command: SECRET}}),
        frame('session.compaction.delta', {sessionID: TEXT_SESSION_ID, text: SECRET}),
        frame('session.compaction.ended', {sessionID: TEXT_SESSION_ID, reason: 'auto', text: SECRET}),
      ])

      // #when
      await result

      // #then
      expect(JSON.stringify({...tracker, queuedNoticeInboxIds: [...tracker.queuedNoticeInboxIds]})).not.toContain(
        SECRET,
      )
    })
  })
})

/** The child's report to the parent, as a distinct inbox item so each one is its own notice. */
function report(inboxId: string): unknown {
  return frame('session.inbox.enqueued', {
    inboxID: inboxId,
    sessionID: PARENT_SESSION_ID,
    item: {
      type: 'synthetic',
      payload: {
        text: SUBAGENT_NOTICE_MESSAGE.text,
        description: SUBAGENT_NOTICE_MESSAGE.description,
        metadata: SUBAGENT_NOTICE_MESSAGE.metadata,
      },
      delivery: 'steer',
    },
  })
}

/** Run `items` against a fresh ledger on a stream that stays open, and return the ledger and its entry states. */
async function after(items: readonly unknown[]) {
  const ledger = createOwnershipLedger()
  const open = openRun(items, {ownershipLedger: ledger}, PARENT_SESSION_ID)
  await open.settled
  open.controller.abort()
  await open.result
  return {
    ledger,
    states: Object.fromEntries(ledger.snapshot().map(entry => [entry.sessionId, entry.state])),
  }
}

/**
 * A parent that resumes its own finished child (`subagent` with the child's `sessionID`, v2.4.1 `subagent.ts`). Frame shapes
 * follow `subagent.ts`: the call's `input` carries `sessionID` only on a resume, and `context.progress({sessionID, status})`
 * runs after the guard and before the prompt, so a progress frame is the proof that a resume was admitted.
 */
describe('resuming a finished subagent', () => {
  const MSG = 'msg_resume_parent'
  const OTHER_CHILD = 'ses_other_child_00000000000'

  function started(call: string): unknown {
    return frame('session.tool.input.started', {
      sessionID: PARENT_SESSION_ID,
      id: call,
      assistantMessageID: MSG,
      name: 'subagent',
    })
  }

  function called(call: string, resumeSessionId?: string): unknown {
    return frame('session.tool.called', {
      sessionID: PARENT_SESSION_ID,
      id: call,
      assistantMessageID: MSG,
      input: {
        agent: 'general',
        description: 'ask again',
        prompt: 'one more question',
        ...(resumeSessionId === undefined ? {} : {sessionID: resumeSessionId}),
      },
    })
  }

  function progress(call: string, childSessionId = CHILD_SESSION_ID): unknown {
    return frame('session.tool.progress', {
      sessionID: PARENT_SESSION_ID,
      id: call,
      assistantMessageID: MSG,
      metadata: {sessionID: childSessionId, status: 'running'},
    })
  }

  function succeeded(call: string, childSessionId = CHILD_SESSION_ID): unknown {
    return frame('session.tool.success', {
      sessionID: PARENT_SESSION_ID,
      id: call,
      assistantMessageID: MSG,
      content: [{type: 'text', text: 'The subagent is working in the background.'}],
      metadata: {sessionID: childSessionId, status: 'running', truncated: false},
      executed: false,
    })
  }

  function refused(call: string): unknown {
    return frame('session.tool.failed', {
      sessionID: PARENT_SESSION_ID,
      id: call,
      assistantMessageID: MSG,
      error: {type: 'tool.execution', message: 'refused'},
      executed: false,
    })
  }

  /** Dispatch the child, and let its first report settle it. */
  const firstRound = [started('call_d'), called('call_d'), progress('call_d'), succeeded('call_d'), report('msg_r1')]

  it('characterizes the first round: a dispatched child settles from its report', async () => {
    // #given / #when
    const {states} = await after(firstRound)

    // #then
    expect(states).toEqual({[CHILD_SESSION_ID]: 'settled'})
  })

  it('characterizes the sticky notice: a report that precedes a fresh dispatch settles it on adoption', async () => {
    // #given the report arrives before the dispatch's progress, and the dispatch carries no `sessionID`
    const {states} = await after([report('msg_r0'), started('call_d'), called('call_d'), progress('call_d')])

    // #then the sticky entry is still honored for a fresh dispatch
    expect(states).toEqual({[CHILD_SESSION_ID]: 'settled'})
  })

  it('characterizes a progress frame without a resume: a settled child stays settled', async () => {
    // #given a second progress for the same child from a call whose input has no `sessionID`
    const {states} = await after([...firstRound, started('call_x'), called('call_x'), progress('call_x')])

    // #then
    expect(states).toEqual({[CHILD_SESSION_ID]: 'settled'})
  })

  it('reopens the settled child on the resume call progress, and no longer treats it as noticed', async () => {
    // #given a settled child, then a resume call whose progress arrives
    const {states} = await after([
      ...firstRound,
      started('call_r'),
      called('call_r', CHILD_SESSION_ID),
      progress('call_r'),
    ])

    // #then the sticky entry did not settle it again on that very frame
    expect(states).toEqual({[CHILD_SESSION_ID]: 'outstanding'})
  })

  it('keeps the child outstanding through the resume call end', async () => {
    // #given the resume call returns `running` (the child is working in the background)
    const {states} = await after([
      ...firstRound,
      started('call_r'),
      called('call_r', CHILD_SESSION_ID),
      progress('call_r'),
      succeeded('call_r'),
    ])

    // #then the dispatch path in `tool_finished` adopts again, and must not settle it
    expect(states).toEqual({[CHILD_SESSION_ID]: 'outstanding'})
  })

  it('settles the reopened child from its next report, through the existing notice path', async () => {
    // #given
    const {states} = await after([
      ...firstRound,
      started('call_r'),
      called('call_r', CHILD_SESSION_ID),
      progress('call_r'),
      succeeded('call_r'),
      report('msg_r2'),
    ])

    // #then
    expect(states).toEqual({[CHILD_SESSION_ID]: 'settled'})
  })

  it('settles the reopened child when its report arrives before the resume call returns', async () => {
    // #given a quick child: progress, report, then the call result
    const {states} = await after([
      ...firstRound,
      started('call_r'),
      called('call_r', CHILD_SESSION_ID),
      progress('call_r'),
      report('msg_r2'),
      succeeded('call_r'),
    ])

    // #then the sticky entry from the new report holds through the late call result
    expect(states).toEqual({[CHILD_SESSION_ID]: 'settled'})
  })

  it('does not reopen a resume that never got progress (a refused call)', async () => {
    // #given `tool_called` carries the model's `sessionID` before the guard runs, then the call fails
    const {states} = await after([
      ...firstRound,
      started('call_r'),
      called('call_r', CHILD_SESSION_ID),
      refused('call_r'),
    ])

    // #then
    expect(states).toEqual({[CHILD_SESSION_ID]: 'settled'})
  })

  it('does not reopen on `tool_called` alone', async () => {
    // #given a resume call that is announced and then the stream goes quiet
    const {states} = await after([...firstRound, started('call_r'), called('call_r', CHILD_SESSION_ID)])

    // #then
    expect(states).toEqual({[CHILD_SESSION_ID]: 'settled'})
  })

  it('reopens once per call id: a replayed progress frame does not undo a settlement', async () => {
    // #given the resume's progress, the report, then the same progress frame again
    const {states} = await after([
      ...firstRound,
      started('call_r'),
      called('call_r', CHILD_SESSION_ID),
      progress('call_r'),
      report('msg_r2'),
      progress('call_r'),
    ])

    // #then the replay did not reopen it
    expect(states).toEqual({[CHILD_SESSION_ID]: 'settled'})
  })

  it('reopens again for a later resume call with its own call id', async () => {
    // #given two resumes, each followed by its report
    const second = [
      started('call_r'),
      called('call_r', CHILD_SESSION_ID),
      progress('call_r'),
      report('msg_r2'),
      started('call_s'),
      called('call_s', CHILD_SESSION_ID),
      progress('call_s'),
    ]

    // #when
    const {states} = await after([...firstRound, ...second])

    // #then the second resume reopened it
    expect(states).toEqual({[CHILD_SESSION_ID]: 'outstanding'})
  })

  it('leaves a running child as it is when a resume joins its current run', async () => {
    // #given the child is still outstanding (no report yet) when the resume's progress arrives
    const {states, ledger} = await after([
      started('call_d'),
      called('call_d'),
      progress('call_d'),
      started('call_r'),
      called('call_r', CHILD_SESSION_ID),
      progress('call_r'),
      report('msg_r1'),
    ])

    // #then one report settles it, and there is still one entry
    expect(states).toEqual({[CHILD_SESSION_ID]: 'settled'})
    expect(ledger.snapshot()).toHaveLength(1)
  })

  it('reopens nothing when the progress names a different child than the input', async () => {
    // #given the input names the child, but the progress frame names another session
    const {states} = await after([
      ...firstRound,
      started('call_r'),
      called('call_r', CHILD_SESSION_ID),
      progress('call_r', OTHER_CHILD),
    ])

    // #then the settled child is untouched (the named session is adopted by the existing path, as before)
    expect(states).toEqual({[CHILD_SESSION_ID]: 'settled', [OTHER_CHILD]: 'outstanding'})
  })

  it('records nothing for a resume call that was only announced (no progress)', async () => {
    // #given a resume that names a child nobody dispatched, and the plugin refused it before any progress
    const {ledger} = await after([started('call_r'), called('call_r', CHILD_SESSION_ID), refused('call_r')])

    // #then
    expect(ledger.snapshot()).toEqual([])
  })

  it('ignores a resume call from a session outside the run tree', async () => {
    // #given a stranger's `subagent` resume of the run's settled child
    const strangerFrames = [
      frame('session.tool.input.started', {
        sessionID: SHELL_SESSION_ID,
        id: 'call_z',
        assistantMessageID: MSG,
        name: 'subagent',
      }),
      frame('session.tool.called', {
        sessionID: SHELL_SESSION_ID,
        id: 'call_z',
        assistantMessageID: MSG,
        input: {agent: 'general', description: 'x', prompt: 'y', sessionID: CHILD_SESSION_ID},
      }),
      frame('session.tool.progress', {
        sessionID: SHELL_SESSION_ID,
        id: 'call_z',
        assistantMessageID: MSG,
        metadata: {sessionID: CHILD_SESSION_ID, status: 'running'},
      }),
    ]

    // #when
    const {states} = await after([...firstRound, ...strangerFrames])

    // #then
    expect(states).toEqual({[CHILD_SESSION_ID]: 'settled'})
  })

  /** The resume call fails after its progress: upstream emits progress before it submits the prompt. */
  function failedAfterProgress(call: string, sessionID = PARENT_SESSION_ID, messageID = MSG): unknown {
    return frame('session.tool.failed', {
      sessionID,
      id: call,
      assistantMessageID: messageID,
      error: {type: 'tool.execution', message: 'prompt failed'},
      executed: true,
    })
  }

  it('settles a resumed child again when the resume call fails after progress, so no report is awaited', async () => {
    // #given a settled child, a resume admitted (progress reopens it), then the call fails and no report ever arrives
    const {ledger, states} = await after([
      ...firstRound,
      started('call_r'),
      called('call_r', CHILD_SESSION_ID),
      progress('call_r'),
      failedAfterProgress('call_r'),
    ])

    // #then the failed call is the end of that resume: the entry is settled again and does not block completion
    expect(states).toEqual({[CHILD_SESSION_ID]: 'settled'})
    expect(ledger.outstanding()).toBe(0)
    expect(ledger.isDrainComplete()).toBe(true)
  })

  it('settles a resumed grandchild again when its resume call fails after progress', async () => {
    // #given a grandchild owned through an owned child: that child dispatches it, and the call ends `completed`
    const GRANDCHILD = 'ses_grandchild_00000000000'
    const CHILD_MSG = 'msg_resume_child'
    const childCall = (id: string, input: Record<string, unknown>) => [
      frame('session.tool.input.started', {
        sessionID: CHILD_SESSION_ID,
        id,
        assistantMessageID: CHILD_MSG,
        name: 'subagent',
      }),
      frame('session.tool.called', {sessionID: CHILD_SESSION_ID, id, assistantMessageID: CHILD_MSG, input}),
      frame('session.tool.progress', {
        sessionID: CHILD_SESSION_ID,
        id,
        assistantMessageID: CHILD_MSG,
        metadata: {sessionID: GRANDCHILD, status: 'running'},
      }),
    ]
    const dispatchInput = {agent: 'general', description: 'dig', prompt: 'dig deeper'}
    const grandchildRound = [
      ...childCall('call_g', dispatchInput),
      frame('session.tool.success', {
        sessionID: CHILD_SESSION_ID,
        id: 'call_g',
        assistantMessageID: CHILD_MSG,
        content: [{type: 'text', text: 'done'}],
        metadata: {sessionID: GRANDCHILD, status: 'completed', truncated: false},
        executed: false,
      }),
    ]

    // #when the child resumes the grandchild and the call fails after progress
    const {ledger, states} = await after([
      ...firstRound,
      ...grandchildRound,
      ...childCall('call_gr', {...dispatchInput, sessionID: GRANDCHILD}),
      failedAfterProgress('call_gr', CHILD_SESSION_ID, CHILD_MSG),
    ])

    // #then the Action reconciles only the root's direct children, so the stream is the only thing that can settle it
    expect(states).toEqual({[CHILD_SESSION_ID]: 'settled', [GRANDCHILD]: 'settled'})
    expect(ledger.isDrainComplete()).toBe(true)
  })

  it('leaves the child outstanding when the resume call succeeds', async () => {
    // #given a resume that returns `running` (the prompt was submitted)
    const {ledger, states} = await after([
      ...firstRound,
      started('call_r'),
      called('call_r', CHILD_SESSION_ID),
      progress('call_r'),
      succeeded('call_r'),
    ])

    // #then only a failed finish settles a resume again: the child's report is still owed
    expect(states).toEqual({[CHILD_SESSION_ID]: 'outstanding'})
    expect(ledger.outstanding()).toBe(1)
    expect(ledger.isDrainComplete()).toBe(false)
  })

  it('does not settle a child that was already running when its resume call fails', async () => {
    // #given a child with no report yet (still outstanding) that a resume joins, then the resume call fails
    const {states} = await after([
      started('call_d'),
      called('call_d'),
      progress('call_d'),
      started('call_r'),
      called('call_r', CHILD_SESSION_ID),
      progress('call_r'),
      failedAfterProgress('call_r'),
    ])

    // #then the failed resume says nothing about the run it joined: that run's own report is still owed
    expect(states).toEqual({[CHILD_SESSION_ID]: 'outstanding'})
  })

  it('reopens an entry the stream marked unknown', async () => {
    // #given a child adopted, then lost to a failed turn (`unknown`), then resumed
    const failedTurn = frame('session.execution.failed', {
      sessionID: CHILD_SESSION_ID,
      error: {type: 'provider.internal', message: 'x'},
    })
    const {states} = await after([
      started('call_d'),
      called('call_d'),
      progress('call_d'),
      failedTurn,
      started('call_r'),
      called('call_r', CHILD_SESSION_ID),
      progress('call_r'),
    ])

    // #then
    expect(states).toEqual({[CHILD_SESSION_ID]: 'outstanding'})
  })
})

describe('classifyV2Error', () => {
  const base = {status: null, retryAfterMs: null} as const

  it('maps the V2 error families to the Action failure classes', () => {
    // #given / #when / #then
    expect(classifyV2Error({...base, type: 'provider.auth', message: 'x'}, null)).toMatchObject({
      terminal: true,
      error: {type: 'provider_auth_error'},
    })
    for (const type of ['provider.quota', 'provider.free-limit', 'provider.budget-limit']) {
      expect(classifyV2Error({...base, type, message: 'x'}, null)).toMatchObject({
        terminal: true,
        error: {type: 'quota_exceeded'},
      })
    }
    expect(classifyV2Error({...base, type: 'provider.transport', message: 'x'}, null)).toMatchObject({
      terminal: false,
      error: {type: 'llm_fetch_error', retryable: true},
    })
    expect(
      classifyV2Error({...base, type: 'provider.rate-limit', status: 429, message: 'x'}, null).error.retryable,
    ).toBe(true)
    expect(classifyV2Error({...base, type: 'provider.invalid-request', message: 'x'}, null).error.retryable).toBe(false)
  })

  it('never echoes the upstream message into the label detail', () => {
    // #given / #when
    const observed = classifyV2Error({...base, type: 'provider.invalid-request', message: 'secret-body'}, null)

    // #then
    expect(JSON.stringify(observed.error)).not.toContain('secret-body')
  })
})
