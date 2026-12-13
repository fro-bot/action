/**
 * The V2 execution loop, end to end against a scripted server: session setup, subscribe-before-prompt, text without
 * reasoning, form cancel, permission reject, retry on a stream that never connects, provider-error mapping and the
 * deadline interrupt.
 */
import type {OpenCodeV2ServerHandle, V2CallError} from '@fro-bot/runtime'
import type {LifecycleSpan} from '../../shared/lifecycle-tracer.js'
import type {Logger} from '../../shared/logger.js'
import type {PromptOptions} from './types.js'
import {createOwnershipLedger} from '@fro-bot/runtime'
import {
  QUESTION_FORM_CREATED_FRAME,
  QUESTION_FORM_ID,
  REASONING_FRAMES,
  TEXT_SESSION_ID,
} from '@fro-bot/runtime/event-v2-fixtures'
import {afterEach, beforeEach, describe, expect, it, vi, type Mock} from 'vitest'
import {markRunCancelled, resetRunCancellation} from '../../shared/cancellation.js'
import {createMockLogger} from '../../shared/test-helpers.js'
import {
  CONNECTED,
  createFakeServer,
  DIRECTORY,
  frame,
  ROOT_SESSION_ID,
  STARTED,
  SUCCEEDED,
  succeedWithText,
  type EventPipe,
} from './execution-v2.fixture.js'
import {cancelFormV2, executeOpenCodeV2, interruptRootSession, replyToPermissionAskV2} from './execution-v2.js'
import {buildAgentPrompt} from './prompt.js'
import {EVENT_STREAM_CONNECT_TIMEOUT_MS, MAX_LLM_RETRIES, RETRY_DELAYS_MS} from './retry-v2.js'

const consoleMock = vi.hoisted(() => ({outputTextContent: vi.fn(), outputToolExecution: vi.fn()}))
vi.mock('../../shared/console.js', () => consoleMock)

vi.mock('node:fs/promises', () => ({
  mkdir: vi.fn(),
  writeFile: vi.fn(),
  readFile: vi.fn().mockRejectedValue(new Error('ENOENT')),
}))

vi.mock('./prompt.js', () => ({
  buildAgentPrompt: vi.fn().mockReturnValue({text: 'Built prompt', policy: 'Built policy', referenceFiles: []}),
}))

vi.mock('./reference-files.js', () => ({
  materializeReferenceFiles: vi.fn().mockResolvedValue([]),
}))

function promptOptions(): PromptOptions {
  return {
    context: {
      eventName: 'issue_comment',
      repo: 'owner/repo',
      ref: 'refs/heads/main',
      actor: 'user',
      runId: '1',
      issueNumber: 1,
      issueTitle: 'T',
      issueType: 'issue',
      commentBody: 'hi',
      commentAuthor: 'c',
      commentId: 1,
      defaultBranch: 'main',
      diffContext: null,
      hydratedContext: null,
      authorAssociation: null,
      isRequestedReviewer: false,
    },
    customPrompt: null,
    cacheStatus: 'hit',
    responseSurface: 'issue-comment',
  }
}

function handle(
  fetchRoute?: OpenCodeV2ServerHandle['fetch'],
): OpenCodeV2ServerHandle & {readonly registered: string[]} {
  const registered: string[] = []
  return {
    url: 'http://127.0.0.1:4096',
    directory: DIRECTORY,
    registerOwnedSession: (id: string) => registered.push(id),
    registered,
    ...(fetchRoute === undefined ? {} : {fetch: fetchRoute}),
  } as unknown as OpenCodeV2ServerHandle & {readonly registered: string[]}
}

function usageRecord(input: number, cost: number): unknown {
  return {
    data: {
      id: ROOT_SESSION_ID,
      cost,
      tokens: {input, output: 10, reasoning: 0, cache: {read: 0, write: 0}},
      model: {providerID: 'anthropic', id: 'claude-x'},
    },
  }
}

/** Answers the server's list of a session's children with none, and every other route with `route`. */
function withEmptyChildren(route: (path: string) => Promise<Response>): (path: string) => Promise<Response> {
  return async path =>
    path.startsWith('/api/session?') ? new Response(JSON.stringify({data: [], cursor: {}}), {status: 200}) : route(path)
}

function putCalls(server: ReturnType<typeof createFakeServer>): readonly [string, string, string, AbortSignal][] {
  return server.calls.putInstructionEntry.mock.calls as [string, string, string, AbortSignal][]
}

/** A write that answers 503, but only once the deadline has aborted it. */
async function http503OnAbort(
  _sessionId: string,
  _key: string,
  _value: string,
  signal?: AbortSignal,
): Promise<unknown> {
  return new Promise(resolve => {
    signal?.addEventListener('abort', () => resolve({success: false, error: {kind: 'http', status: 503}}), {once: true})
  })
}

function loggedText(logger: Logger): string {
  return JSON.stringify([logger.debug, logger.info, logger.warning, logger.error].map(fn => (fn as Mock).mock.calls))
}

async function advance(totalMs: number, stepMs = 250): Promise<void> {
  for (let elapsed = 0; elapsed < totalMs; elapsed += stepMs) await vi.advanceTimersByTimeAsync(stepMs)
}

