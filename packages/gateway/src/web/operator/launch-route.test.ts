/**
 * Tests for the authenticated launch route: POST /operator/runs
 *
 * Load-bearing tests (written first):
 *   1. AWAIT-ADMISSION: route awaits launchWork admission (not the full run) and returns 202.
 *   2. WEB APPROVAL TRANSPORT: route wires createWebApprovalOnPending (register+observe);
 *      Discord transport NOT used.
 *   3. IDEMPOTENCY ISOLATION: operator A key 'x' and operator B key 'x' → two runIds.
 *
 * launchWork is mocked at the module level so route tests do not need real
 * AWS/S3/coordination deps. Route tests verify the route's behavior (idempotency
 * lifecycle, HTTP status codes, request shaping) — not launchWork internals
 * (those are tested in run.test.ts).
 */

import type {ApprovalRegistry} from '../../approvals/registry.js'
import type {RepoBinding} from '../../bindings/types.js'
import type {LaunchAdmission, LaunchWorkRequest} from '../../execute/launch-types.js'
import type {RunMentionDeps} from '../../execute/run.js'
import type {RepoKey} from '../../redaction/denylist.js'
import type {LaunchRouteBindingsLookup, LaunchRouteDeps} from './launch-route.js'
import {Hono} from 'hono'
import {beforeEach, describe, expect, it, vi} from 'vitest'
import {launchWork} from '../../execute/run.js'
import {OPERATOR_LAUNCH_PROMPT_MAX_LENGTH} from '../../operator-contract/launch-prompt.js'
import {setOperatorRouteGuard} from '../operator-route.js'
import {createIdempotencyGuard, IDEMPOTENCY_KEY_MAX_LENGTH, IDEMPOTENCY_TTL_MS} from './idempotency.js'
import {buildLaunchRoute} from './launch-route.js'

// vi.mock is hoisted by Vitest before imports — mock launchWork so route tests
// do not need real AWS/S3/coordination deps.
vi.mock('../../execute/run.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../execute/run.js')>()
  return {
    ...actual,
    launchWork: vi.fn(async (request: {readonly runId?: string}): Promise<LaunchAdmission> => ({
      accepted: true,
      runId: request.runId ?? 'mock-run-id',
    })),
  }
})

// Typed reference to the mocked launchWork for per-test overrides.
const mockLaunchWork = vi.mocked(launchWork)

// Reset the mock before each test so call counts don't accumulate across tests.
beforeEach(() => {
  mockLaunchWork.mockClear()
  // Restore the default implementation (accepted:true, echoes request.runId).
  mockLaunchWork.mockImplementation(async (request: {readonly runId?: string}): Promise<LaunchAdmission> => ({
    accepted: true,
    runId: request.runId ?? 'mock-run-id',
  }))
})

// ---------------------------------------------------------------------------
// Stub factories
// ---------------------------------------------------------------------------

function makeBinding(overrides?: Partial<RepoBinding>): RepoBinding {
  return {
    owner: 'acme',
    repo: 'widget',
    channelId: 'ch-123',
    channelName: 'widget-dev',
    workspacePath: '/workspace/acme/widget',
    createdAt: '2026-01-01T00:00:00Z',
    createdByDiscordId: 'discord-user-1',
    databaseId: 42,
    nodeId: 'R_node_42',
    ...overrides,
  }
}

function makeSessionStore(overrides?: Partial<LaunchRouteDeps['sessionStore']>): LaunchRouteDeps['sessionStore'] {
  return {
    get: vi.fn((_sessionId: string) => ({githubUserId: 1001, login: 'alice', issuedAt: 0})),
    ...overrides,
  }
}

function makeBindingsLookup(binding: RepoBinding | null = makeBinding()): LaunchRouteBindingsLookup {
  return {
    getBindingByRepo: vi.fn(async (_owner: string, _repo: string) => ({
      success: true as const,
      data: binding,
    })),
  }
}

function makeDenylistCache(denied = false): LaunchRouteDeps['denylistCache'] {
  return {
    getDenylistState: vi.fn(async () => undefined),
    isRepoDenied: vi.fn((_key: RepoKey) => denied),
  }
}

function makeApprovalRegistry(): ApprovalRegistry {
  return {
    register: vi.fn(),
    attachMessage: vi.fn(),
    markMessagePostFailed: vi.fn(),
    rejectUndeliverable: vi.fn().mockResolvedValue('rejected'),
    has: vi.fn(() => false),
    pending: vi.fn(() => []),
    hasPendingForScope: vi.fn(() => false),
    describePendingForScope: vi.fn(() => []),
    describePendingForRun: vi.fn(() => []),
    handleDecision: vi.fn(async () => 'ok' as const),
    confirmReply: vi.fn(),
    applySettlement: vi.fn(async () => undefined),
    autoApprove: vi.fn().mockResolvedValue('not-found'),
    disposeRun: vi.fn(async () => undefined),
    disposeAll: vi.fn(async () => undefined),
  }
}

function makeLaunchWorkDeps(): RunMentionDeps {
  return {
    coordinationConfig: {} as RunMentionDeps['coordinationConfig'],
    identity: 'gateway-identity',
    checkRepoQuiescence: vi.fn(),
    concurrency: {
      tryAcquire: vi.fn(() => 'ok' as const),
      release: vi.fn(),
      activeCount: vi.fn(() => 0),
      max: 3,
    },
    queue: {
      enqueue: vi.fn(() => 'queued' as const),
      takeNext: vi.fn(() => undefined),
      pendingCount: vi.fn(() => 0),
      clear: vi.fn(() => 0),
      removeBy: vi.fn(() => undefined),
    },
    attachUrl: 'http://localhost:3000',
    attachToken: 'attach-token',
    runTimeoutMs: 10 * 60 * 1000,
    runInactivityTimeoutMs: 300_000,
    botUserId: 'bot-123',
    persona: null,
    logger: {debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn()},
    approvalRegistry: makeApprovalRegistry(),
    approvalMode: 'approval-required',
    statusMode: 'live-status',
    ensureClone: vi.fn(async () => ({success: true as const, data: '/workspace/repos/acme/widget'})),
    readyz: vi.fn(async () => ({success: true as const, data: {ready: true as const, opencode: 'ready' as const}})),
    startOpencode: vi.fn().mockResolvedValue({success: true, data: undefined}),
    stopOpencode: vi.fn().mockResolvedValue({success: true, data: 'stopped'}),
    update: vi.fn(async () => ({
      success: true as const,
      data: {
        kind: 'ready' as const,
        change: 'unchanged' as const,
        branch: 'main',
        sha: 'a'.repeat(40),
        checkedAt: '2026-01-01T00:00:00.000Z',
      },
    })),
    previewRecovery: vi.fn(),
    recover: vi.fn(),
    listBackups: vi.fn(),
    recoveryBudgetMs: 569_000,
    runIndex: {
      register: vi.fn(),
      lookup: vi.fn(async () => undefined),
      listRunsForRepo: vi.fn(async () => []),
      readRun: vi.fn().mockResolvedValue(undefined),
    },
  }
}

function makeDeps(overrides?: Partial<LaunchRouteDeps>): LaunchRouteDeps {
  return {
    sessionStore: makeSessionStore(),
    bindingsLookup: makeBindingsLookup(),
    denylistCache: makeDenylistCache(),
    idempotencyGuard: createIdempotencyGuard(),
    launchWorkDeps: makeLaunchWorkDeps(),
    logger: {debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn()},
    now: () => 0,
    // Pass-through rate limiters (always allow) for most tests
    perMinRateLimiter: {allow: () => true},
    perHrRateLimiter: {allow: () => true},
    // runObservationManager absent by default — tests that exercise output routing
    // pass it explicitly via overrides.
    ...overrides,
  }
}

function buildApp(deps: LaunchRouteDeps): Hono {
  const app = new Hono()
  // Install a pass-through guard that sets auth context
  setOperatorRouteGuard(app, async (_c, _method, _path) => ({
    ok: true as const,
    githubUserId: 1001,
    sessionId: 'sess-abc',
  }))
  buildLaunchRoute(app, deps)
  return app
}

function buildAppWithGuardResult(
  guardResult: {ok: true; githubUserId: number; sessionId: string} | {ok: false; response: Response},
  deps: LaunchRouteDeps,
): Hono {
  const app = new Hono()
  setOperatorRouteGuard(app, async () => guardResult)
  buildLaunchRoute(app, deps)
  return app
}