describe('executeOpenCodeV2', () => {
  let logger: Logger

  beforeEach(() => {
    logger = createMockLogger()
    consoleMock.outputTextContent.mockClear()
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  describe('usage', () => {
    // Execution reads no usage at all: it hands the release what it needs to read once the run has settled. These rows
    // pin that nothing here waits on accounting, and what is passed forward.
    const hangingRoute = () => vi.fn(async (_path: string): Promise<Response> => new Promise<Response>(() => undefined))
    const sourceOf = (outcome: {readonly usageSources?: readonly unknown[]}) => outcome.usageSources?.[0]

    it('hands the release the root, its baseline and its start, and reads nothing itself', async () => {
      // #given a new session
      const server = createFakeServer({onPrompt: (_, pipe) => succeedWithText(pipe)})
      const route = hangingRoute()
      const before = Date.now()

      // #when
      const result = executeOpenCodeV2(
        promptOptions(),
        logger,
        {agent: null, model: null, timeoutMs: 60_000},
        handle(route),
        createOwnershipLedger(),
        server.client,
      )
      await advance(2_000)
      const outcome = await result

      // #then no usage request was made, and the result says where to read it
      expect(route).not.toHaveBeenCalled()
      expect(outcome).toMatchObject({success: true, tokenUsage: null, cost: null})
      expect(sourceOf(outcome)).toMatchObject({rootSessionId: ROOT_SESSION_ID, baseline: null, vouched: true})
      expect((sourceOf(outcome) as {since: number}).since).toBeGreaterThanOrEqual(before)
      expect(outcome.liveObservation).toBeDefined()
      await outcome.liveObservation?.stop()
    })

    it('leaves the observation running after the return, so a later failed turn is recorded', async () => {
      // #given
      const server = createFakeServer({onPrompt: (_, pipe) => succeedWithText(pipe)})
      const result = executeOpenCodeV2(
        promptOptions(),
        logger,
        {agent: null, model: null, timeoutMs: 60_000},
        handle(hangingRoute()),
        createOwnershipLedger(),
        server.client,
      )
      await advance(2_000)
      const live = (await result).liveObservation

      // #when a turn starts and fails after the return
      server.pipes.at(-1)?.push(frame('session.execution.started', {sessionID: ROOT_SESSION_ID}))
      server.pipes.at(-1)?.push(
        frame('session.execution.failed', {
          sessionID: ROOT_SESSION_ID,
          error: {type: 'provider.quota', message: 'out of credit', status: 402},
        }),
      )
      await advance(500)

      // #then
      expect(live?.tracker.rootTerminal).toEqual({kind: 'failed'})
      await live?.stop()
    })

    it('shares nothing between two runs in one process: each result carries its own observation', async () => {
      // #given two runs started together, each with its own server, ledger and handle
      const serverA = createFakeServer({onPrompt: (_, pipe) => succeedWithText(pipe)})
      const serverB = createFakeServer({onPrompt: (_, pipe) => succeedWithText(pipe)})
      const route = async (_path: string): Promise<Response> =>
        new Response(JSON.stringify(usageRecord(1, 0.1)), {status: 200})
      const start = async (server: typeof serverA) =>
        executeOpenCodeV2(
          promptOptions(),
          logger,
          {agent: null, model: null, timeoutMs: 60_000},
          handle(withEmptyChildren(route)),
          createOwnershipLedger(),
          server.client,
        )

      // #when
      const both = Promise.all([start(serverA), start(serverB)])
      await advance(2_000)
      const [a, b] = await both

      // #then the observations are two objects over two trackers
      expect(a.liveObservation).toBeDefined()
      expect(b.liveObservation).toBeDefined()
      expect(a.liveObservation).not.toBe(b.liveObservation)
      expect(a.liveObservation?.tracker).not.toBe(b.liveObservation?.tracker)

      // #when one run's notice turn fails
      serverA.pipes.at(-1)?.push(frame('session.execution.started', {sessionID: ROOT_SESSION_ID}))
      serverA.pipes.at(-1)?.push(
        frame('session.execution.failed', {
          sessionID: ROOT_SESSION_ID,
          error: {type: 'provider.quota', message: 'out of credit', status: 402},
        }),
      )
      await advance(500)

      // #then it is recorded for that run only
      expect(a.liveObservation?.tracker.rootTerminal).toEqual({kind: 'failed'})
      expect(b.liveObservation?.tracker.rootTerminal).toEqual({kind: 'succeeded'})
      await a.liveObservation?.stop()
      await b.liveObservation?.stop()
    })

    it("hands a continued session's baseline forward, so the release reports only its growth", async () => {
      // #given a continued session that already carried 100 tokens and 0.2
      const server = createFakeServer({onPrompt: (_, pipe) => succeedWithText(pipe)})
      const route = vi.fn(async (_path: string) => new Response(JSON.stringify(usageRecord(100, 0.2)), {status: 200}))

      // #when
      const result = executeOpenCodeV2(
        promptOptions(),
        logger,
        {agent: null, model: null, timeoutMs: 60_000, continueSessionId: ROOT_SESSION_ID},
        handle(route),
        undefined,
        server.client,
      )
      await advance(2_000)
      const outcome = await result

      // #then only the baseline was read, and it travels with the source
      expect(route).toHaveBeenCalledTimes(1)
      expect(sourceOf(outcome)).toMatchObject({baseline: {tokens: {input: 100}, cost: 0.2}, vouched: true})
      await outcome.liveObservation?.stop()
    })

    it('marks a continued session whose baseline cannot be read as not vouched for', async () => {
      // #given
      const server = createFakeServer({onPrompt: (_, pipe) => succeedWithText(pipe)})
      const route = vi.fn(async (_path: string) => new Response(null, {status: 500}))

      // #when
      const result = executeOpenCodeV2(
        promptOptions(),
        logger,
        {agent: null, model: null, timeoutMs: 60_000, continueSessionId: ROOT_SESSION_ID},
        handle(route),
        undefined,
        server.client,
      )
      await advance(2_000)
      const outcome = await result

      // #then
      expect(outcome).toMatchObject({success: true, tokenUsage: null, cost: null, model: null})
      expect(sourceOf(outcome)).toMatchObject({vouched: false})
      await outcome.liveObservation?.stop()
    })

    it('marks a continued session that timed out before its baseline was read as not vouched for', async () => {
      // #given a continued session whose model switch never answers, so the deadline fires during configuration
      const server = createFakeServer()
      server.calls.switchModel.mockReturnValueOnce(new Promise<never>(() => undefined))
      const route = hangingRoute()

      // #when
      const result = executeOpenCodeV2(
        promptOptions(),
        logger,
        {agent: null, model: null, timeoutMs: 3_000, continueSessionId: ROOT_SESSION_ID},
        handle(route),
        undefined,
        server.client,
      )
      await advance(8_000)

      // #then
      const outcome = await result
      expect(outcome).toMatchObject({success: false, exitCode: 130, tokenUsage: null, cost: null})
      expect(sourceOf(outcome)).toMatchObject({rootSessionId: ROOT_SESSION_ID, baseline: null, vouched: false})
      expect(route).not.toHaveBeenCalled()
    })

    it('interrupts the root at its deadline without waiting on a usage request that never answers', async () => {
      // #given a turn that never ends, a server whose every session read hangs, and a child the run is tracking
      const server = createFakeServer({onPrompt: (_, pipe) => pipe.push(STARTED)})
      const route = hangingRoute()
      const ledger = createOwnershipLedger()
      ledger.adopt('ses_child', 'child')

      // #when the deadline passes
      const result = executeOpenCodeV2(
        promptOptions(),
        logger,
        {agent: null, model: null, timeoutMs: 3_000},
        handle(route),
        ledger,
        server.client,
      )
      await advance(8_000)

      // #then the run reported its timeout and interrupted the root, and no usage request was ever made
      const outcome = await result
      expect(outcome).toMatchObject({success: false, exitCode: 130, sessionId: ROOT_SESSION_ID})
      expect(server.calls.interrupt).toHaveBeenCalledWith(expect.objectContaining({sessionId: ROOT_SESSION_ID}))
      expect(route).not.toHaveBeenCalled()
      expect(sourceOf(outcome)).toMatchObject({rootSessionId: ROOT_SESSION_ID})
    })

    it('reports a failed turn without waiting on a usage request that never answers', async () => {
      // #given a turn that fails with a quota error, and a server whose session reads hang
      const server = createFakeServer({
        onPrompt: (_, pipe) => {
          pipe.push(STARTED)
          pipe.push(
            frame('session.execution.failed', {
              sessionID: ROOT_SESSION_ID,
              error: {type: 'provider.quota', message: 'out of credit', status: 402},
            }),
          )
        },
      })
      const route = hangingRoute()

      // #when
      const result = executeOpenCodeV2(
        promptOptions(),
        logger,
        {agent: null, model: null, timeoutMs: 60_000},
        handle(route),
        createOwnershipLedger(),
        server.client,
      )
      await advance(8_000)

      // #then
      const outcome = await result
      expect(outcome.success).toBe(false)
      expect(route).not.toHaveBeenCalled()
      expect(sourceOf(outcome)).toMatchObject({rootSessionId: ROOT_SESSION_ID, vouched: true})
    })
  })

  it('creates the session with its title, agent and model, subscribes before it prompts, and completes', async () => {
    // #given
    const server = createFakeServer({onPrompt: (_, pipe) => succeedWithText(pipe)})
    const serverHandle = handle()

    // #when
    const result = executeOpenCodeV2(
      promptOptions(),
      logger,
      {
        agent: 'build',
        model: {providerID: 'anthropic', modelID: 'claude-x'},
        timeoutMs: 60_000,
        sessionTitle: 'Fro Bot: issue #1',
      },
      serverHandle,
      undefined,
      server.client,
    )
    await advance(2_000)

    // #then
    expect(await result).toMatchObject({success: true, exitCode: 0, sessionId: ROOT_SESSION_ID})
    expect(server.calls.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        directory: DIRECTORY,
        title: 'Fro Bot: issue #1',
        agent: 'build',
        model: {providerID: 'anthropic', modelID: 'claude-x'},
      }),
    )
    expect(serverHandle.registered).toEqual([ROOT_SESSION_ID])
    // The stream is live (subscribed, and its first frame read) before the one prompt goes out.
    expect(server.order.indexOf('subscribe')).toBeLessThan(server.order.indexOf('prompt'))
    expect(server.calls.prompt).toHaveBeenCalledTimes(1)
    expect(server.calls.prompt.mock.calls[0]?.[0]).toMatchObject({text: 'Built prompt', directory: DIRECTORY})
    // The title is re-asserted after the attempt.
    expect(server.calls.updateSession).toHaveBeenCalledWith(
      expect.objectContaining({sessionId: ROOT_SESSION_ID, title: 'Fro Bot: issue #1'}),
    )
  })

  describe('a cancelled run', () => {
    afterEach(() => {
      resetRunCancellation()
    })

    it('creates no session and submits no prompt when the signal came before the turn started', async () => {
      // #given a server and a run that was cancelled while the preceding phase was still reading
      const server = createFakeServer({onPrompt: (_, pipe) => succeedWithText(pipe)})
      markRunCancelled()

      // #when
      const result = executeOpenCodeV2(
        promptOptions(),
        logger,
        {agent: null, model: null, timeoutMs: 60_000},
        handle(),
        undefined,
        server.client,
      )
      await advance(2_000)

      // #then it failed without touching the server
      expect(await result).toMatchObject({success: false})
      expect(server.calls.createSession).not.toHaveBeenCalled()
      expect(server.calls.prompt).not.toHaveBeenCalled()
    })

    it('submits no prompt when the signal arrives while the session is being created', async () => {
      // #given a session creation during which the signal arrives
      const server = createFakeServer({onPrompt: (_, pipe) => succeedWithText(pipe)})
      const createSession = server.calls.createSession as Mock<(input: unknown) => Promise<unknown>>
      createSession.mockImplementationOnce(async () => {
        markRunCancelled()
        return {success: true, data: {id: ROOT_SESSION_ID}}
      })

      // #when
      const result = executeOpenCodeV2(
        promptOptions(),
        logger,
        {agent: null, model: null, timeoutMs: 60_000},
        handle(),
        undefined,
        server.client,
      )
      await advance(2_000)

      // #then the session exists (it was in flight) and no prompt was sent into it
      expect(await result).toMatchObject({success: false})
      expect(server.calls.createSession).toHaveBeenCalledTimes(1)
      expect(server.calls.prompt).not.toHaveBeenCalled()
    })

    it('submits no prompt when the signal arrives while the event subscription is pending', async () => {
      // #given a subscription that is still being made when the signal arrives
      const server = createFakeServer({onPrompt: (_, pipe) => succeedWithText(pipe)})
      const subscribe = server.calls.subscribeEvents as Mock<(input: {signal?: AbortSignal}) => Promise<unknown>>
      const healthy = subscribe.getMockImplementation()
      let finishSubscribing: () => void = () => undefined
      const subscribing = new Promise<void>(resolve => {
        finishSubscribing = resolve
      })
      subscribe.mockImplementationOnce(async input => {
        await subscribing
        return healthy?.(input)
      })
      const result = executeOpenCodeV2(
        promptOptions(),
        logger,
        {agent: null, model: null, timeoutMs: 60_000},
        handle(),
        undefined,
        server.client,
      )
      await advance(500)
      expect(subscribe).toHaveBeenCalledTimes(1)

      // #when the signal arrives and then the subscription resolves
      markRunCancelled()
      finishSubscribing()
      await advance(2_000)

      // #then the stream was live and the run still sent nothing: the check is at the POST, after the wait
      expect(await result).toMatchObject({success: false})
      expect(server.calls.prompt).not.toHaveBeenCalled()
    })

    it('submits no prompt when the signal arrives while the stream has not yet announced itself', async () => {
      // #given a subscription made, and a stream that has not sent `server.connected`
      const server = createFakeServer({neverConnect: true, onPrompt: (_, pipe) => succeedWithText(pipe)})
      const result = executeOpenCodeV2(
        promptOptions(),
        logger,
        {agent: null, model: null, timeoutMs: 60_000},
        handle(),
        undefined,
        server.client,
      )
      await advance(500)
      expect(server.calls.subscribeEvents).toHaveBeenCalledTimes(1)
      expect(server.calls.prompt).not.toHaveBeenCalled()

      // #when the signal arrives and then the stream announces itself
      markRunCancelled()
      server.pipes[0]?.push(CONNECTED)
      await advance(2_000)

      // #then the wait ended and the POST never went out
      expect(await result).toMatchObject({success: false})
      expect(server.calls.prompt).not.toHaveBeenCalled()
    })
  })

  describe('instruction entry sync', () => {
    const POLICY_MARKER = 'POLICY-MARKER-7f3a'
    const CALLER_MARKER = 'CALLER-MARKER-9c1e'
    const OK = {success: true, data: undefined} as const
    const failure = (error: V2CallError) => ({success: false, error}) as const

    beforeEach(() => {
      vi.mocked(buildAgentPrompt).mockReturnValue({
        text: 'Built prompt',
        policy: POLICY_MARKER,
        referenceFiles: [],
      })
    })

    afterEach(() => {
      vi.mocked(buildAgentPrompt).mockReturnValue({text: 'Built prompt', policy: 'Built policy', referenceFiles: []})
    })

    async function runSync(
      server: ReturnType<typeof createFakeServer>,
      options: {readonly caller?: string | null; readonly resume?: boolean; readonly timeoutMs?: number} = {},
    ) {
      const result = executeOpenCodeV2(
        {...promptOptions(), systemPromptAppend: options.caller ?? null},
        logger,
        {
          agent: null,
          model: null,
          timeoutMs: options.timeoutMs ?? 60_000,
          ...(options.resume === true ? {continueSessionId: ROOT_SESSION_ID} : {}),
        },
        handle(),
        undefined,
        server.client,
      )
      await advance(2_000)
      return result
    }

    it('writes the policy, then deletes the caller entry when the input is unset, before the prompt of a fresh session', async () => {
      // #given
      const server = createFakeServer({onPrompt: (_, pipe) => succeedWithText(pipe)})

      // #when
      const outcome = await runSync(server)

      // #then
      expect(outcome).toMatchObject({success: true})
      expect(server.order.filter(step => step !== 'subscribe')).toEqual([
        'createSession',
        'putInstructionEntry',
        'deleteInstructionEntry',
        'prompt',
      ])
      expect(server.calls.putInstructionEntry).toHaveBeenCalledTimes(1)
      expect(server.calls.putInstructionEntry).toHaveBeenCalledWith(
        ROOT_SESSION_ID,
        'frobot-0-policy',
        POLICY_MARKER,
        expect.any(AbortSignal),
      )
      expect(server.calls.deleteInstructionEntry).toHaveBeenCalledWith(
        ROOT_SESSION_ID,
        'frobot-1-caller',
        expect.any(AbortSignal),
      )
    })

    it('writes the policy and the caller entry after the switch on a resumed session, before the prompt', async () => {
      // #given
      const server = createFakeServer({onPrompt: (_, pipe) => succeedWithText(pipe)})

      // #when
      const outcome = await runSync(server, {resume: true, caller: CALLER_MARKER})

      // #then
      expect(outcome).toMatchObject({success: true})
      expect(server.calls.createSession).not.toHaveBeenCalled()
      expect(server.calls.deleteInstructionEntry).not.toHaveBeenCalled()
      expect(putCalls(server).map(call => [call[1], call[2]])).toEqual([
        ['frobot-0-policy', POLICY_MARKER],
        ['frobot-1-caller', CALLER_MARKER],
      ])
      const switched = server.calls.switchModel.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY
      const [policyPut = 0, callerPut = 0] = server.calls.putInstructionEntry.mock.invocationCallOrder
      const prompted = server.calls.prompt.mock.invocationCallOrder[0] ?? 0
      expect(switched).toBeLessThan(policyPut)
      expect(policyPut).toBeLessThan(callerPut)
      expect(callerPut).toBeLessThan(prompted)
    })

    it('sends a user turn with the delivery selector and none of the policy', async () => {
      // #given the real prompt builder
      const actual = await vi.importActual<typeof import('./prompt.js')>('./prompt.js')
      vi.mocked(buildAgentPrompt).mockImplementationOnce(actual.buildAgentPrompt)
      const server = createFakeServer({onPrompt: (_, pipe) => succeedWithText(pipe)})

      // #when
      await runSync(server)

      // #then
      const sentText = (server.calls.prompt.mock.calls[0]?.[0] as {text: string}).text
      const policy = server.calls.putInstructionEntry.mock.calls[0]?.[2] as string
      expect(sentText).toContain('<delivery_selector>')
      expect(policy.length).toBeGreaterThan(500)
      const policyLines = policy.split('\n').filter(line => line.trim().length > 40)
      expect(policyLines.length).toBeGreaterThan(5)
      expect(policyLines.filter(line => sentText.includes(line))).toEqual([])
    })

    it('retries a policy write that failed with a 5xx once, then sends the prompt', async () => {
      // #given
      const server = createFakeServer({onPrompt: (_, pipe) => succeedWithText(pipe)})
      server.calls.putInstructionEntry.mockResolvedValueOnce(failure({kind: 'http', status: 503}))

      // #when
      const outcome = await runSync(server)

      // #then
      expect(outcome).toMatchObject({success: true})
      expect(server.calls.putInstructionEntry).toHaveBeenCalledTimes(2)
      expect(putCalls(server).map(call => call[1])).toEqual(['frobot-0-policy', 'frobot-0-policy'])
      expect(server.calls.prompt).toHaveBeenCalledTimes(1)
    })

    it('retries a network failure once', async () => {
      // #given
      const server = createFakeServer({onPrompt: (_, pipe) => succeedWithText(pipe)})
      server.calls.putInstructionEntry.mockResolvedValueOnce(failure({kind: 'network', message: 'reset'}))

      // #when
      const outcome = await runSync(server)

      // #then
      expect(outcome).toMatchObject({success: true})
      expect(server.calls.putInstructionEntry).toHaveBeenCalledTimes(2)
    })

    it('fails the run before any prompt when the 5xx repeats', async () => {
      // #given
      const server = createFakeServer()
      server.calls.putInstructionEntry
        .mockResolvedValueOnce(failure({kind: 'http', status: 500}))
        .mockResolvedValueOnce(failure({kind: 'http', status: 502}))

      // #when
      const outcome = await runSync(server)

      // #then
      expect(outcome).toMatchObject({success: false, exitCode: 1})
      expect(outcome.error).toBe('Failed to sync session instruction entry frobot-0-policy (PUT, http 502, 2 attempts)')
      expect(server.calls.putInstructionEntry).toHaveBeenCalledTimes(2)
      expect(server.calls.deleteInstructionEntry).not.toHaveBeenCalled()
      expect(server.calls.prompt).not.toHaveBeenCalled()
      expect(server.calls.subscribeEvents).not.toHaveBeenCalled()
    })

    it.each([
      [{kind: 'http', status: 413} as const, 'http 413'],
      [{kind: 'http', status: 404} as const, 'http 404'],
      [{kind: 'auth', status: 401} as const, 'auth 401'],
      [{kind: 'http', status: 400} as const, 'http 400'],
      [{kind: 'aborted'} as const, 'aborted'],
    ])('fails at once, without a retry or a prompt, on %j', async (error, detail) => {
      // #given
      const server = createFakeServer()
      server.calls.putInstructionEntry.mockResolvedValueOnce(failure(error))

      // #when
      const outcome = await runSync(server)

      // #then
      expect(outcome).toMatchObject({success: false})
      expect(outcome.error).toBe(`Failed to sync session instruction entry frobot-0-policy (PUT, ${detail}, 1 attempt)`)
      expect(server.calls.putInstructionEntry).toHaveBeenCalledTimes(1)
      expect(server.calls.deleteInstructionEntry).not.toHaveBeenCalled()
      expect(server.calls.prompt).not.toHaveBeenCalled()
    })

    it('fails before the prompt, naming the caller entry, when the policy lands and the caller write fails twice', async () => {
      // #given
      const server = createFakeServer()
      server.calls.putInstructionEntry
        .mockResolvedValueOnce(OK)
        .mockResolvedValueOnce(failure({kind: 'http', status: 500}))
        .mockResolvedValueOnce(failure({kind: 'http', status: 500}))

      // #when
      const outcome = await runSync(server, {caller: CALLER_MARKER})

      // #then
      expect(outcome).toMatchObject({success: false})
      expect(outcome.error).toBe('Failed to sync session instruction entry frobot-1-caller (PUT, http 500, 2 attempts)')
      expect(server.calls.putInstructionEntry).toHaveBeenCalledTimes(3)
      expect(server.calls.prompt).not.toHaveBeenCalled()
    })

    it('names the operation when removing the caller entry fails', async () => {
      // #given
      const server = createFakeServer()
      server.calls.deleteInstructionEntry.mockResolvedValueOnce(failure({kind: 'http', status: 401}))

      // #when
      const outcome = await runSync(server)

      // #then
      expect(outcome.error).toBe(
        'Failed to sync session instruction entry frobot-1-caller (DELETE, http 401, 1 attempt)',
      )
      expect(server.calls.prompt).not.toHaveBeenCalled()
    })

    it('reports a deadline that expires during the sync as the execution timeout and writes nothing more', async () => {
      // #given a policy write that never answers
      const server = createFakeServer()
      server.calls.putInstructionEntry.mockReturnValueOnce(new Promise<never>(() => undefined))

      // #when
      const result = executeOpenCodeV2(
        {...promptOptions(), systemPromptAppend: CALLER_MARKER},
        logger,
        {agent: null, model: null, timeoutMs: 3_000},
        handle(),
        undefined,
        server.client,
      )
      await advance(8_000)

      // #then
      const outcome = await result
      expect(outcome).toMatchObject({success: false, exitCode: 130})
      expect(outcome.error).toContain('timed out')
      expect(server.calls.putInstructionEntry).toHaveBeenCalledTimes(1)
      expect(server.calls.deleteInstructionEntry).not.toHaveBeenCalled()
      expect(server.calls.prompt).not.toHaveBeenCalled()
    })

    it('does not retry a write that fails after the deadline fired', async () => {
      // #given a policy write that fails with a 5xx only after the deadline
      const server = createFakeServer()
      // The fixture types its mocks as bare `vi.fn`, whose implementation slot lint reads as a void callback.
      // eslint-disable-next-line @typescript-eslint/no-misused-promises
      server.calls.putInstructionEntry.mockImplementationOnce(http503OnAbort)

      // #when
      const result = executeOpenCodeV2(
        promptOptions(),
        logger,
        {agent: null, model: null, timeoutMs: 3_000},
        handle(),
        undefined,
        server.client,
      )
      await advance(8_000)

      // #then
      expect(await result).toMatchObject({success: false, exitCode: 130})
      expect(server.calls.putInstructionEntry).toHaveBeenCalledTimes(1)
      expect(server.calls.prompt).not.toHaveBeenCalled()
    })

    it('puts neither the policy nor the caller text in a failure message or a log line', async () => {
      // #given a caller write that fails twice
      const server = createFakeServer()
      server.calls.putInstructionEntry
        .mockResolvedValueOnce(OK)
        .mockResolvedValueOnce(failure({kind: 'http', status: 500}))
        .mockResolvedValueOnce(failure({kind: 'http', status: 500}))

      // #when
      const outcome = await runSync(server, {caller: CALLER_MARKER})

      // #then
      expect(outcome.success).toBe(false)
      const everything = `${outcome.error ?? ''}${loggedText(logger)}`
      expect(everything).toContain('frobot-1-caller')
      expect(everything).not.toContain(POLICY_MARKER)
      expect(everything).not.toContain(CALLER_MARKER)
    })
  })

  it('excludes reasoning from the response text', async () => {
    // #given
    const server = createFakeServer({
      onPrompt: (_, pipe) => {
        pipe.push(STARTED)
        for (const item of REASONING_FRAMES) pipe.push(item)
        succeedWithText(pipe)
      },
    })

    // #when
    const result = executeOpenCodeV2(
      promptOptions(),
      logger,
      {agent: null, model: null, timeoutMs: 60_000},
      handle(),
      undefined,
      server.client,
    )
    await advance(2_000)
    await result

    // #then
    const written = JSON.stringify(consoleMock.outputTextContent.mock.calls)
    expect(written).toContain('all done')
    expect(written).not.toContain('PRIVATE CHAIN OF THOUGHT')
  })

  it('continues an existing session and sets its model and agent through the session routes', async () => {
    // #given
    const server = createFakeServer({onPrompt: (_, pipe) => succeedWithText(pipe)})

    // #when
    const result = executeOpenCodeV2(
      promptOptions(),
      logger,
      {
        agent: 'plan',
        model: {providerID: 'anthropic', modelID: 'm'},
        timeoutMs: 60_000,
        continueSessionId: ROOT_SESSION_ID,
      },
      handle(),
      undefined,
      server.client,
    )
    await advance(2_000)

    // #then
    expect(await result).toMatchObject({success: true, sessionId: ROOT_SESSION_ID})
    expect(server.calls.createSession).not.toHaveBeenCalled()
    expect(server.calls.switchModel).toHaveBeenCalledWith(
      expect.objectContaining({sessionId: ROOT_SESSION_ID, model: {providerID: 'anthropic', modelID: 'm'}}),
    )
    expect(server.calls.switchAgent).toHaveBeenCalledWith(
      expect.objectContaining({sessionId: ROOT_SESSION_ID, agent: 'plan'}),
    )
  })

  it('cancels a question form at once and the run still completes', async () => {
    // #given
    const server = createFakeServer({
      onPrompt: (_, pipe) => {
        pipe.push(STARTED)
        pipe.push(QUESTION_FORM_CREATED_FRAME)
        pipe.push(SUCCEEDED)
      },
    })

    // #when
    const result = executeOpenCodeV2(
      promptOptions(),
      logger,
      {agent: null, model: null, timeoutMs: 60_000},
      handle(),
      undefined,
      server.client,
    )
    await advance(2_000)

    // #then
    expect(await result).toMatchObject({success: true})
    expect(server.calls.cancelForm).toHaveBeenCalledWith(expect.objectContaining({formId: QUESTION_FORM_ID}))
  })

  it('logs a form cancel that fails and the run still completes', async () => {
    // #given
    const server = createFakeServer({
      onPrompt: (_, pipe) => {
        pipe.push(STARTED)
        pipe.push(QUESTION_FORM_CREATED_FRAME)
        pipe.push(SUCCEEDED)
      },
    })
    server.calls.cancelForm.mockResolvedValue({success: false, error: {kind: 'http', status: 500}})

    // #when
    const result = executeOpenCodeV2(
      promptOptions(),
      logger,
      {agent: null, model: null, timeoutMs: 60_000},
      handle(),
      undefined,
      server.client,
    )
    await advance(2_000)

    // #then
    expect(await result).toMatchObject({success: true})
    expect(logger.warning).toHaveBeenCalledWith(
      'Failed to cancel OpenCode V2 form; the run continues',
      expect.objectContaining({error: 'Form cancel failed: http 500'}),
    )
  })

  it('rejects a permission ask with a message, which is what keeps the run going', async () => {
    // #given an upstream that behaves as OpenCode 2.2.5 does (fro-bot/agent#2001): a reject with a message fails only
    // the tool and the turn goes on to succeed; a bare reject interrupts the execution (`shutdown`)
    let eventPipe: EventPipe | undefined
    const server = createFakeServer({
      onPrompt: (_, pipe) => {
        eventPipe = pipe
        pipe.push(STARTED)
        pipe.push(
          frame('permission.asked', {
            id: 'per_1',
            sessionID: ROOT_SESSION_ID,
            action: 'external_directory',
            resources: ['/etc/hosts'],
          }),
        )
      },
    })
    // Sync on purpose: the loop awaits the reply, and a plain value awaits the same as a promise.
    const upstreamReply = (input: {message?: string}): {success: true; data: undefined} => {
      eventPipe?.push(frame('permission.replied', {sessionID: ROOT_SESSION_ID, requestID: 'per_1', reply: 'reject'}))
      if (input.message === undefined || input.message === '') {
        eventPipe?.push(
          frame('session.step.failed', {
            sessionID: ROOT_SESSION_ID,
            assistantMessageID: 'msg_1',
            error: {type: 'aborted', message: 'Step interrupted'},
          }),
        )
        eventPipe?.push(frame('session.execution.interrupted', {sessionID: ROOT_SESSION_ID, reason: 'shutdown'}))
      } else {
        eventPipe?.push(
          frame('session.tool.failed', {
            sessionID: ROOT_SESSION_ID,
            assistantMessageID: 'msg_1',
            id: 'call_1',
            error: {type: 'permission.rejected', message: input.message},
            executed: false,
          }),
        )
        eventPipe?.push(SUCCEEDED)
      }
      return {success: true, data: undefined}
    }
    server.calls.replyPermission.mockImplementation(upstreamReply)

    // #when
    const result = executeOpenCodeV2(
      promptOptions(),
      logger,
      {agent: null, model: null, timeoutMs: 60_000},
      handle(),
      undefined,
      server.client,
    )
    await advance(2_000)

    // #then
    expect(await result).toMatchObject({success: true})
    expect(server.calls.replyPermission).toHaveBeenCalledTimes(1)
    expect(server.calls.replyPermission.mock.calls[0]?.[0]).toMatchObject({
      sessionId: ROOT_SESSION_ID,
      requestId: 'per_1',
      decision: 'reject',
      message: "This automated run does not allow this action. Don't retry it; continue without it.",
    })
  })

  describe('a stream that does not connect', () => {
    it('is retried on a fresh stream: the prompt is sent once and the run succeeds', async () => {
      // #given the first stream is silent and the second connects
      const server = createFakeServer({silentFirstStream: true, onPrompt: (_, pipe) => succeedWithText(pipe)})

      // #when
      const result = executeOpenCodeV2(
        promptOptions(),
        logger,
        {agent: null, model: null, timeoutMs: 120_000},
        handle(),
        undefined,
        server.client,
      )
      await advance(EVENT_STREAM_CONNECT_TIMEOUT_MS + 2_100 + (RETRY_DELAYS_MS[0] ?? 0) + 5_000)

      // #then
      expect(await result).toMatchObject({success: true})
      expect(server.calls.subscribeEvents).toHaveBeenCalledTimes(2)
      expect(server.calls.prompt).toHaveBeenCalledTimes(1)
    })

    it('fails as a transport error once the retries are exhausted, never sending the prompt', async () => {
      // #given every stream ends before it connects
      const server = createFakeServer({endWithoutConnect: true})

      // #when
      const result = executeOpenCodeV2(
        promptOptions(),
        logger,
        {agent: null, model: null, timeoutMs: 600_000},
        handle(),
        undefined,
        server.client,
      )
      const delays = RETRY_DELAYS_MS.slice(0, MAX_LLM_RETRIES - 1).reduce((total, delay) => total + delay, 0)
      await advance(MAX_LLM_RETRIES * 2_100 + delays + 5_000)

      // #then
      const outcome = await result
      expect(outcome.success).toBe(false)
      expect(outcome.llmError?.type).toBe('llm_fetch_error')
      expect(outcome.error).toContain('ended before it connected')
      expect(server.calls.subscribeEvents).toHaveBeenCalledTimes(MAX_LLM_RETRIES)
      expect(server.calls.prompt).not.toHaveBeenCalled()
    })
  })

  describe('failures', () => {
    it('resends the original prompt after a retryable submission failure', async () => {
      // #given the first prompt call answers 503
      const server = createFakeServer({
        promptResults: [{kind: 'http', status: 503}],
        onPrompt: (_, pipe) => succeedWithText(pipe),
      })

      // #when
      const result = executeOpenCodeV2(
        promptOptions(),
        logger,
        {agent: null, model: null, timeoutMs: 120_000},
        handle(),
        undefined,
        server.client,
      )
      await advance(2_000 + (RETRY_DELAYS_MS[0] ?? 0) + 5_000)

      // #then
      expect(await result).toMatchObject({success: true})
      expect(server.calls.prompt).toHaveBeenCalledTimes(2)
      expect(server.calls.prompt.mock.calls[1]?.[0]).toMatchObject({text: 'Built prompt'})
    })

    describe('a prompt acknowledgment that is lost', () => {
      const lost = {kind: 'network', message: 'socket hang up'} as const

      it('never sends the prompt again, fails the run, and reports the send as uncertain', async () => {
        // #given the connection fails after the prompt may have reached the server
        const server = createFakeServer({promptResults: [lost], onPrompt: (_, pipe) => succeedWithText(pipe)})

        // #when
        const result = executeOpenCodeV2(
          promptOptions(),
          logger,
          {agent: null, model: null, timeoutMs: 120_000},
          handle(),
          undefined,
          server.client,
        )
        await advance(15_000)

        // #then one POST, a failed run, and the flag the caller declines the save on
        expect(await result).toMatchObject({success: false, exitCode: 1, sendUncertain: true})
        expect(server.calls.prompt).toHaveBeenCalledTimes(1)
      })

      it('does not resend it either when a retryable turn failure arrives alongside, and that failure was observed', async () => {
        // #given the acknowledgment is lost, and the root (which the prompt did start) fails with a retryable error
        const competing = vi.fn()
        const server = createFakeServer({
          promptResults: [lost],
          onFailedPrompt: (attempt, pipe) => {
            competing(attempt)
            pipe.push(STARTED)
            pipe.push(
              frame('session.execution.failed', {
                sessionID: ROOT_SESSION_ID,
                error: {type: 'provider.transport', message: 'socket hang up'},
              }),
            )
          },
        })

        // #when
        const result = executeOpenCodeV2(
          promptOptions(),
          logger,
          {agent: null, model: null, timeoutMs: 120_000},
          handle(),
          undefined,
          server.client,
        )
        await advance(15_000)

        // #then the competing event was emitted and read: the reported cause is the session's own retryable-classified
        // failure (not the submission failure alone), and still nothing was resent
        const outcome = await result
        expect(competing).toHaveBeenCalledWith(1)
        expect(outcome).toMatchObject({success: false, sendUncertain: true, llmError: {type: 'llm_fetch_error'}})
        expect(outcome.error).toContain('type=provider.transport')
        expect(server.calls.prompt).toHaveBeenCalledTimes(1)
      })

      it('retries a failure that happened before the send: the event subscription', async () => {
        // #given the first subscription fails before any prompt is sent
        const server = createFakeServer({
          subscribeResults: [{kind: 'network', message: 'connection refused'}],
          onPrompt: (_, pipe) => succeedWithText(pipe),
        })

        // #when
        const result = executeOpenCodeV2(
          promptOptions(),
          logger,
          {agent: null, model: null, timeoutMs: 120_000},
          handle(),
          undefined,
          server.client,
        )
        await advance(10_000 + (RETRY_DELAYS_MS[0] ?? 0))

        // #then it resubscribed and sent the prompt once
        const outcome = await result
        expect(outcome).toMatchObject({success: true})
        expect(outcome).not.toHaveProperty('sendUncertain')
        expect(server.calls.subscribeEvents).toHaveBeenCalledTimes(2)
        expect(server.calls.prompt).toHaveBeenCalledTimes(1)
      })

      it('keeps the existing handling of an explicit rejection: a 429 is retried, an auth failure is not', async () => {
        // #given
        const rateLimited = createFakeServer({
          promptResults: [{kind: 'http', status: 429}],
          onPrompt: (_, pipe) => succeedWithText(pipe),
        })
        const refused = createFakeServer({promptResults: [{kind: 'auth', status: 401}]})
        const run = async (server: typeof rateLimited) =>
          executeOpenCodeV2(
            promptOptions(),
            logger,
            {agent: null, model: null, timeoutMs: 120_000},
            handle(),
            undefined,
            server.client,
          )

        // #when
        const first = run(rateLimited)
        const second = run(refused)
        await advance(10_000 + (RETRY_DELAYS_MS[0] ?? 0))

        // #then neither is reported as an uncertain send
        const [limited, auth] = await Promise.all([first, second])
        expect(limited).toMatchObject({success: true})
        expect(rateLimited.calls.prompt).toHaveBeenCalledTimes(2)
        expect(auth).toMatchObject({success: false})
        expect(auth).not.toHaveProperty('sendUncertain')
        expect(refused.calls.prompt).toHaveBeenCalledTimes(1)
      })
    })

    it('does not retry an auth failure of the prompt route', async () => {
      // #given
      const server = createFakeServer({promptResults: [{kind: 'auth', status: 401}]})

      // #when
      const result = executeOpenCodeV2(
        promptOptions(),
        logger,
        {agent: null, model: null, timeoutMs: 60_000},
        handle(),
        undefined,
        server.client,
      )
      await advance(2_000)

      // #then
      expect(await result).toMatchObject({success: false, exitCode: 1})
      expect(server.calls.prompt).toHaveBeenCalledTimes(1)
    })

    it('maps a provider auth failure to its class and stops without a retry', async () => {
      // #given
      const server = createFakeServer({
        onPrompt: (_, pipe) => {
          pipe.push(STARTED)
          pipe.push(
            frame('session.execution.failed', {
              sessionID: ROOT_SESSION_ID,
              error: {type: 'provider.auth', message: 'invalid x-api-key sk-live-secret', status: 401},
            }),
          )
        },
      })

      // #when
      const result = executeOpenCodeV2(
        promptOptions(),
        logger,
        {agent: null, model: null, timeoutMs: 60_000},
        handle(),
        undefined,
        server.client,
      )
      await advance(3_000)
      const outcome = await result

      // #then
      expect(outcome.success).toBe(false)
      expect(outcome.llmError?.type).toBe('provider_auth_error')
      expect(JSON.stringify(outcome)).not.toContain('sk-live-secret')
      expect(server.calls.prompt).toHaveBeenCalledTimes(1)
    })

    it('ends the run on a failed turn after the send instead of prompting again, keeping the failure class', async () => {
      // #given a turn that fails with a transport error the provider layer already retried (V2 retries those itself)
      const server = createFakeServer({
        onPrompt: (_, pipe) => {
          pipe.push(STARTED)
          pipe.push(
            frame('session.execution.failed', {
              sessionID: ROOT_SESSION_ID,
              error: {type: 'provider.transport', message: 'socket hang up'},
            }),
          )
        },
      })

      // #when
      const result = executeOpenCodeV2(
        promptOptions(),
        logger,
        {agent: null, model: null, timeoutMs: 120_000},
        handle(),
        createOwnershipLedger(),
        server.client,
      )
      await advance(3_000 + (RETRY_DELAYS_MS[0] ?? 0) + 5_000)

      // #then one prompt only; the failure is reported as it always was, and the job re-run is the retry
      const outcome = await result
      expect(outcome).toMatchObject({success: false, exitCode: 1, llmError: {type: 'llm_fetch_error'}})
      expect(outcome).not.toHaveProperty('sendUncertain')
      expect(server.calls.prompt).toHaveBeenCalledTimes(1)
      expect(server.calls.interrupt).not.toHaveBeenCalled()
    })

    it('fails the run when an owned session moves, and interrupts the root', async () => {
      // #given
      const server = createFakeServer({
        onPrompt: (_, pipe) => {
          pipe.push(STARTED)
          pipe.push(frame('session.moved', {sessionID: ROOT_SESSION_ID, location: {directory: '/elsewhere'}}))
        },
      })

      // #when
      const result = executeOpenCodeV2(
        promptOptions(),
        logger,
        {agent: null, model: null, timeoutMs: 60_000},
        handle(),
        undefined,
        server.client,
      )
      await advance(3_000)

      // #then
      expect(await result).toMatchObject({success: false})
      expect(server.calls.interrupt).toHaveBeenCalledWith(expect.objectContaining({sessionId: ROOT_SESSION_ID}))
    })
  })

  describe('the deadline', () => {
    it('interrupts the root through the interrupt route and reports a timeout', async () => {
      // #given a turn that starts and never ends
      const server = createFakeServer({onPrompt: (_, pipe) => pipe.push(STARTED)})

      // #when
      const result = executeOpenCodeV2(
        promptOptions(),
        logger,
        {agent: null, model: null, timeoutMs: 3_000},
        handle(),
        undefined,
        server.client,
      )
      await advance(8_000)

      // #then
      const outcome = await result
      expect(outcome).toMatchObject({success: false, exitCode: 130, sessionId: ROOT_SESSION_ID})
      expect(outcome.error).toContain('timed out')
      expect(server.calls.interrupt).toHaveBeenCalledTimes(1)
      expect(server.calls.interrupt).toHaveBeenCalledWith(expect.objectContaining({sessionId: ROOT_SESSION_ID}))
    })

    it('adds what the root was doing to the execution span, once, in the same tick as the timeout line', async () => {
      // #given a turn that starts, begins a compaction, and never ends, and a span to trace it on
      const server = createFakeServer({
        onPrompt: (_, pipe) => {
          pipe.push(STARTED)
          pipe.push(frame('session.compaction.started', {sessionID: ROOT_SESSION_ID, reason: 'auto'}))
        },
      })
      const addEvent = vi.fn()

      // #when
      const result = executeOpenCodeV2(
        promptOptions(),
        logger,
        {agent: null, model: null, timeoutMs: 3_000},
        handle(),
        undefined,
        server.client,
        {addEvent} as unknown as LifecycleSpan,
      )
      await advance(8_000)
      await result

      // #then
      expect(addEvent).toHaveBeenCalledTimes(1)
      expect(addEvent).toHaveBeenCalledWith(
        'deadline.diagnostics',
        expect.objectContaining({
          'fro_bot.compaction': 'started-not-ended',
          'fro_bot.waiting_on': 'execution-not-ended',
        }),
      )
    })

    it('reports the same without a span: the line is logged and nothing else is needed', async () => {
      // #given a turn that never ends, and no span (an untraced run, or a caller that passes none)
      const server = createFakeServer({onPrompt: (_, pipe) => pipe.push(STARTED)})

      // #when
      const result = executeOpenCodeV2(
        promptOptions(),
        logger,
        {agent: null, model: null, timeoutMs: 3_000},
        handle(),
        undefined,
        server.client,
      )
      await advance(8_000)
      await result

      // #then
      expect(vi.mocked(logger.warning).mock.calls.filter(([m]) => m === 'Execution deadline diagnostics')).toHaveLength(
        1,
      )
    })

    it('does not interrupt for a failure that was not the deadline', async () => {
      // #given
      const server = createFakeServer({
        onPrompt: (_, pipe) => {
          pipe.push(STARTED)
          pipe.push(
            frame('session.execution.failed', {
              sessionID: ROOT_SESSION_ID,
              error: {type: 'provider.invalid-request', message: 'bad'},
            }),
          )
        },
      })

      // #when
      const result = executeOpenCodeV2(
        promptOptions(),
        logger,
        {agent: null, model: null, timeoutMs: 60_000},
        handle(),
        undefined,
        server.client,
      )
      await advance(3_000)
      await result

      // #then
      expect(server.calls.interrupt).not.toHaveBeenCalled()
    })
  })
})