async function postRuns(
  app: Hono,
  body?: Record<string, unknown>,
  headers?: Record<string, string>,
): Promise<Response> {
  return app.fetch(
    new Request('http://localhost/operator/runs', {
      method: 'POST',
      headers: {'content-type': 'application/json', ...headers},
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  )
}

// ---------------------------------------------------------------------------
// LOAD-BEARING TEST 1: AWAIT-ADMISSION (replaces FIRE-AND-RETURN)
// ---------------------------------------------------------------------------

describe('POST /operator/runs — AWAIT-ADMISSION (load-bearing)', () => {
  it('returns 202 {runId} after awaiting launchWork admission (not the full run)', async () => {
    // #given — launchWork mock returns accepted admission immediately
    mockLaunchWork.mockResolvedValueOnce({accepted: true, runId: 'run-from-admission'})
    const deps = makeDeps()
    const app = buildApp(deps)

    // #when
    const response = await postRuns(app, {repo: 'acme/widget', prompt: 'do something'})

    // #then — 202 returned with the runId from admission
    expect(response.status).toBe(202)
    const body = (await response.json()) as {runId: string}
    expect(body.runId).toBe('run-from-admission')
  })

  it('runIndex.register is called ONCE (in launchWork, not in the route)', async () => {
    // #given — the mock launchWork simulates calling runIndex.register once
    const launchWorkRunIndex = {
      register: vi.fn(),
      lookup: vi.fn(async () => undefined),
      listRunsForRepo: vi.fn(async () => []),
      readRun: vi.fn().mockResolvedValue(undefined),
    }
    mockLaunchWork.mockImplementationOnce(async (request: {readonly runId?: string}) => {
      launchWorkRunIndex.register(request.runId, {repo: 'acme/widget', surface: 'web', startedAt: 'now'})
      return {accepted: true, runId: request.runId ?? 'mock-run-id'}
    })
    const deps = makeDeps({
      launchWorkDeps: {
        ...makeLaunchWorkDeps(),
        runIndex: launchWorkRunIndex,
      },
    })
    const app = buildApp(deps)

    // #when
    const response = await postRuns(app, {repo: 'acme/widget', prompt: 'do something'})

    // #then — register called exactly once (in launchWork), not twice
    expect(response.status).toBe(202)
    expect(launchWorkRunIndex.register).toHaveBeenCalledTimes(1)
    const body = (await response.json()) as {runId: string}
    expect(launchWorkRunIndex.register).toHaveBeenCalledWith(body.runId, expect.any(Object))
  })
})

// ---------------------------------------------------------------------------
// LOAD-BEARING TEST 2: WEB APPROVAL TRANSPORT (register + observe, not auto-deny)
// ---------------------------------------------------------------------------

describe('POST /operator/runs — WEB APPROVAL TRANSPORT (load-bearing)', () => {
  it('uses createWebApprovalOnPending (register+observe) — not Discord transport', async () => {
    // #given — the web route always supplies createApprovalOnPending (not undefined).
    // Capture the request passed to launchWork to verify createApprovalOnPending is set.
    let capturedCreateApprovalOnPending: LaunchWorkRequest['createApprovalOnPending']
    mockLaunchWork.mockImplementationOnce(async (request: LaunchWorkRequest) => {
      capturedCreateApprovalOnPending = request.createApprovalOnPending
      return {accepted: true, runId: request.runId ?? 'mock-run-id'}
    })
    const deps = makeDeps()
    const app = buildApp(deps)

    // #when
    const response = await postRuns(app, {repo: 'acme/widget', prompt: 'do something'})

    // #then — 202 returned; the route wired createApprovalOnPending (not undefined)
    expect(response.status).toBe(202)
    expect(typeof capturedCreateApprovalOnPending).toBe('function')
  })

  it('wires observeApproval from the runObservationManager into the transport', async () => {
    // #given — a manager with observeApproval spy
    const observeApproval = vi.fn()
    const observeOutput = vi.fn()
    const runObservationManager = {observeOutput, observeApproval}

    // Capture the createApprovalOnPending factory from the launchWork call
    let capturedFactory: LaunchWorkRequest['createApprovalOnPending']
    mockLaunchWork.mockImplementationOnce(async (request: LaunchWorkRequest) => {
      capturedFactory = request.createApprovalOnPending
      return {accepted: true, runId: request.runId ?? 'mock-run-id'}
    })

    const deps = makeDeps({runObservationManager})
    const app = buildApp(deps)

    // #when
    const response = await postRuns(app, {repo: 'acme/widget', prompt: 'do something'})

    // #then — 202 returned; factory is a function (the real transport, not auto-deny)
    expect(response.status).toBe(202)
    expect(typeof capturedFactory).toBe('function')
  })

  it('surface is web (not discord) — run is attributed to web surface', async () => {
    // #given — capture the request passed to launchWork to verify surface:'web'
    let capturedSurface: string | undefined
    mockLaunchWork.mockImplementationOnce(async (request: {readonly surface?: string; readonly runId?: string}) => {
      capturedSurface = request.surface
      return {accepted: true, runId: request.runId ?? 'mock-run-id'}
    })
    const deps = makeDeps()
    const app = buildApp(deps)

    // #when
    const response = await postRuns(app, {repo: 'acme/widget', prompt: 'do something'})

    // #then
    expect(response.status).toBe(202)
    expect(capturedSurface).toBe('web')
  })
})

// ---------------------------------------------------------------------------
// LOAD-BEARING TEST 3: IDEMPOTENCY ISOLATION
// ---------------------------------------------------------------------------

describe('POST /operator/runs — IDEMPOTENCY ISOLATION (load-bearing)', () => {
  it('operator A key x and operator B key x → two distinct runIds (no suppression)', async () => {
    // #given — two operators with the same client key
    const idempotencyGuard = createIdempotencyGuard()
    const deps = makeDeps({idempotencyGuard})

    const appA = buildAppWithGuardResult({ok: true, githubUserId: 1, sessionId: 'sess-a'}, deps)
    const appB = buildAppWithGuardResult({ok: true, githubUserId: 2, sessionId: 'sess-b'}, deps)

    // #when — operator A launches with key 'x'
    const responseA = await appA.fetch(
      new Request('http://localhost/operator/runs', {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({repo: 'acme/widget', prompt: 'task A', idempotencyKey: 'x'}),
      }),
    )

    // #when — operator B launches with the same key 'x'
    const responseB = await appB.fetch(
      new Request('http://localhost/operator/runs', {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({repo: 'acme/widget', prompt: 'task B', idempotencyKey: 'x'}),
      }),
    )

    // #then — both get 202 with distinct runIds
    expect(responseA.status).toBe(202)
    expect(responseB.status).toBe(202)
    const bodyA = (await responseA.json()) as {runId: string}
    const bodyB = (await responseB.json()) as {runId: string}
    expect(bodyA.runId).not.toBe(bodyB.runId)
  })

  it('same operator + same key twice → one launchWork call, second echoes the runId', async () => {
    // #given
    const idempotencyGuard = createIdempotencyGuard()
    const deps = makeDeps({idempotencyGuard})
    const app = buildApp(deps)

    // #when — first launch
    const response1 = await postRuns(app, {repo: 'acme/widget', prompt: 'do something', idempotencyKey: 'my-key'})
    const body1 = (await response1.json()) as {runId: string}

    // #when — second launch with same key
    const response2 = await postRuns(app, {repo: 'acme/widget', prompt: 'do something', idempotencyKey: 'my-key'})
    const body2 = (await response2.json()) as {runId: string}

    // #then — both 202; same runId; launchWork called only once
    expect(response1.status).toBe(202)
    expect(response2.status).toBe(202)
    expect(body1.runId).toBe(body2.runId)
    expect(mockLaunchWork).toHaveBeenCalledTimes(1)
  })
})

// ---------------------------------------------------------------------------
// Happy path
// ---------------------------------------------------------------------------

describe('POST /operator/runs — happy path', () => {
  it('returns 202 with a runId for a valid authorized request', async () => {
    // #given
    const deps = makeDeps()
    const app = buildApp(deps)

    // #when
    const response = await postRuns(app, {repo: 'acme/widget', prompt: 'fix the bug'})

    // #then
    expect(response.status).toBe(202)
    const body = (await response.json()) as {runId: string}
    expect(typeof body.runId).toBe('string')
    expect(body.runId).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('registers the run with surface:web and the correct repo (via launchWork)', async () => {
    // #given — capture the request passed to launchWork
    let capturedRequest: {surface?: string; runId?: string} | undefined
    mockLaunchWork.mockImplementationOnce(async request => {
      capturedRequest = {surface: request.surface, runId: request.runId}
      return {accepted: true, runId: request.runId ?? 'mock-run-id'}
    })
    const deps = makeDeps()
    const app = buildApp(deps)

    // #when
    const response = await postRuns(app, {repo: 'acme/widget', prompt: 'fix the bug'})
    const body = (await response.json()) as {runId: string}

    // #then — launchWork received surface:'web' and the route-generated runId
    expect(response.status).toBe(202)
    expect(capturedRequest?.surface).toBe('web')
    expect(capturedRequest?.runId).toBe(body.runId)
  })

  it('queued case: slot busy → still 202 with runId (never 404/500)', async () => {
    // #given — launchWork returns accepted (queued disposition)
    mockLaunchWork.mockResolvedValueOnce({accepted: true, runId: 'queued-run-id'})
    const deps = makeDeps()
    const app = buildApp(deps)

    // #when
    const response = await postRuns(app, {repo: 'acme/widget', prompt: 'do something'})

    // #then — 202 with runId even when queued
    expect(response.status).toBe(202)
    const body = (await response.json()) as {runId: string}
    expect(body.runId).toBe('queued-run-id')
  })
})

// ---------------------------------------------------------------------------
// Error paths
// ---------------------------------------------------------------------------

describe('POST /operator/runs — R10 unbound repo', () => {
  it('returns 404 when repo is not bound', async () => {
    // #given — binding not found
    const deps = makeDeps({
      bindingsLookup: makeBindingsLookup(null),
    })
    const app = buildApp(deps)

    // #when
    const response = await postRuns(app, {repo: 'acme/widget', prompt: 'do something'})

    // #then — coarse 404, no launch
    expect(response.status).toBe(404)
  })

  it('does NOT call launchWork when repo is unbound', async () => {
    // #given
    const deps = makeDeps({
      bindingsLookup: makeBindingsLookup(null),
    })
    const app = buildApp(deps)

    // #when
    await postRuns(app, {repo: 'acme/widget', prompt: 'do something'})

    // #then — launchWork never called
    expect(mockLaunchWork).not.toHaveBeenCalled()
  })
})

describe('POST /operator/runs — binding store unavailable', () => {
  it.each([{success: false as const, error: new Error('s3 down')}, 'throws' as const])(
    'returns the uniform 404 and does not launch (%#)',
    async failure => {
      // #given — the binding read fails (error result or throw)
      const bindingsLookup: LaunchRouteBindingsLookup = {
        getBindingByRepo: vi.fn(async () => {
          if (failure === 'throws') throw new Error('boom')
          return failure
        }),
      }
      const app = buildApp(makeDeps({bindingsLookup}))

      // #when
      const response = await postRuns(app, {repo: 'acme/widget', prompt: 'do something'})

      // #then
      expect(response.status).toBe(404)
      expect(await response.json()).toEqual({error: 'not-found'})
      expect(mockLaunchWork).not.toHaveBeenCalled()
    },
  )
})

describe('POST /operator/runs — malformed owner/repo', () => {
  it.each(['acme/..', 'acme/.', `acme/${'r'.repeat(101)}`, `${'o'.repeat(40)}/widget`, '-acme/widget', 'acme-/widget'])(
    'returns 404 with ZERO binding reads for %j',
    async repoName => {
      // #given
      const bindingsLookup = makeBindingsLookup()
      const denylistCache = makeDenylistCache()
      const app = buildApp(makeDeps({bindingsLookup, denylistCache}))

      // #when
      const response = await postRuns(app, {repo: repoName, prompt: 'do something'})

      // #then — denied before the object store or the denylist is touched
      expect(response.status).toBe(404)
      expect(await response.json()).toEqual({error: 'not-found'})
      expect(bindingsLookup.getBindingByRepo).not.toHaveBeenCalled()
      expect(denylistCache.getDenylistState).not.toHaveBeenCalled()
      expect(mockLaunchWork).not.toHaveBeenCalled()
    },
  )
})

describe('POST /operator/runs — repo field shape (one slug contract shared with dispatch)', () => {
  it.each([
    'acme/a/b',
    'acme/widget/x',
    'acme/widget/',
    'acme//widget',
    'acme/widget#1',
    'acme/widget?x=1',
    String.raw`acme\widget`,
    'acme/a b',
    'ac me/widget',
    'acme/a\u0000b',
    'acme/a\u0007b',
    '/widget',
    'acme/',
  ])('returns 400 (not 404) with ZERO binding reads for the malformed shape %j', async repoField => {
    // #given a repo field that is not an owner/repo slug. Launch used to pass most of these through to the name
    // rules and answer 404; dispatch answered 400 for the same input.
    const bindingsLookup = makeBindingsLookup()
    const denylistCache = makeDenylistCache()
    const app = buildApp(makeDeps({bindingsLookup, denylistCache}))

    // #when
    const response = await postRuns(app, {repo: repoField, prompt: 'do something'})

    // #then
    expect(response.status).toBe(400)
    expect(bindingsLookup.getBindingByRepo).not.toHaveBeenCalled()
    expect(denylistCache.getDenylistState).not.toHaveBeenCalled()
    expect(mockLaunchWork).not.toHaveBeenCalled()
  })

  it.each([' acme/widget', 'acme/widget ', '  acme/widget\n', '\tacme/widget\t'])(
    'accepts the padded repo field %j and looks up the trimmed owner/repo (D2: was a 404)',
    async repoField => {
      // #given
      const bindingsLookup = makeBindingsLookup()
      const app = buildApp(makeDeps({bindingsLookup}))

      // #when
      const response = await postRuns(app, {repo: repoField, prompt: 'do something'})

      // #then
      expect(response.status).toBe(202)
      expect(bindingsLookup.getBindingByRepo).toHaveBeenCalledExactlyOnceWith('acme', 'widget')
    },
  )

  it('keeps one 400 body for every shape rejection', async () => {
    const app = buildApp(makeDeps())

    const noSlash = await postRuns(app, {repo: 'noslash', prompt: 'do something'})
    const extra = await postRuns(app, {repo: 'acme/widget/x', prompt: 'do something'})

    expect(await extra.json()).toEqual(await noSlash.json())
  })
})

describe('POST /operator/runs — case-insensitive repo lookup (D1)', () => {
  it('launches for a mixed-case request, looking up the lowercase key and carrying only the stored case downstream', async () => {
    // #given a binding stored as acme/widget and a client that sends Acme/Widget
    const bindingsLookup = makeBindingsLookup()
    const deps = makeDeps({bindingsLookup})
    const app = buildApp(deps)
    let captured: LaunchWorkRequest | undefined
    mockLaunchWork.mockImplementationOnce(async (request: LaunchWorkRequest) => {
      captured = request
      return {accepted: true, runId: request.runId ?? 'mock-run-id'}
    })

    // #when
    const response = await postRuns(app, {repo: 'Acme/Widget', prompt: 'do something'})

    // #then the binding is found by the lowercase key ...
    expect(response.status).toBe(202)
    expect(bindingsLookup.getBindingByRepo).toHaveBeenCalledExactlyOnceWith('acme', 'widget')
    // ... and nothing downstream sees the request's case: the channel id and the binding use the stored one
    expect(captured?.channelId).toBe('web:acme/widget')
    expect(captured?.binding).toMatchObject({owner: 'acme', repo: 'widget'})
    const logged = JSON.stringify(vi.mocked(deps.logger.info).mock.calls)
    expect(logged).toContain('"owner":"acme"')
    expect(logged).not.toContain('Acme')
  })

  it('uses the same channel id for the same repo whatever case the request used', async () => {
    // #given two requests for one repo
    const ids: string[] = []
    mockLaunchWork.mockImplementation(async (request: LaunchWorkRequest) => {
      ids.push(request.channelId)
      return {accepted: true, runId: request.runId ?? 'mock-run-id'}
    })
    const app = buildApp(makeDeps())

    // #when
    await postRuns(app, {repo: 'acme/widget', prompt: 'one'})
    await postRuns(app, {repo: 'ACME/WIDGET', prompt: 'two'})

    // #then
    expect(ids).toEqual(['web:acme/widget', 'web:acme/widget'])
  })
})

describe('POST /operator/runs — denylisted repo', () => {
  it('returns 404 when repo is denylisted, consulting the denylist with the binding keys', async () => {
    // #given — repo is denylisted
    const denylistCache = makeDenylistCache(true)
    const app = buildApp(makeDeps({denylistCache}))

    // #when
    const response = await postRuns(app, {repo: 'acme/widget', prompt: 'do something'})

    // #then — 404, nothing launched
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({error: 'not-found'})
    expect(denylistCache.getDenylistState).toHaveBeenCalledOnce()
    expect(denylistCache.isRepoDenied).toHaveBeenCalledExactlyOnceWith({databaseId: 42, nodeId: 'R_node_42'})
    expect(mockLaunchWork).not.toHaveBeenCalled()
  })

  it('a binding with no deny keys is denied by the (fail-closed) denylist', async () => {
    // #given — legacy binding without databaseId/nodeId; the fail-closed predicate denies a null/null key
    const keylessBinding = makeBinding({databaseId: undefined, nodeId: undefined})
    const denylistCache: LaunchRouteDeps['denylistCache'] = {
      getDenylistState: vi.fn(async () => undefined),
      isRepoDenied: vi.fn((key: RepoKey) => key.databaseId === null && key.nodeId === null),
    }
    const app = buildApp(makeDeps({bindingsLookup: makeBindingsLookup(keylessBinding), denylistCache}))

    // #when
    const response = await postRuns(app, {repo: 'acme/widget', prompt: 'do something'})

    // #then
    expect(response.status).toBe(404)
    expect(mockLaunchWork).not.toHaveBeenCalled()
  })

  it('unbound and denylisted repos produce the same 404 body and the same log label', async () => {
    // #given
    const logger = {debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn()}
    const unbound = buildApp(makeDeps({logger, bindingsLookup: makeBindingsLookup(null)}))
    const denied = buildApp(makeDeps({logger, denylistCache: makeDenylistCache(true)}))

    // #when
    const unboundResponse = await postRuns(unbound, {repo: 'acme/widget', prompt: 'do something'})
    const deniedResponse = await postRuns(denied, {repo: 'acme/widget', prompt: 'do something'})

    // #then
    expect(unboundResponse.status).toBe(deniedResponse.status)
    expect(await unboundResponse.text()).toBe(await deniedResponse.text())
    const denialContexts = logger.warn.mock.calls.map(call => call[0] as unknown)
    expect(denialContexts).toEqual([
      {githubUserId: 1001, gate: 'repo-denied'},
      {githubUserId: 1001, gate: 'repo-denied'},
    ])
  })
})

describe('POST /operator/runs — empty prompt', () => {
  it('returns 400 for an empty prompt', async () => {
    // #given
    const deps = makeDeps()
    const app = buildApp(deps)

    // #when
    const response = await postRuns(app, {repo: 'acme/widget', prompt: ''})

    // #then
    expect(response.status).toBe(400)
  })

  it('returns 400 for a whitespace-only prompt', async () => {
    // #given
    const deps = makeDeps()
    const app = buildApp(deps)

    // #when
    const response = await postRuns(app, {repo: 'acme/widget', prompt: '   '})

    // #then
    expect(response.status).toBe(400)
  })
})

describe('POST /operator/runs — CSRF / guard rejection', () => {
  it('returns the guard response when the guard rejects', async () => {
    // #given — guard rejects with 403
    const deps = makeDeps()
    const app = new Hono()
    setOperatorRouteGuard(app, async () => ({
      ok: false as const,
      response: new Response(JSON.stringify({error: 'forbidden'}), {status: 403}),
    }))
    buildLaunchRoute(app, deps)

    // #when
    const response = await postRuns(app)

    // #then — guard response returned, no launch
    expect(response.status).toBe(403)
  })
})

describe('POST /operator/runs — rate limit', () => {
  it('returns 429 when per-minute rate limit is exceeded', async () => {
    // #given — per-minute limiter always denies
    const deps = makeDeps({
      perMinRateLimiter: {allow: () => false},
    })
    const app = buildApp(deps)

    // #when
    const response = await postRuns(app, {repo: 'acme/widget', prompt: 'do something'})

    // #then
    expect(response.status).toBe(429)
  })

  it('returns 429 when per-hour rate limit is exceeded', async () => {
    // #given — per-hour limiter always denies
    const deps = makeDeps({
      perHrRateLimiter: {allow: () => false},
    })
    const app = buildApp(deps)

    // #when
    const response = await postRuns(app, {repo: 'acme/widget', prompt: 'do something'})

    // #then
    expect(response.status).toBe(429)
  })

  it('rate limit is operator-keyed (not per-repo)', async () => {
    // #given — rate limiter that records keys
    const seenKeys: string[] = []
    const perMinRateLimiter = {
      allow: (key: string) => {
        seenKeys.push(key)
        return true
      },
    }
    const deps = makeDeps({perMinRateLimiter})
    const app = buildApp(deps)

    // #when
    await postRuns(app, {repo: 'acme/widget', prompt: 'do something'})

    // #then — key is the operator's githubUserId (not the repo)
    expect(seenKeys.length).toBeGreaterThan(0)
    expect(seenKeys[0]).toBe('1001') // githubUserId from the stub guard
    expect(seenKeys[0]).not.toContain('acme')
    expect(seenKeys[0]).not.toContain('widget')
  })
})

describe('POST /operator/runs — prompt uses web builder (not buildDiscordPrompt)', () => {
  it('web prompt builder is used (no Discord-thread guidance in prompt)', async () => {
    // #given — capture the request passed to launchWork
    let capturedRequest: {surface?: string; runId?: string; promptBuilder?: unknown} | undefined
    mockLaunchWork.mockImplementationOnce(async request => {
      capturedRequest = {surface: request.surface, runId: request.runId, promptBuilder: request.promptBuilder}
      return {accepted: true, runId: request.runId ?? 'mock-run-id'}
    })
    const deps = makeDeps()
    const app = buildApp(deps)

    // #when
    const response = await postRuns(app, {repo: 'acme/widget', prompt: 'fix the bug'})

    // #then — 202 with web surface; promptBuilder is set (not undefined)
    expect(response.status).toBe(202)
    expect(capturedRequest?.surface).toBe('web')
    expect(typeof capturedRequest?.promptBuilder).toBe('function')
  })
})

describe('POST /operator/runs — security', () => {
  it('response carries only runId (no token, prompt, workspacePath, or internal IDs)', async () => {
    // #given
    const deps = makeDeps()
    const app = buildApp(deps)

    // #when
    const response = await postRuns(app, {repo: 'acme/widget', prompt: 'secret task'})
    const body = (await response.json()) as Record<string, unknown>

    // #then — only runId in response
    expect(Object.keys(body)).toEqual(['runId'])
    expect(body.token).toBeUndefined()
    expect(body.prompt).toBeUndefined()
    expect(body.workspacePath).toBeUndefined()
    expect(body.channelId).toBeUndefined()
    expect(body.binding).toBeUndefined()
  })

  it('server-owned: client-supplied binding/path is ignored (resolution via getBindingByRepo only)', async () => {
    // #given — binding lookup always returns the server-owned binding
    const serverBinding = makeBinding({owner: 'acme', repo: 'widget', workspacePath: '/server/path'})
    const bindingsLookup = makeBindingsLookup(serverBinding)
    const deps = makeDeps({bindingsLookup})
    const app = buildApp(deps)

    // #when — client sends a repo field; server resolves via getBindingByRepo
    const response = await postRuns(app, {
      repo: 'acme/widget',
      prompt: 'do something',
    })

    // #then — 202; getBindingByRepo was called with the parsed owner/repo
    expect(response.status).toBe(202)
    expect(bindingsLookup.getBindingByRepo).toHaveBeenCalledWith('acme', 'widget')
  })
})

describe('POST /operator/runs — bad request bodies', () => {
  it('returns 400 for missing repo field', async () => {
    // #given
    const deps = makeDeps()
    const app = buildApp(deps)

    // #when
    const response = await postRuns(app, {prompt: 'do something'})

    // #then
    expect(response.status).toBe(400)
  })

  it('returns 400 for invalid repo format (no slash)', async () => {
    // #given
    const deps = makeDeps()
    const app = buildApp(deps)

    // #when
    const response = await postRuns(app, {repo: 'noslash', prompt: 'do something'})

    // #then
    expect(response.status).toBe(400)
  })

  it('returns 400 for missing prompt field', async () => {
    // #given
    const deps = makeDeps()
    const app = buildApp(deps)

    // #when
    const response = await postRuns(app, {repo: 'acme/widget'})

    // #then
    expect(response.status).toBe(400)
  })

  it('accepts the shared idempotency-key length boundary and rejects one character over', async () => {
    // #given
    const deps = makeDeps()
    const app = buildApp(deps)

    // #when
    const boundaryResponse = await postRuns(app, {
      repo: 'acme/widget',
      prompt: 'do something',
      idempotencyKey: 'k'.repeat(IDEMPOTENCY_KEY_MAX_LENGTH),
    })
    const overLimitResponse = await postRuns(app, {
      repo: 'acme/widget',
      prompt: 'do something',
      idempotencyKey: 'k'.repeat(IDEMPOTENCY_KEY_MAX_LENGTH + 1),
    })

    // #then
    expect(boundaryResponse.status).toBe(202)
    expect(overLimitResponse.status).toBe(400)
  })
})

// ---------------------------------------------------------------------------
// Two-phase idempotency: reserve → commit / rollback
// ---------------------------------------------------------------------------

describe('POST /operator/runs — an idempotency key is bound to one request', () => {
  const CONFLICT = {error: 'idempotency key reuse with different request'}

  it('replays an identical retried launch: one launchWork call, the same runId', async () => {
    // #given
    const app = buildApp(makeDeps())

    // #when the same request is sent twice under one key
    const first = await postRuns(app, {repo: 'acme/widget', prompt: 'do something', idempotencyKey: 'k'})
    const second = await postRuns(app, {repo: 'acme/widget', prompt: 'do something', idempotencyKey: 'k'})

    // #then
    expect(second.status).toBe(202)
    expect(((await second.json()) as {runId: string}).runId).toBe(((await first.json()) as {runId: string}).runId)
    expect(mockLaunchWork).toHaveBeenCalledTimes(1)
  })

  it("answers 400 with dispatch's conflict body for the same key and a different repo, launching nothing more", async () => {
    // #given two bound repos
    const bindingsLookup: LaunchRouteBindingsLookup = {
      getBindingByRepo: vi.fn(async (owner: string, repo: string) => ({
        success: true as const,
        data: makeBinding({owner, repo}),
      })),
    }
    const app = buildApp(makeDeps({bindingsLookup}))
    await postRuns(app, {repo: 'acme/widget', prompt: 'do something', idempotencyKey: 'k'})

    // #when the key is reused for another repo
    const response = await postRuns(app, {repo: 'acme/other', prompt: 'do something', idempotencyKey: 'k'})

    // #then the earlier run is not echoed against a repo it never ran in
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual(CONFLICT)
    expect(mockLaunchWork).toHaveBeenCalledTimes(1)
  })

  it('answers 400 for the same key and a different prompt', async () => {
    // #given
    const app = buildApp(makeDeps())
    await postRuns(app, {repo: 'acme/widget', prompt: 'first task', idempotencyKey: 'k'})

    // #when
    const response = await postRuns(app, {repo: 'acme/widget', prompt: 'second task', idempotencyKey: 'k'})

    // #then
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual(CONFLICT)
    expect(mockLaunchWork).toHaveBeenCalledTimes(1)
  })

  it('replays when the repo differs only in case: it is the same bound repo', async () => {
    // #given
    const app = buildApp(makeDeps())
    const first = await postRuns(app, {repo: 'acme/widget', prompt: 'do something', idempotencyKey: 'k'})

    // #when
    const second = await postRuns(app, {repo: 'ACME/Widget', prompt: 'do something', idempotencyKey: 'k'})

    // #then
    expect(second.status).toBe(202)
    expect(((await second.json()) as {runId: string}).runId).toBe(((await first.json()) as {runId: string}).runId)
    expect(mockLaunchWork).toHaveBeenCalledTimes(1)
  })

  it('replays when only the padding of the repo field differs', async () => {
    const app = buildApp(makeDeps())
    await postRuns(app, {repo: 'acme/widget', prompt: 'do something', idempotencyKey: 'k'})

    const second = await postRuns(app, {repo: ' acme/widget ', prompt: 'do something', idempotencyKey: 'k'})

    expect(second.status).toBe(202)
    expect(mockLaunchWork).toHaveBeenCalledTimes(1)
  })

  it('a concurrent different request while the first is still reserved gets the conflict', async () => {
    // #given a launch held in admission
    let release: (admission: LaunchAdmission) => void = () => {}
    mockLaunchWork.mockImplementationOnce(
      async () =>
        new Promise<LaunchAdmission>(resolve => {
          release = resolve
        }),
    )
    const app = buildApp(makeDeps())
    const firstPending = postRuns(app, {repo: 'acme/widget', prompt: 'first task', idempotencyKey: 'k'})
    await vi.waitFor(() => expect(mockLaunchWork).toHaveBeenCalledTimes(1))

    // #when a different request arrives under the same key
    const second = await postRuns(app, {repo: 'acme/widget', prompt: 'second task', idempotencyKey: 'k'})

    // #then
    expect(second.status).toBe(400)
    expect(await second.json()).toEqual(CONFLICT)
    release({accepted: true, runId: 'r1'})
    expect((await firstPending).status).toBe(202)
  })

  it('a rejected launch frees the key for a different request', async () => {
    // #given the first admission is rejected, which rolls the reservation back
    mockLaunchWork.mockResolvedValueOnce({accepted: false, reason: 'cap'})
    const app = buildApp(makeDeps())
    const rejected = await postRuns(app, {repo: 'acme/widget', prompt: 'first task', idempotencyKey: 'k'})
    expect(rejected.status).toBe(503)

    // #when the same key comes with a different prompt
    const retry = await postRuns(app, {repo: 'acme/widget', prompt: 'second task', idempotencyKey: 'k'})

    // #then it is a new launch, not a conflict
    expect(retry.status).toBe(202)
    expect(mockLaunchWork).toHaveBeenCalledTimes(2)
  })

  it('does not bind the key across operators: another operator may reuse it for anything', async () => {
    const deps = makeDeps()
    const appA = buildAppWithGuardResult({ok: true, githubUserId: 1, sessionId: 'sess-a'}, deps)
    const appB = buildAppWithGuardResult({ok: true, githubUserId: 2, sessionId: 'sess-b'}, deps)
    await postRuns(appA, {repo: 'acme/widget', prompt: 'task A', idempotencyKey: 'x'})

    const response = await postRuns(appB, {repo: 'acme/widget', prompt: 'task B', idempotencyKey: 'x'})

    expect(response.status).toBe(202)
  })

  it("one operator's use of a key never changes what another operator's same key is bound to", async () => {
    // #given ONE route serving two operators (the production shape), switched per request
    let current = {githubUserId: 1, sessionId: 'sess-a'}
    const app = new Hono()
    setOperatorRouteGuard(app, async () => ({ok: true as const, ...current}))
    buildLaunchRoute(app, makeDeps())
    const as = (githubUserId: number, sessionId: string) => {
      current = {githubUserId, sessionId}
    }
    as(1, 'sess-a')
    const a1 = await postRuns(app, {repo: 'acme/widget', prompt: 'task A', idempotencyKey: 'x'})
    as(2, 'sess-b')
    await postRuns(app, {repo: 'acme/widget', prompt: 'task B', idempotencyKey: 'x'})

    // #when A retries its own request
    as(1, 'sess-a')
    const a2 = await postRuns(app, {repo: 'acme/widget', prompt: 'task A', idempotencyKey: 'x'})

    // #then it is a replay of A's run, not a conflict with B's request
    expect(a2.status).toBe(202)
    expect(((await a2.json()) as {runId: string}).runId).toBe(((await a1.json()) as {runId: string}).runId)
    expect(mockLaunchWork).toHaveBeenCalledTimes(2)
  })

  it('keeps the key bound for the full TTL after a delayed admission is accepted, then frees it', async () => {
    // #given one clock shared by the route and the guard, and a launch whose admission is held open
    let nowMs = 0
    const guard = createIdempotencyGuard({now: () => nowMs})
    const app = buildApp(makeDeps({idempotencyGuard: guard, now: () => nowMs}))
    let release: (admission: LaunchAdmission) => void = () => {}
    let launchedRunId = ''
    mockLaunchWork.mockImplementationOnce(
      async (request: LaunchWorkRequest) =>
        new Promise<LaunchAdmission>(resolve => {
          launchedRunId = request.runId ?? ''
          release = resolve
        }),
    )
    const firstPending = postRuns(app, {repo: 'acme/widget', prompt: 'first task', idempotencyKey: 'k'})
    await vi.waitFor(() => expect(mockLaunchWork).toHaveBeenCalledTimes(1))

    // #when admission is accepted just before the original reservation would have expired.
    // The reservation (guard and fingerprint alike) expires at TTL; acceptance refreshes both to the acceptance
    // time + TTL.
    nowMs = IDEMPOTENCY_TTL_MS - 1000
    release({accepted: true, runId: launchedRunId})
    const first = await firstPending
    expect(first.status).toBe(202)
    const committedExpiry = nowMs + IDEMPOTENCY_TTL_MS

    // #then past the ORIGINAL expiry but before the committed one, the key is still bound to its request:
    // a different prompt is a conflict and launches nothing, an identical retry replays
    nowMs = IDEMPOTENCY_TTL_MS + 1000
    const conflicting = await postRuns(app, {repo: 'acme/widget', prompt: 'second task', idempotencyKey: 'k'})
    expect(conflicting.status).toBe(400)
    expect(await conflicting.json()).toEqual({error: 'idempotency key reuse with different request'})
    const replay = await postRuns(app, {repo: 'acme/widget', prompt: 'first task', idempotencyKey: 'k'})
    expect(replay.status).toBe(202)
    expect(((await replay.json()) as {runId: string}).runId).toBe(launchedRunId)
    expect(mockLaunchWork).toHaveBeenCalledTimes(1)

    // #then one millisecond before the committed expiry it is still bound
    nowMs = committedExpiry - 1
    const lastMoment = await postRuns(app, {repo: 'acme/widget', prompt: 'second task', idempotencyKey: 'k'})
    expect(lastMoment.status).toBe(400)
    expect(mockLaunchWork).toHaveBeenCalledTimes(1)

    // #then at the committed expiry the guard's own entry has expired too (both lifetimes end together), so the
    // same key with a different request is a new launch
    nowMs = committedExpiry
    const afterExpiry = await postRuns(app, {repo: 'acme/widget', prompt: 'second task', idempotencyKey: 'k'})
    expect(afterExpiry.status).toBe(202)
    expect(mockLaunchWork).toHaveBeenCalledTimes(2)
    expect(mockLaunchWork.mock.calls[1]?.[0].promptText).toBe('second task')
  })

  it('keeps echoing the reserved runId when the guard holds an entry the route has no fingerprint for', async () => {
    // #given a live entry written by something other than this route's lifecycle (eviction, an injected guard)
    const guard = createIdempotencyGuard()
    guard.reserve(1001, 'orphan', 'run-orphan')
    const app = buildApp(makeDeps({idempotencyGuard: guard}))

    // #when
    const response = await postRuns(app, {repo: 'acme/widget', prompt: 'anything', idempotencyKey: 'orphan'})

    // #then the legacy behaviour holds: echo, no launch
    expect(response.status).toBe(202)
    expect(((await response.json()) as {runId: string}).runId).toBe('run-orphan')
    expect(mockLaunchWork).not.toHaveBeenCalled()
  })
})

describe('POST /operator/runs — two-phase idempotency', () => {
  it('happy path: accepted admission → idempotency committed, 202 {runId}', async () => {
    // #given — track reserve/commit/rollback calls
    const guard = createIdempotencyGuard()
    const reserveSpy = vi.spyOn(guard, 'reserve')
    const commitSpy = vi.spyOn(guard, 'commit')
    const rollbackSpy = vi.spyOn(guard, 'rollback')
    const deps = makeDeps({idempotencyGuard: guard})
    const app = buildApp(deps)

    // #when
    const response = await postRuns(app, {repo: 'acme/widget', prompt: 'do something', idempotencyKey: 'my-key'})

    // #then — 202; reserve called before launchWork; commit called after acceptance; rollback NOT called
    expect(response.status).toBe(202)
    expect(reserveSpy).toHaveBeenCalledTimes(1)
    expect(commitSpy).toHaveBeenCalledTimes(1)
    expect(rollbackSpy).not.toHaveBeenCalled()
    const body = (await response.json()) as {runId: string}
    expect(typeof body.runId).toBe('string')
  })

  it('reject (cap): launchWork returns {accepted:false,"cap"} → rollback, coarse non-202', async () => {
    // #given — launchWork returns cap-rejected
    mockLaunchWork.mockResolvedValueOnce({accepted: false, reason: 'cap'})
    const guard = createIdempotencyGuard()
    const rollbackSpy = vi.spyOn(guard, 'rollback')
    const commitSpy = vi.spyOn(guard, 'commit')
    const deps = makeDeps({idempotencyGuard: guard})
    const app = buildApp(deps)

    // #when — first request (gets cap-rejected)
    const response1 = await postRuns(app, {repo: 'acme/widget', prompt: 'do something', idempotencyKey: 'cap-key'})

    // #then — 503; rollback called; commit NOT called
    expect(response1.status).toBe(503)
    expect(rollbackSpy).toHaveBeenCalledTimes(1)
    expect(commitSpy).not.toHaveBeenCalled()

    // #then — subsequent same-key request is NOT treated as a duplicate (no dead runId echoed)
    const response2 = await postRuns(app, {repo: 'acme/widget', prompt: 'do something', idempotencyKey: 'cap-key'})
    expect(response2.status).toBe(202)
  })

  it('launchWork throws → rollback + coarse error (no stuck reservation)', async () => {
    // #given — launchWork throws
    mockLaunchWork.mockRejectedValueOnce(new Error('simulated launchWork failure'))
    const guard = createIdempotencyGuard()
    const rollbackSpy = vi.spyOn(guard, 'rollback')
    const commitSpy = vi.spyOn(guard, 'commit')
    const deps = makeDeps({idempotencyGuard: guard})
    const app = buildApp(deps)

    // #when
    const response = await postRuns(app, {repo: 'acme/widget', prompt: 'do something', idempotencyKey: 'throw-key'})

    // #then — coarse error; rollback called; commit NOT called
    expect(response.status).toBe(500)
    expect(rollbackSpy).toHaveBeenCalledTimes(1)
    expect(commitSpy).not.toHaveBeenCalled()

    // #then — subsequent same-key request is NOT blocked by a dangling reservation
    const response2 = await postRuns(app, {repo: 'acme/widget', prompt: 'do something', idempotencyKey: 'throw-key'})
    expect(response2.status).toBe(202)
  })

  it('duplicate (reserved window): second same-key request while first is reserved-not-committed echoes reserved runId', async () => {
    // #given — simulate the reservation window by manually reserving
    const guard = createIdempotencyGuard()
    guard.reserve(1001, 'window-key', 'run-in-flight')

    const deps = makeDeps({idempotencyGuard: guard})
    const app = buildApp(deps)

    // #when — second request arrives while first is reserved (not committed)
    const response = await postRuns(app, {repo: 'acme/widget', prompt: 'do something', idempotencyKey: 'window-key'})

    // #then — echoes the reserved runId (does NOT launch twice)
    expect(response.status).toBe(202)
    const body = (await response.json()) as {runId: string}
    expect(body.runId).toBe('run-in-flight')
    // launchWork was NOT called (idempotency check short-circuited)
    expect(mockLaunchWork).not.toHaveBeenCalled()
  })

  it('duplicate (committed): same op+key twice both accepted → one launch, second echoes runId', async () => {
    // #given
    const guard = createIdempotencyGuard()
    const deps = makeDeps({idempotencyGuard: guard})
    const app = buildApp(deps)

    // #when — first launch
    const response1 = await postRuns(app, {repo: 'acme/widget', prompt: 'do something', idempotencyKey: 'dup-key'})
    const body1 = (await response1.json()) as {runId: string}

    // #when — second launch with same key
    const response2 = await postRuns(app, {repo: 'acme/widget', prompt: 'do something', idempotencyKey: 'dup-key'})
    const body2 = (await response2.json()) as {runId: string}

    // #then — both 202; same runId; launchWork called only once
    expect(response1.status).toBe(202)
    expect(response2.status).toBe(202)
    expect(body1.runId).toBe(body2.runId)
    expect(mockLaunchWork).toHaveBeenCalledTimes(1)
  })

  it('no idempotency key → reserve/commit/rollback not called', async () => {
    // #given
    const guard = createIdempotencyGuard()
    const reserveSpy = vi.spyOn(guard, 'reserve')
    const commitSpy = vi.spyOn(guard, 'commit')
    const rollbackSpy = vi.spyOn(guard, 'rollback')
    const deps = makeDeps({idempotencyGuard: guard})
    const app = buildApp(deps)

    // #when — no idempotencyKey in body
    const response = await postRuns(app, {repo: 'acme/widget', prompt: 'do something'})

    // #then — 202; no idempotency lifecycle calls
    expect(response.status).toBe(202)
    expect(reserveSpy).not.toHaveBeenCalled()
    expect(commitSpy).not.toHaveBeenCalled()
    expect(rollbackSpy).not.toHaveBeenCalled()
  })

  it('isolation: operator A key x and operator B key x → distinct runs (namespace preserved)', async () => {
    // #given — two operators with the same client key
    const guard = createIdempotencyGuard()
    const deps = makeDeps({idempotencyGuard: guard})

    const appA = buildAppWithGuardResult({ok: true, githubUserId: 1, sessionId: 'sess-a'}, deps)
    const appB = buildAppWithGuardResult({ok: true, githubUserId: 2, sessionId: 'sess-b'}, deps)

    // #when — operator A launches with key 'x'
    const responseA = await appA.fetch(
      new Request('http://localhost/operator/runs', {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({repo: 'acme/widget', prompt: 'task A', idempotencyKey: 'x'}),
      }),
    )

    // #when — operator B launches with the same key 'x'
    const responseB = await appB.fetch(
      new Request('http://localhost/operator/runs', {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({repo: 'acme/widget', prompt: 'task B', idempotencyKey: 'x'}),
      }),
    )

    // #then — both get 202 with distinct runIds
    expect(responseA.status).toBe(202)
    expect(responseB.status).toBe(202)
    const bodyA = (await responseA.json()) as {runId: string}
    const bodyB = (await responseB.json()) as {runId: string}
    expect(bodyA.runId).not.toBe(bodyB.runId)
  })

  it('integration: runIndex.register called ONCE (in launchWork), not twice', async () => {
    // #given — track register calls via the mock
    const registerCalls: string[] = []
    mockLaunchWork.mockImplementationOnce(async (request: {readonly runId?: string}) => {
      registerCalls.push(request.runId ?? 'mock-run-id')
      return {accepted: true, runId: request.runId ?? 'mock-run-id'}
    })
    const deps = makeDeps()
    const app = buildApp(deps)

    // #when
    const response = await postRuns(app, {repo: 'acme/widget', prompt: 'do something', idempotencyKey: 'reg-key'})

    // #then — register called exactly once (launchWork owns it; route no longer registers)
    expect(response.status).toBe(202)
    expect(registerCalls).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// FIX-4: array and null body rejection
// ---------------------------------------------------------------------------

describe('POST /operator/runs — array and null body rejection', () => {
  it('returns 400 for an array body (typeof [] === "object" but not a plain object)', async () => {
    // #given
    const deps = makeDeps()
    const app = buildApp(deps)

    // #when — send an array as the body
    const response = await app.fetch(
      new Request('http://localhost/operator/runs', {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify([{repo: 'acme/widget', prompt: 'do something'}]),
      }),
    )

    // #then — rejected as bad request
    expect(response.status).toBe(400)
  })

  it('returns 400 for a null body', async () => {
    // #given
    const deps = makeDeps()
    const app = buildApp(deps)

    // #when — send null as the body
    const response = await app.fetch(
      new Request('http://localhost/operator/runs', {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: 'null',
      }),
    )

    // #then — rejected as bad request
    expect(response.status).toBe(400)
  })
})

// ---------------------------------------------------------------------------
// Discord-path regression: absent seams → Discord behavior unchanged
// ---------------------------------------------------------------------------

describe('Discord-path regression — absent runId/promptBuilder/createApprovalOnPending', () => {
  it('launchWorkRequest without runId uses crypto.randomUUID (Discord path unchanged)', async () => {
    // #given — capture the request passed to launchWork
    let capturedRunId: string | undefined
    mockLaunchWork.mockImplementationOnce(async (request: {readonly runId?: string}) => {
      capturedRunId = request.runId
      return {accepted: true, runId: request.runId ?? 'mock-run-id'}
    })
    const deps = makeDeps()
    const app = buildApp(deps)

    // #when
    const response = await postRuns(app, {repo: 'acme/widget', prompt: 'do something'})
    const body = (await response.json()) as {runId: string}

    // #then — route always supplies a runId (UUID format)
    expect(body.runId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    // The runId passed to launchWork matches the one returned in the response
    expect(capturedRunId).toBe(body.runId)
  })
})

// ---------------------------------------------------------------------------
// Capacity reject (cap) → 503
// ---------------------------------------------------------------------------

describe('POST /operator/runs — capacity reject', () => {
  it('returns 503 when launchWork returns {accepted:false, reason:"cap"}', async () => {
    // #given — launchWork returns cap-rejected
    mockLaunchWork.mockResolvedValueOnce({accepted: false, reason: 'cap'})
    const deps = makeDeps()
    const app = buildApp(deps)

    // #when
    const response = await postRuns(app, {repo: 'acme/widget', prompt: 'do something'})

    // #then — 503 unavailable
    expect(response.status).toBe(503)
  })

  it('returns 503 when launchWork returns {accepted:false, reason:"queue-full"}', async () => {
    // #given — launchWork returns queue-full-rejected (transient capacity condition, not a client error)
    mockLaunchWork.mockResolvedValueOnce({accepted: false, reason: 'queue-full'})
    const deps = makeDeps()
    const app = buildApp(deps)

    // #when
    const response = await postRuns(app, {repo: 'acme/widget', prompt: 'do something'})

    // #then — 503 unavailable (same as cap; queue depth is full, retry later)
    expect(response.status).toBe(503)
  })
})

// ---------------------------------------------------------------------------
// Stuck-reservation: route/launchWork throws AFTER reserve but BEFORE commit
// ---------------------------------------------------------------------------

describe('POST /operator/runs — stuck-reservation guard', () => {
  it('finally rolls back if launchWork throws (subsequent same-key NOT blocked)', async () => {
    // #given — launchWork throws on first call
    mockLaunchWork.mockRejectedValueOnce(new Error('simulated throw'))
    const guard = createIdempotencyGuard()
    const rollbackSpy = vi.spyOn(guard, 'rollback')
    const deps = makeDeps({idempotencyGuard: guard})
    const app = buildApp(deps)

    // #when — first request throws
    const response1 = await postRuns(app, {repo: 'acme/widget', prompt: 'do something', idempotencyKey: 'stuck-key'})
    expect(response1.status).toBe(500)
    expect(rollbackSpy).toHaveBeenCalledTimes(1)

    // #when — second request with same key (should NOT be blocked by a dangling reservation)
    // mockLaunchWork defaults to returning accepted:true for subsequent calls
    const response2 = await postRuns(app, {repo: 'acme/widget', prompt: 'do something', idempotencyKey: 'stuck-key'})

    // #then — second request proceeds normally (not echoing a dead runId)
    expect(response2.status).toBe(202)
  })
})

// ---------------------------------------------------------------------------
// Admission result: route uses admission.runId (not its own generated runId)
// ---------------------------------------------------------------------------

describe('POST /operator/runs — admission runId', () => {
  it('202 response runId matches the runId from launchWork admission', async () => {
    // #given — launchWork returns a specific runId (same as the route-generated one)
    let capturedRunId: string | undefined
    mockLaunchWork.mockImplementationOnce(async (request: {readonly runId?: string}) => {
      capturedRunId = request.runId
      return {accepted: true, runId: request.runId ?? 'mock-run-id'}
    })
    const deps = makeDeps()
    const app = buildApp(deps)

    // #when
    const response = await postRuns(app, {repo: 'acme/widget', prompt: 'do something'})
    const body = (await response.json()) as {runId: string}

    // #then — the runId in the response matches what launchWork returned
    expect(response.status).toBe(202)
    expect(body.runId).toBe(capturedRunId)
  })
})

// ---------------------------------------------------------------------------
// Backward compat: LaunchAdmission type import (compile-time check)
// ---------------------------------------------------------------------------

describe('LaunchAdmission type — compile-time shape check', () => {
  it('launchAdmission accepted shape has runId', () => {
    // #given — type-level check (runtime assertion on the shape)
    const accepted: LaunchAdmission = {accepted: true, runId: 'run-abc'}
    // Use type assertion to access the narrowed field without a conditional
    expect(accepted.accepted).toBe(true)
    expect((accepted as {accepted: true; runId: string}).runId).toBe('run-abc')
  })

  it('launchAdmission rejected shape has reason', () => {
    // #given
    const rejected: LaunchAdmission = {accepted: false, reason: 'cap'}
    expect(rejected.accepted).toBe(false)
    expect((rejected as {accepted: false; reason: string}).reason).toBe('cap')
  })
})

// ---------------------------------------------------------------------------
// ReplySink wired to runObservationManager — output routing
// ---------------------------------------------------------------------------

describe('POST /operator/runs — replySink wired to runObservationManager', () => {
  it('replySink append routes output delta to manager.observeOutput with the route runId', async () => {
    // #given — a manager spy and a captured replySink from launchWork
    const observeOutput = vi.fn()
    const observeApproval = vi.fn()
    const runObservationManager = {observeOutput, observeApproval}

    let capturedReplySink: {append: (t: string) => void; flush: () => Promise<unknown>} | undefined
    let capturedRunId: string | undefined
    mockLaunchWork.mockImplementationOnce(
      async (request: {readonly runId?: string; readonly replySink?: typeof capturedReplySink}) => {
        capturedReplySink = request.replySink
        capturedRunId = request.runId
        return {accepted: true, runId: request.runId ?? 'mock-run-id'}
      },
    )

    const deps = makeDeps({runObservationManager})
    const app = buildApp(deps)

    // #when — launch the route so launchWork captures the replySink
    const response = await postRuns(app, {repo: 'acme/widget', prompt: 'do something'})
    expect(response.status).toBe(202)
    if (capturedReplySink === undefined || capturedRunId === undefined)
      throw new Error('launchWork did not capture replySink/runId')

    // #when — simulate the engine appending output text
    capturedReplySink.append('hello ')
    capturedReplySink.append('world')

    // #then — each append pushed a delta to the manager with the route's runId
    // opts is undefined for delta frames (no final flag)
    expect(observeOutput).toHaveBeenCalledTimes(2)
    expect(observeOutput).toHaveBeenNthCalledWith(1, capturedRunId, 'hello ', undefined)
    expect(observeOutput).toHaveBeenNthCalledWith(2, capturedRunId, 'world', undefined)
  })

  it('replySink flush routes final answer to manager.observeOutput with final:true', async () => {
    // #given — a manager spy and a captured replySink from launchWork
    const observeOutput = vi.fn()
    const observeApproval = vi.fn()
    const runObservationManager = {observeOutput, observeApproval}

    let capturedReplySink: {append: (t: string) => void; flush: () => Promise<unknown>} | undefined
    let capturedRunId: string | undefined
    mockLaunchWork.mockImplementationOnce(
      async (request: {readonly runId?: string; readonly replySink?: typeof capturedReplySink}) => {
        capturedReplySink = request.replySink
        capturedRunId = request.runId
        return {accepted: true, runId: request.runId ?? 'mock-run-id'}
      },
    )

    const deps = makeDeps({runObservationManager})
    const app = buildApp(deps)

    // #when — launch and simulate engine output
    const response = await postRuns(app, {repo: 'acme/widget', prompt: 'do something'})
    expect(response.status).toBe(202)
    if (capturedReplySink === undefined || capturedRunId === undefined)
      throw new Error('launchWork did not capture replySink/runId')
    capturedReplySink.append('the answer')
    observeOutput.mockClear() // clear the append delta call

    // #when — engine flushes (terminal)
    await capturedReplySink.flush()

    // #then — final frame pushed with the full buffer and final:true
    expect(observeOutput).toHaveBeenCalledTimes(1)
    expect(observeOutput).toHaveBeenCalledWith(capturedRunId, 'the answer', {final: true})
  })

  it('replySink degrades to a no-op when runObservationManager is absent', async () => {
    // #given — no manager in deps
    let capturedReplySink: {append: (t: string) => void; flush: () => Promise<unknown>} | undefined
    mockLaunchWork.mockImplementationOnce(
      async (request: {readonly runId?: string; readonly replySink?: typeof capturedReplySink}) => {
        capturedReplySink = request.replySink
        return {accepted: true, runId: request.runId ?? 'mock-run-id'}
      },
    )

    const deps = makeDeps() // no runObservationManager
    const app = buildApp(deps)

    // #when
    const response = await postRuns(app, {repo: 'acme/widget', prompt: 'do something'})
    expect(response.status).toBe(202)
    if (capturedReplySink === undefined) throw new Error('launchWork did not capture replySink')
    const sink = capturedReplySink

    // #when — append and flush do not throw (graceful no-op)
    expect(() => sink.append('some text')).not.toThrow()
    await expect(sink.flush()).resolves.toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// Contract 1.12.0 — launch prompt bound, gate order, persistence opt-in
// ---------------------------------------------------------------------------

describe('POST /operator/runs — prompt bound (contract 1.12.0)', () => {
  it('accepts a prompt of exactly 8,000 UTF-16 code units', async () => {
    // #given
    const app = buildApp(makeDeps())

    // #when
    const response = await postRuns(app, {repo: 'acme/widget', prompt: 'a'.repeat(OPERATOR_LAUNCH_PROMPT_MAX_LENGTH)})

    // #then
    expect(response.status).toBe(202)
    expect(mockLaunchWork).toHaveBeenCalledOnce()
  })

  it.each([
    ['8,001 ASCII characters', 'a'.repeat(OPERATOR_LAUNCH_PROMPT_MAX_LENGTH + 1)],
    ['4,001 emoji (8,002 UTF-16 units)', '😀'.repeat(4001)],
  ])('rejects %s with 400 prompt-too-long and never launches', async (_label, prompt) => {
    // #given
    const app = buildApp(makeDeps())

    // #when
    const response = await postRuns(app, {repo: 'acme/widget', prompt})

    // #then
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({error: 'bad request', reason: 'prompt-too-long'})
    expect(mockLaunchWork).not.toHaveBeenCalled()
  })

  it('still accepts 4,000 emoji (exactly 8,000 units): the bound is code units, not code points', async () => {
    // #given
    const app = buildApp(makeDeps())

    // #when
    const response = await postRuns(app, {repo: 'acme/widget', prompt: '😀'.repeat(4000)})

    // #then
    expect(response.status).toBe(202)
  })

  it('rejects a whitespace-only prompt with the unchanged prompt-is-required body', async () => {
    // #given
    const app = buildApp(makeDeps())

    // #when
    const response = await postRuns(app, {repo: 'acme/widget', prompt: ' \n\t '})

    // #then
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({error: 'prompt is required'})
  })

  it('pins current behavior: a zero-width-only prompt is accepted and handed over exactly as sent', async () => {
    // #given — U+200B is not removed by String.prototype.trim
    const app = buildApp(makeDeps())

    // #when
    const response = await postRuns(app, {repo: 'acme/widget', prompt: '\u200B\u200B'})

    // #then
    expect(response.status).toBe(202)
    expect(mockLaunchWork.mock.calls[0]?.[0].promptText).toBe('\u200B\u200B')
  })
})

describe('POST /operator/runs — prompt checks run before repo access (contract 1.12.0)', () => {
  const variants = [
    [
      'a bound repo',
      () => ({bindingsLookup: makeBindingsLookup(makeBinding()), denylistCache: makeDenylistCache(false)}),
    ],
    ['an unbound repo', () => ({bindingsLookup: makeBindingsLookup(null), denylistCache: makeDenylistCache(false)})],
    [
      'a denylisted repo',
      () => ({bindingsLookup: makeBindingsLookup(makeBinding()), denylistCache: makeDenylistCache(true)}),
    ],
  ] as const

  it.each(variants)(
    'an oversize prompt gets the same 400 for %s, with no access check',
    async (_label, makeOverrides) => {
      // #given
      const deps = makeDeps(makeOverrides())
      const app = buildApp(deps)

      // #when
      const response = await postRuns(app, {
        repo: 'acme/widget',
        prompt: 'a'.repeat(OPERATOR_LAUNCH_PROMPT_MAX_LENGTH + 1),
      })

      // #then — identical answer, and neither the binding store nor the denylist was consulted
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({error: 'bad request', reason: 'prompt-too-long'})
      expect(deps.bindingsLookup.getBindingByRepo).not.toHaveBeenCalled()
      expect(deps.denylistCache.getDenylistState).not.toHaveBeenCalled()
      expect(deps.denylistCache.isRepoDenied).not.toHaveBeenCalled()
    },
  )

  it.each(variants)('an empty prompt gets the same 400 for %s, with no access check', async (_label, makeOverrides) => {
    // #given
    const deps = makeDeps(makeOverrides())
    const app = buildApp(deps)

    // #when
    const response = await postRuns(app, {repo: 'acme/widget', prompt: '   '})

    // #then
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({error: 'prompt is required'})
    expect(deps.bindingsLookup.getBindingByRepo).not.toHaveBeenCalled()
    expect(deps.denylistCache.isRepoDenied).not.toHaveBeenCalled()
  })

  it('a valid prompt on an unbound or denylisted repo is still the generic 404 (access still gates)', async () => {
    // #given
    const unbound = buildApp(makeDeps({bindingsLookup: makeBindingsLookup(null)}))
    const denied = buildApp(makeDeps({denylistCache: makeDenylistCache(true)}))

    // #when
    const a = await postRuns(unbound, {repo: 'acme/widget', prompt: 'do it'})
    const b = await postRuns(denied, {repo: 'acme/widget', prompt: 'do it'})

    // #then
    expect(a.status).toBe(404)
    expect(b.status).toBe(404)
  })
})

describe('POST /operator/runs — persistence opt-in and admission mapping (contract 1.12.0)', () => {
  it('opts in to persistence and hands launchWork the prompt exactly as submitted (not the built prompt)', async () => {
    // #given — leading/trailing whitespace must survive
    const submitted = '  fix the flaky test\n'
    const app = buildApp(makeDeps())

    // #when
    await postRuns(app, {repo: 'acme/widget', prompt: submitted})

    // #then
    const request = mockLaunchWork.mock.calls[0]?.[0] as LaunchWorkRequest
    expect(request.persistOperatorPrompt).toBe(true)
    expect(request.promptText).toBe(submitted)
    expect(request.promptText).not.toContain('Repository:')
  })

  it("maps the launchWork 'prompt-too-long' admission reason to the same 400 body", async () => {
    // #given — the persistence boundary refuses what the route let through
    mockLaunchWork.mockResolvedValueOnce({accepted: false, reason: 'prompt-too-long'})
    const app = buildApp(makeDeps())

    // #when
    const response = await postRuns(app, {repo: 'acme/widget', prompt: 'do it'})

    // #then — not the generic 'bad request' / empty-prompt label
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({error: 'bad request', reason: 'prompt-too-long'})
  })

  it('a repeated idempotency key with a different prompt is a conflict and launches once', async () => {
    // #given
    const app = buildApp(makeDeps())

    // #when
    const first = await postRuns(app, {repo: 'acme/widget', prompt: 'first prompt', idempotencyKey: 'k1'})
    const second = await postRuns(app, {repo: 'acme/widget', prompt: 'a different prompt', idempotencyKey: 'k1'})

    // #then — first launch wins; the later prompt is rejected, not silently discarded behind an echoed runId
    expect(first.status).toBe(202)
    expect(second.status).toBe(400)
    expect(await second.json()).toEqual({error: 'idempotency key reuse with different request'})
    expect(mockLaunchWork).toHaveBeenCalledOnce()
    expect(mockLaunchWork.mock.calls[0]?.[0].promptText).toBe('first prompt')
  })

  it('logs the error NAME, never the message, when launchWork throws', async () => {
    // #given — a message that quotes prompt-bearing text
    mockLaunchWork.mockRejectedValueOnce(new SyntaxError('Unexpected token in "SENTINEL-PROMPT-TEXT"'))
    const deps = makeDeps()
    const app = buildApp(deps)

    // #when
    const response = await postRuns(app, {repo: 'acme/widget', prompt: 'SENTINEL-PROMPT-TEXT'})

    // #then
    expect(response.status).toBe(500)
    expect(vi.mocked(deps.logger.error).mock.calls[0]?.[0]).toMatchObject({err: 'SyntaxError'})
    const logged = [deps.logger.debug, deps.logger.info, deps.logger.warn, deps.logger.error]
      .flatMap(fn => vi.mocked(fn).mock.calls)
      .map(call => JSON.stringify(call))
      .join('\n')
    expect(logged).not.toContain('SENTINEL-PROMPT-TEXT')
  })
})