describe('replyToPermissionAskV2', () => {
  const request = {requestId: 'per_9', sessionId: 'ses_1', action: 'edit', resources: []}

  it('sends reject and nothing else', async () => {
    // #given
    const server = createFakeServer()

    // #when
    await replyToPermissionAskV2(server.client, request)

    // #then
    const decisions = server.calls.replyPermission.mock.calls.map(call => (call[0] as {decision: string}).decision)
    expect(decisions).toEqual(['reject'])
    expect(decisions).not.toContain('once')
    expect(decisions).not.toContain('always')
  })

  it('sends the exact automation message with the reject, so the turn continues', async () => {
    // #given
    const server = createFakeServer()

    // #when
    await replyToPermissionAskV2(server.client, request)

    // #then — a bare reject would interrupt the execution upstream
    expect(server.calls.replyPermission.mock.calls[0]?.[0]).toMatchObject({
      decision: 'reject',
      message: "This automated run does not allow this action. Don't retry it; continue without it.",
    })
  })

  it('tries twice, then reports the failure, still sending reject each time', async () => {
    // #given
    const server = createFakeServer()
    server.calls.replyPermission.mockResolvedValue({success: false, error: {kind: 'http', status: 500}})

    // #when / #then
    await expect(replyToPermissionAskV2(server.client, request)).rejects.toThrow('failed after 2 attempt(s): http 500')
    expect(server.calls.replyPermission).toHaveBeenCalledTimes(2)
    for (const call of server.calls.replyPermission.mock.calls) {
      expect((call[0] as {decision: string}).decision).toBe('reject')
    }
  })

  it('succeeds on the second attempt after a thrown first one', async () => {
    // #given
    const server = createFakeServer()
    server.calls.replyPermission.mockRejectedValueOnce(new Error('aborted by timeout'))

    // #when / #then
    await expect(replyToPermissionAskV2(server.client, request)).resolves.toBeUndefined()
    expect(server.calls.replyPermission).toHaveBeenCalledTimes(2)
  })
})

describe('cancelFormV2 and interruptRootSession', () => {
  it('rejects when the cancel fails so the stream can log it', async () => {
    // #given
    const server = createFakeServer()
    server.calls.cancelForm.mockResolvedValue({success: false, error: {kind: 'network', message: 'down'}})

    // #when / #then
    await expect(cancelFormV2(server.client, {formId: 'frm_1', sessionId: TEXT_SESSION_ID})).rejects.toThrow(
      'Form cancel failed: network',
    )
  })

  it('never reads {interrupted: false} as a stop and never throws', async () => {
    // #given
    const server = createFakeServer({interruptResult: {interrupted: false}})
    const logger = createMockLogger()

    // #when
    await interruptRootSession(server.client, 'ses_1', logger)

    // #then
    expect(logger.debug).toHaveBeenCalledWith('OpenCode V2 session interrupt found nothing active', {
      sessionId: 'ses_1',
    })
  })

  it('logs an interrupt that fails and carries on', async () => {
    // #given
    const server = createFakeServer()
    server.calls.interrupt.mockResolvedValue({success: false, error: {kind: 'http', status: 500}})
    const logger = createMockLogger()

    // #when
    await interruptRootSession(server.client, 'ses_1', logger)

    // #then
    expect(logger.warning).toHaveBeenCalled()
  })
})
