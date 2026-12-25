import type {
  CloneErrorCode,
  CloneRequest,
  ExecuteRecoveryRequest,
  InspectErrorCode,
  PreviewRecoveryRequest,
  UpdateRequest,
} from './types.js'

import {err, ok} from '@fro-bot/runtime'
import {afterEach, describe, expect, it, vi} from 'vitest'

import {createWorkspaceClient, totalRecoveryCeilingMs} from './client.js'

// ---------------------------------------------------------------------------
// readyz tests
// ---------------------------------------------------------------------------

describe('WorkspaceClient.readyz', () => {
  describe('200 response → ready', () => {
    it('returns ready:true when server responds 200 with {ready:true, opencode:"ready"}', async () => {
      // #given
      const client = makeClient()
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ready: true, opencode: 'ready'}),
      })
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.readyz()

      // #then
      expect(result).toEqual(ok({ready: true, opencode: 'ready'}))
      vi.unstubAllGlobals()
    })

    it('carries the OpenCode version the workspace reports, which selects the run loop', async () => {
      // #given
      const client = makeClient()
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          json: async () => ({ready: true, opencode: 'ready', opencodeVersion: '2.2.0'}),
        }),
      )

      // #when
      const result = await client.readyz()

      // #then
      expect(result).toEqual(ok({ready: true, opencode: 'ready', opencodeVersion: '2.2.0'}))
      vi.unstubAllGlobals()
    })

    it('rejects a body whose version is not a string, rather than guess a run loop', async () => {
      // #given
      const client = makeClient()
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          json: async () => ({ready: true, opencode: 'ready', opencodeVersion: 2}),
        }),
      )

      // #when
      const result = await client.readyz()

      // #then
      expect(result.success).toBe(false)
      vi.unstubAllGlobals()
    })

    it('gETs /readyz on the same base URL as /clone', async () => {
      // #given
      const client = makeClient()
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ready: true, opencode: 'ready'}),
      })
      vi.stubGlobal('fetch', fetchMock)

      // #when
      await client.readyz()

      // #then
      expect(fetchMock).toHaveBeenCalledWith('http://workspace:9100/readyz', expect.objectContaining({method: 'GET'}))
      vi.unstubAllGlobals()
    })
  })

  describe('503 response → not-ready', () => {
    it('returns ready:false with opencode status when server responds 503', async () => {
      // #given
      const client = makeClient()
      const fetchMock = vi.fn().mockResolvedValue({
        ok: false,
        status: 503,
        json: async () => ({ready: false, opencode: 'starting'}),
      })
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.readyz()

      // #then
      expect(result).toEqual(ok({ready: false, opencode: 'starting'}))
      vi.unstubAllGlobals()
    })

    it('returns ready:false with opencode:"down" when server responds 503 with down status', async () => {
      // #given
      const client = makeClient()
      const fetchMock = vi.fn().mockResolvedValue({
        ok: false,
        status: 503,
        json: async () => ({ready: false, opencode: 'down'}),
      })
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.readyz()

      // #then
      expect(result).toEqual(ok({ready: false, opencode: 'down'}))
      vi.unstubAllGlobals()
    })

    it('returns ready:false with opencode:"degraded" when server responds 503 with degraded status', async () => {
      // #given
      const client = makeClient()
      const fetchMock = vi.fn().mockResolvedValue({
        ok: false,
        status: 503,
        json: async () => ({ready: false, opencode: 'degraded'}),
      })
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.readyz()

      // #then
      expect(result).toEqual(ok({ready: false, opencode: 'degraded'}))
      vi.unstubAllGlobals()
    })

    it('returns ready:false with opencode:"unknown" when server responds 503 with unknown status', async () => {
      // #given
      const client = makeClient()
      const fetchMock = vi.fn().mockResolvedValue({
        ok: false,
        status: 503,
        json: async () => ({ready: false, opencode: 'unknown'}),
      })
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.readyz()

      // #then
      expect(result).toEqual(ok({ready: false, opencode: 'unknown'}))
      vi.unstubAllGlobals()
    })
  })

  describe('transport error / non-200-503 / timeout → error result', () => {
    it('returns network-error on connection refused', async () => {
      // #given
      const client = makeClient()
      const fetchMock = vi.fn().mockRejectedValue(Object.assign(new Error('ECONNREFUSED'), {name: 'TypeError'}))
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.readyz()

      // #then
      expect(result).toEqual(err({kind: 'network-error'}))
      vi.unstubAllGlobals()
    })

    it('returns timeout on AbortSignal.timeout expiry (TimeoutError)', async () => {
      // #given
      const client = makeClient()
      const timeoutErr = Object.assign(new Error('The operation was aborted due to timeout'), {name: 'TimeoutError'})
      const fetchMock = vi.fn().mockRejectedValue(timeoutErr)
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.readyz()

      // #then
      expect(result).toEqual(err({kind: 'timeout'}))
      vi.unstubAllGlobals()
    })

    it('returns timeout on AbortError', async () => {
      // #given
      const client = makeClient()
      const abortErr = Object.assign(new Error('The operation was aborted'), {name: 'AbortError'})
      const fetchMock = vi.fn().mockRejectedValue(abortErr)
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.readyz()

      // #then
      expect(result).toEqual(err({kind: 'timeout'}))
      vi.unstubAllGlobals()
    })

    it('returns http-error on unexpected non-200-non-503 status (e.g. 500)', async () => {
      // #given
      const client = makeClient()
      const fetchMock = vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        json: async () => undefined,
      })
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.readyz()

      // #then
      expect(result).toEqual(err({kind: 'http-error', status: 500}))
      vi.unstubAllGlobals()
    })

    it('returns http-error on 404 (unexpected status)', async () => {
      // #given
      const client = makeClient()
      const fetchMock = vi.fn().mockResolvedValue({
        ok: false,
        status: 404,
        json: async () => undefined,
      })
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.readyz()

      // #then
      expect(result).toEqual(err({kind: 'http-error', status: 404}))
      vi.unstubAllGlobals()
    })

    it('returns parse-error when 200 body is not valid JSON', async () => {
      // #given
      const client = makeClient()
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => {
          throw new SyntaxError('Unexpected token')
        },
      })
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.readyz()

      // #then
      expect(result).toEqual(err({kind: 'parse-error'}))
      vi.unstubAllGlobals()
    })

    it('returns parse-error when 200 body has wrong shape', async () => {
      // #given
      const client = makeClient()
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({unexpected: 'shape'}),
      })
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.readyz()

      // #then
      expect(result).toEqual(err({kind: 'parse-error'}))
      vi.unstubAllGlobals()
    })

    it('503 response with ready:true body → returns err (status/body mismatch, fail-closed)', async () => {
      // #given — a not-ready workspace lying about its status; must be rejected fail-closed
      const client = makeClient()
      const fetchMock = vi.fn().mockResolvedValue({
        ok: false,
        status: 503,
        json: async () => ({ready: true, opencode: 'ready'}),
      })
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.readyz()

      // #then — status↔body mismatch → parse-error (fail-closed, not treated as ready)
      expect(result).toEqual(err({kind: 'parse-error'}))
      vi.unstubAllGlobals()
    })

    it('200 response with ready:false body → returns err (status/body mismatch)', async () => {
      // #given — incoherent response: HTTP 200 but body says not ready
      const client = makeClient()
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ready: false, opencode: 'down'}),
      })
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.readyz()

      // #then — status↔body mismatch → parse-error
      expect(result).toEqual(err({kind: 'parse-error'}))
      vi.unstubAllGlobals()
    })
  })
})

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const TEST_TOKEN = 'test-workspace-opencode-token'

function makeClient(overrides?: {baseUrl?: string; timeoutMs?: number; inspectTimeoutMs?: number; token?: string}) {
  return createWorkspaceClient({baseUrl: 'http://workspace:9100', timeoutMs: 1000, token: TEST_TOKEN, ...overrides})
}

function makeRequest(overrides?: Partial<CloneRequest>): CloneRequest {
  return {owner: 'testowner', repo: 'testrepo', token: 'ghs_testtoken123', ...overrides}
}

function mockFetch(response: {ok: boolean; status?: number; json?: () => Promise<unknown>; throws?: Error}) {
  return vi.fn().mockImplementation(async () => {
    if (response.throws !== undefined) throw response.throws
    return {
      ok: response.ok,
      status: response.status ?? (response.ok ? 200 : 500),
      json: response.json ?? (async () => undefined),
    }
  })
}

/**
 * A `setTimeout`-driven abort (not native `AbortSignal.timeout`, which is not reliably
 * fake-timer-controlled) is what `update()` uses internally — this fetch mock listens for that
 * abort exactly the way a real `fetch()` would, and never settles on its own otherwise.
 */
function mockHangingFetch(): ReturnType<typeof vi.fn> {
  return vi.fn().mockImplementation(async (_url: string, init: {signal: AbortSignal}) => {
    return new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        reject(Object.assign(new Error('The operation was aborted'), {name: 'AbortError'}))
      })
    })
  })
}

/** Spy on all console channels and collect every string written. */
function spyConsole() {
  const lines: string[] = []
  const collect = (...args: unknown[]) => lines.push(args.map(String).join(' '))
  const spies = [
    vi.spyOn(console, 'log').mockImplementation(collect),
    vi.spyOn(console, 'warn').mockImplementation(collect),
    vi.spyOn(console, 'error').mockImplementation(collect),
    vi.spyOn(console, 'info').mockImplementation(collect),
    vi.spyOn(console, 'debug').mockImplementation(collect),
  ]
  return {
    lines,
    restore: () => spies.forEach(s => s.mockRestore()),
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('createWorkspaceClient', () => {
  describe('happy path', () => {
    it('returns CloneSuccess with path and commit on 200 response', async () => {
      // #given
      const client = makeClient()
      const req = makeRequest()
      const fetchMock = mockFetch({
        ok: true,
        json: async () => ({ok: true, path: '/workspace/repos/testowner/testrepo', commit: 'abc123'}),
      })
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.clone(req)

      // #then
      expect(result).toEqual(ok({ok: true, path: '/workspace/repos/testowner/testrepo', commit: 'abc123'}))
      vi.unstubAllGlobals()
    })

    it('pOSTs to /clone with correct Content-Type', async () => {
      // #given
      const client = makeClient()
      const req = makeRequest()
      const fetchMock = mockFetch({
        ok: true,
        json: async () => ({ok: true, path: '/workspace/repos/testowner/testrepo', commit: 'abc123'}),
      })
      vi.stubGlobal('fetch', fetchMock)

      // #when
      await client.clone(req)

      // #then
      expect(fetchMock).toHaveBeenCalledWith(
        'http://workspace:9100/clone',
        expect.objectContaining({
          method: 'POST',
          headers: {'Content-Type': 'application/json', Authorization: `Bearer ${TEST_TOKEN}`},
        }),
      )
      vi.unstubAllGlobals()
    })

    it('sends the exact control-API bearer on /clone and never on /readyz', async () => {
      // #given
      const client = makeClient()
      const req = makeRequest()
      const fetchMock = mockFetch({
        ok: true,
        json: async () => ({ok: true, path: '/workspace/repos/testowner/testrepo', commit: 'abc123'}),
      })
      vi.stubGlobal('fetch', fetchMock)

      // #when
      await client.clone(req)
      const cloneHeaders = (fetchMock.mock.calls[0]?.[1] as {headers?: Record<string, string>} | undefined)?.headers

      fetchMock.mockResolvedValueOnce({ok: true, status: 200, json: async () => ({ready: true, opencode: 'ready'})})
      await client.readyz()
      const readyzInit = fetchMock.mock.calls[1]?.[1] as {headers?: Record<string, string>} | undefined

      // #then — clone carries the exact bearer; readyz carries no Authorization header at all
      expect(cloneHeaders).toEqual({'Content-Type': 'application/json', Authorization: `Bearer ${TEST_TOKEN}`})
      expect(
        readyzInit?.headers === undefined || Object.keys(readyzInit.headers).includes('Authorization') === false,
      ).toBe(true)
      vi.unstubAllGlobals()
    })
  })

  describe('response-mismatch', () => {
    it('returns response-mismatch when path does not end with /{owner}/{repo}', async () => {
      // #given
      const client = makeClient()
      const req = makeRequest()
      const fetchMock = mockFetch({
        ok: true,
        json: async () => ({ok: true, path: '/workspace/repos/otherowner/otherrepo', commit: 'abc123'}),
      })
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.clone(req)

      // #then
      expect(result).toEqual(err({kind: 'response-mismatch'}))
      vi.unstubAllGlobals()
    })

    it('accepts lowercase owner/repo matching the response path', async () => {
      // #given — owner/repo arrive already lowercased from the caller (add-project.ts canonicalizes)
      const client = makeClient()
      const req = makeRequest({owner: 'testowner', repo: 'testrepo'})
      const fetchMock = mockFetch({
        ok: true,
        json: async () => ({ok: true, path: '/workspace/repos/testowner/testrepo', commit: 'abc123'}),
      })
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.clone(req)

      // #then
      expect(result.success).toBe(true)
      vi.unstubAllGlobals()
    })

    // Strict prefix validation — suffix-only check accepted adversarial paths.
    it('rejects adversarial path /etc/passwd/testowner/testrepo', async () => {
      // #given — suffix matches but path root is wrong (privilege escalation attempt)
      const client = makeClient()
      const req = makeRequest()
      const fetchMock = mockFetch({
        ok: true,
        json: async () => ({ok: true, path: '/etc/passwd/testowner/testrepo', commit: 'abc123'}),
      })
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.clone(req)

      // #then — must reject: path doesn't start with /workspace/repos
      expect(result).toEqual(err({kind: 'response-mismatch'}))
      vi.unstubAllGlobals()
    })

    it('accepts exactly /workspace/repos/{owner}/{repo}', async () => {
      // #given — exact expected path
      const client = makeClient()
      const req = makeRequest()
      const fetchMock = mockFetch({
        ok: true,
        json: async () => ({ok: true, path: '/workspace/repos/testowner/testrepo', commit: 'abc123'}),
      })
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.clone(req)

      // #then — must succeed
      expect(result.success).toBe(true)
      vi.unstubAllGlobals()
    })

    it('rejects path with extra trailing segment /workspace/repos/testowner/testrepo/extra', async () => {
      // #given — suffix matches but there's an extra path segment after owner/repo
      const client = makeClient()
      const req = makeRequest()
      const fetchMock = mockFetch({
        ok: true,
        json: async () => ({ok: true, path: '/workspace/repos/testowner/testrepo/extra', commit: 'abc123'}),
      })
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.clone(req)

      // #then — exact equality rejects the extra segment
      expect(result).toEqual(err({kind: 'response-mismatch'}))
      vi.unstubAllGlobals()
    })

    it('rejects path with uppercase workspace root /WORKSPACE/repos/owner/repo', async () => {
      // #given — case-variant root; lowercasing response path would bypass validation
      const client = makeClient()
      const req = makeRequest()
      const fetchMock = mockFetch({
        ok: true,
        json: async () => ({ok: true, path: '/WORKSPACE/repos/testowner/testrepo', commit: 'abc123'}),
      })
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.clone(req)

      // #then — exact comparison rejects the case-variant root
      expect(result).toEqual(err({kind: 'response-mismatch'}))
      vi.unstubAllGlobals()
    })
  })

  describe('clone-error codes', () => {
    const errorCodes: CloneErrorCode[] = [
      'clone-failed',
      'disk-full',
      'repo-exists',
      'head-resolution-failed',
      'clone-timeout',
      'overloaded',
      'enospc',
      'invalid-owner',
      'invalid-repo',
      'invalid-token-shape',
      'malformed-body',
      'body-too-large',
      'clone-aborted',
      'git-not-available',
      'permission-denied',
      'too-many-files',
      'path-escaped-workspace',
      'checkout-handoff-failed',
      'journal-in-progress',
    ]

    for (const code of errorCodes) {
      it(`preserves clone-error code: ${code}`, async () => {
        // #given
        const client = makeClient()
        const req = makeRequest()
        const fetchMock = mockFetch({
          ok: true,
          json: async () => ({ok: false, error: code}),
        })
        vi.stubGlobal('fetch', fetchMock)

        // #when
        const result = await client.clone(req)

        // #then
        expect(result).toEqual(err({kind: 'clone-error', code}))
        vi.unstubAllGlobals()
      })
    }
  })

  describe('http-error', () => {
    it('returns http-error with status 500 on non-2xx response', async () => {
      // #given
      const client = makeClient()
      const req = makeRequest()
      const fetchMock = mockFetch({ok: false, status: 500})
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.clone(req)

      // #then
      expect(result).toEqual(err({kind: 'http-error', status: 500}))
      vi.unstubAllGlobals()
    })

    it('returns http-error with status 409 on conflict', async () => {
      // #given
      const client = makeClient()
      const req = makeRequest()
      const fetchMock = mockFetch({ok: false, status: 409})
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.clone(req)

      // #then
      expect(result).toEqual(err({kind: 'http-error', status: 409}))
      vi.unstubAllGlobals()
    })

    it('returns http-error/401 on the real server 401 response ({ok:false, error:"unauthorized"})', async () => {
      // #given — the actual wire shape the workspace agent sends when the gateway's bearer
      // (WORKSPACE_OPENCODE_TOKEN) is rejected. 'unauthorized' is not a CLONE_ERROR_CODE, so
      // without a status check this would already fall through to http-error — this test pins
      // that behavior against the real body, not just an empty one.
      const client = makeClient()
      const req = makeRequest()
      const fetchMock = mockFetch({ok: false, status: 401, json: async () => ({ok: false, error: 'unauthorized'})})
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.clone(req)

      // #then
      expect(result).toEqual(err({kind: 'http-error', status: 401}))
      vi.unstubAllGlobals()
    })

    it('returns http-error/401 even when the 401 body is a well-formed clone-error envelope (regression guard)', async () => {
      // #given — a 401 response whose body happens to parse as a valid CloneFailure (some real
      // CLONE_ERROR_CODE). If a future code ever collided with what the server sends on 401,
      // body-shape-based classification would silently reclassify this as 'clone-error' instead
      // of the auth failure it actually is. The explicit status check must win regardless of
      // body shape.
      const client = makeClient()
      const req = makeRequest()
      const fetchMock = mockFetch({ok: false, status: 401, json: async () => ({ok: false, error: 'clone-failed'})})
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.clone(req)

      // #then
      expect(result).toEqual(err({kind: 'http-error', status: 401}))
      vi.unstubAllGlobals()
    })
  })

  describe('network-error', () => {
    it('returns network-error on connection refused', async () => {
      // #given
      const client = makeClient()
      const req = makeRequest()
      const fetchMock = mockFetch({ok: false, throws: Object.assign(new Error('ECONNREFUSED'), {name: 'TypeError'})})
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.clone(req)

      // #then
      expect(result).toEqual(err({kind: 'network-error'}))
      vi.unstubAllGlobals()
    })
  })

  describe('timeout', () => {
    it('returns timeout on AbortSignal.timeout expiry (TimeoutError)', async () => {
      // #given
      const client = makeClient()
      const req = makeRequest()
      const timeoutErr = Object.assign(new Error('The operation was aborted due to timeout'), {name: 'TimeoutError'})
      const fetchMock = mockFetch({ok: false, throws: timeoutErr})
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.clone(req)

      // #then
      expect(result).toEqual(err({kind: 'timeout'}))
      vi.unstubAllGlobals()
    })

    it('returns timeout on AbortError', async () => {
      // #given
      const client = makeClient()
      const req = makeRequest()
      const abortErr = Object.assign(new Error('The operation was aborted'), {name: 'AbortError'})
      const fetchMock = mockFetch({ok: false, throws: abortErr})
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.clone(req)

      // #then
      expect(result).toEqual(err({kind: 'timeout'}))
      vi.unstubAllGlobals()
    })
  })

  describe('parse-error', () => {
    it('returns parse-error when response body is not valid JSON', async () => {
      // #given
      const client = makeClient()
      const req = makeRequest()
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => {
          throw new SyntaxError('Unexpected token')
        },
      })
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.clone(req)

      // #then
      expect(result).toEqual(err({kind: 'parse-error'}))
      vi.unstubAllGlobals()
    })

    it('returns parse-error when response body has wrong shape', async () => {
      // #given
      const client = makeClient()
      const req = makeRequest()
      const fetchMock = mockFetch({ok: true, json: async () => ({unexpected: 'shape'})})
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.clone(req)

      // #then
      expect(result).toEqual(err({kind: 'parse-error'}))
      vi.unstubAllGlobals()
    })
  })

  describe('security: no IAT in logs', () => {
    const errorPaths: {name: string; fetchSetup: () => ReturnType<typeof mockFetch> | ReturnType<typeof vi.fn>}[] = [
      {
        name: 'happy path',
        fetchSetup: () =>
          mockFetch({
            ok: true,
            json: async () => ({ok: true, path: '/workspace/repos/testowner/testrepo', commit: 'abc123'}),
          }),
      },
      {
        name: 'network-error path',
        fetchSetup: () => mockFetch({ok: false, throws: new Error('ECONNREFUSED')}),
      },
      {
        name: 'http-error path (500 no body)',
        fetchSetup: () => mockFetch({ok: false, status: 500}),
      },
      {
        name: 'parse-error path (wrong shape)',
        fetchSetup: () => mockFetch({ok: true, json: async () => ({unexpected: 'shape'})}),
      },
      {
        name: 'clone-error path',
        fetchSetup: () => mockFetch({ok: true, json: async () => ({ok: false, error: 'repo-exists'})}),
      },
      {
        name: 'response-mismatch path',
        fetchSetup: () =>
          mockFetch({ok: true, json: async () => ({ok: true, path: '/workspace/repos/other/other', commit: 'abc'})}),
      },
      {
        name: 'timeout path',
        fetchSetup: () => mockFetch({ok: false, throws: Object.assign(new Error('timeout'), {name: 'TimeoutError'})}),
      },
      {
        name: 'malformed JSON body on non-2xx',
        fetchSetup: () =>
          vi.fn().mockResolvedValue({
            ok: false,
            status: 500,
            json: async () => {
              throw new SyntaxError('bad json')
            },
          }),
      },
    ]

    for (const {name, fetchSetup} of errorPaths) {
      it(`does not log ghs_* token on ${name}`, async () => {
        // #given
        const spy = spyConsole()
        const client = makeClient()
        const req = makeRequest({token: 'ghs_supersecrettoken'})
        vi.stubGlobal('fetch', fetchSetup())

        try {
          // #when
          await client.clone(req)

          // #then
          for (const line of spy.lines) {
            expect(line).not.toContain('ghs_')
          }
        } finally {
          spy.restore()
          vi.unstubAllGlobals()
        }
      })
    }
  })

  describe('structured error body on non-2xx (Critical 2)', () => {
    it('hTTP 409 with {ok:false, error:"repo-exists"} → clone-error', async () => {
      // #given
      const client = makeClient()
      const req = makeRequest()
      const fetchMock = vi.fn().mockResolvedValue({
        ok: false,
        status: 409,
        json: async () => ({ok: false, error: 'repo-exists'}),
      })
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.clone(req)

      // #then
      expect(result).toEqual(err({kind: 'clone-error', code: 'repo-exists'}))
      vi.unstubAllGlobals()
    })

    it('hTTP 409 with {ok:false, error:"journal-in-progress"} → clone-error, not parse-error', async () => {
      // #given — apps/workspace-agent/src/clone.ts refuses to clone over an outstanding update
      // or recovery journal with this code (checkout-update-recovery plan, Unit 3).
      const client = makeClient()
      const req = makeRequest()
      const fetchMock = vi.fn().mockResolvedValue({
        ok: false,
        status: 409,
        json: async () => ({ok: false, error: 'journal-in-progress'}),
      })
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.clone(req)

      // #then
      expect(result).toEqual(err({kind: 'clone-error', code: 'journal-in-progress'}))
      vi.unstubAllGlobals()
    })

    it('hTTP 503 with {ok:false, error:"overloaded"} → clone-error', async () => {
      // #given
      const client = makeClient()
      const req = makeRequest()
      const fetchMock = vi.fn().mockResolvedValue({
        ok: false,
        status: 503,
        json: async () => ({ok: false, error: 'overloaded'}),
      })
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.clone(req)

      // #then
      expect(result).toEqual(err({kind: 'clone-error', code: 'overloaded'}))
      vi.unstubAllGlobals()
    })

    it('hTTP 500 with no body (json returns undefined) → http-error', async () => {
      // #given
      const client = makeClient()
      const req = makeRequest()
      const fetchMock = vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        json: async () => undefined,
      })
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.clone(req)

      // #then
      expect(result).toEqual(err({kind: 'http-error', status: 500}))
      vi.unstubAllGlobals()
    })

    it('hTTP 500 with malformed JSON body → http-error (body parse failed, non-2xx)', async () => {
      // #given
      const client = makeClient()
      const req = makeRequest()
      const fetchMock = vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        json: async () => {
          throw new SyntaxError('Unexpected token')
        },
      })
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.clone(req)

      // #then — body parse failed on non-2xx → http-error (not parse-error)
      expect(result).toEqual(err({kind: 'http-error', status: 500}))
      vi.unstubAllGlobals()
    })
  })
})

// ---------------------------------------------------------------------------
// inspect tests
// ---------------------------------------------------------------------------

function makeInspectRequest(): {owner: string; repo: string} {
  return {owner: 'testowner', repo: 'testrepo'}
}

function makeUpdateRequest(overrides?: Partial<UpdateRequest>): UpdateRequest {
  return {owner: 'testowner', repo: 'testrepo', token: 'ghs_testtoken123', ...overrides}
}

function makePreviewRecoveryRequest(): PreviewRecoveryRequest {
  return {owner: 'testowner', repo: 'testrepo'}
}

function makeExecuteRecoveryRequest(overrides?: Partial<ExecuteRecoveryRequest>): ExecuteRecoveryRequest {
  return {owner: 'testowner', repo: 'testrepo', token: 'ghs_testtoken123', fingerprint: 'fp-1', ...overrides}
}

describe('WorkspaceClient.inspect', () => {
  const VALID_OBSERVATION = {
    head: {kind: 'attached', branch: 'main', sha: 'a'.repeat(40)},
    worktree: {kind: 'clean'},
    operationInProgress: 'none',
    observedAt: '2026-01-01T00:00:00.000Z',
  }

  describe('happy path', () => {
    it('returns ok(observation) on HTTP 200 with a valid attached-clean observation', async () => {
      // #given
      const client = makeClient()
      const fetchMock = mockFetch({ok: true, json: async () => ({ok: true, observation: VALID_OBSERVATION})})
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.inspect(makeInspectRequest())

      // #then
      expect(result).toEqual(ok(VALID_OBSERVATION))
      vi.unstubAllGlobals()
    })

    it('returns ok(observation) for a detached-dirty observation', async () => {
      // #given
      const client = makeClient()
      const observation = {
        head: {kind: 'detached', sha: 'b'.repeat(40)},
        worktree: {kind: 'dirty', staged: 1, unstaged: 2, untracked: 3, conflicted: 4},
        operationInProgress: 'rebase',
        observedAt: '2026-02-02T12:30:00.000Z',
      }
      const fetchMock = mockFetch({ok: true, json: async () => ({ok: true, observation})})
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.inspect(makeInspectRequest())

      // #then
      expect(result).toEqual(ok(observation))
      vi.unstubAllGlobals()
    })

    it("accepts operationInProgress: 'am' (git am, distinct from rebase)", async () => {
      // #given
      const client = makeClient()
      const observation = {...VALID_OBSERVATION, operationInProgress: 'am'}
      const fetchMock = mockFetch({ok: true, json: async () => ({ok: true, observation})})
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.inspect(makeInspectRequest())

      // #then
      expect(result).toEqual(ok(observation))
      vi.unstubAllGlobals()
    })

    it('pOSTs /inspect with owner/repo on the same base URL as /clone', async () => {
      // #given
      const client = makeClient()
      const fetchMock = mockFetch({ok: true, json: async () => ({ok: true, observation: VALID_OBSERVATION})})
      vi.stubGlobal('fetch', fetchMock)

      // #when
      await client.inspect(makeInspectRequest())

      // #then
      expect(fetchMock).toHaveBeenCalledWith(
        'http://workspace:9100/inspect',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify(makeInspectRequest()),
          headers: {'Content-Type': 'application/json', Authorization: `Bearer ${TEST_TOKEN}`},
        }),
      )
      vi.unstubAllGlobals()
    })
  })

  describe('inspect-error codes', () => {
    const errorCodes: InspectErrorCode[] = [
      'invalid-owner',
      'invalid-repo',
      'malformed-body',
      'body-too-large',
      'no-checkout',
      'checkout-substituted',
      'inspection-failed',
      'inspection-timeout',
    ]

    for (const code of errorCodes) {
      it(`preserves inspect-error code: ${code}`, async () => {
        // #given
        const client = makeClient()
        const fetchMock = mockFetch({ok: false, status: 404, json: async () => ({ok: false, error: code})})
        vi.stubGlobal('fetch', fetchMock)

        // #when
        const result = await client.inspect(makeInspectRequest())

        // #then
        expect(result).toEqual(err({kind: 'inspect-error', code}))
        vi.unstubAllGlobals()
      })
    }
  })

  describe('network / transport errors', () => {
    it('returns network-error on fetch throw', async () => {
      // #given
      const client = makeClient()
      const fetchMock = mockFetch({ok: false, throws: new Error('ECONNREFUSED')})
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.inspect(makeInspectRequest())

      // #then
      expect(result).toEqual(err({kind: 'network-error'}))
      vi.unstubAllGlobals()
    })

    it('returns timeout on AbortSignal.timeout expiry', async () => {
      // #given
      const client = makeClient()
      const fetchMock = mockFetch({ok: false, throws: Object.assign(new Error('timeout'), {name: 'TimeoutError'})})
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.inspect(makeInspectRequest())

      // #then
      expect(result).toEqual(err({kind: 'timeout'}))
      vi.unstubAllGlobals()
    })

    it('returns http-error with status on an unexpected non-2xx status with no parseable body', async () => {
      // #given
      const client = makeClient()
      const fetchMock = mockFetch({ok: false, status: 502})
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.inspect(makeInspectRequest())

      // #then
      expect(result).toEqual(err({kind: 'http-error', status: 502}))
      vi.unstubAllGlobals()
    })

    it('returns http-error/401 on the real server 401 response ({ok:false, error:"unauthorized"})', async () => {
      // #given — the actual wire shape the workspace agent sends when the gateway's bearer
      // (WORKSPACE_OPENCODE_TOKEN) is rejected. 'unauthorized' is not an InspectErrorCode, so
      // without a status check this would already fall through to http-error — this test pins
      // that behavior against the real body, not just an empty one.
      const client = makeClient()
      const fetchMock = mockFetch({ok: false, status: 401, json: async () => ({ok: false, error: 'unauthorized'})})
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.inspect(makeInspectRequest())

      // #then
      expect(result).toEqual(err({kind: 'http-error', status: 401}))
      vi.unstubAllGlobals()
    })

    it('returns http-error/401 even when the 401 body is a well-formed inspect-error envelope (regression guard)', async () => {
      // #given — a 401 response whose body happens to parse as a valid InspectFailure (some real
      // InspectErrorCode). The explicit status check must classify this as the auth failure it
      // actually is, regardless of body shape.
      const client = makeClient()
      const fetchMock = mockFetch({ok: false, status: 401, json: async () => ({ok: false, error: 'no-checkout'})})
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.inspect(makeInspectRequest())

      // #then
      expect(result).toEqual(err({kind: 'http-error', status: 401}))
      vi.unstubAllGlobals()
    })
  })

  describe('inspect timeout budget', () => {
    it('uses inspectTimeoutMs, not the clone timeoutMs, for the /inspect AbortSignal', async () => {
      // #given — a distinct inspectTimeoutMs and a much larger clone timeoutMs, so a shared
      // budget would be observably wrong.
      const timeoutSpy = vi.spyOn(AbortSignal, 'timeout')
      const client = makeClient({timeoutMs: 300_000, inspectTimeoutMs: 25_000})
      const fetchMock = mockFetch({ok: true, json: async () => ({ok: true, observation: VALID_OBSERVATION})})
      vi.stubGlobal('fetch', fetchMock)

      // #when
      await client.inspect(makeInspectRequest())

      // #then — inspect() must abort on its own budget, never the 5-minute clone budget.
      expect(timeoutSpy).toHaveBeenCalledWith(25_000)
      expect(timeoutSpy).not.toHaveBeenCalledWith(300_000)
      vi.unstubAllGlobals()
      timeoutSpy.mockRestore()
    })

    it('defaults inspectTimeoutMs independently of an injected clone timeoutMs', async () => {
      // #given — only timeoutMs (clone budget) is overridden; inspectTimeoutMs is left at its
      // own default (25s) rather than inheriting the clone value.
      const timeoutSpy = vi.spyOn(AbortSignal, 'timeout')
      const client = createWorkspaceClient({baseUrl: 'http://workspace:9100', timeoutMs: 300_000, token: TEST_TOKEN})
      const fetchMock = mockFetch({ok: true, json: async () => ({ok: true, observation: VALID_OBSERVATION})})
      vi.stubGlobal('fetch', fetchMock)

      // #when
      await client.inspect(makeInspectRequest())

      // #then
      expect(timeoutSpy).toHaveBeenCalledWith(25_000)
      vi.unstubAllGlobals()
      timeoutSpy.mockRestore()
    })
  })

  describe('rejects wire data rather than trusting it', () => {
    it('rejects a status/body contradiction: HTTP 200 with {ok:false}', async () => {
      // #given — a not-ok body arriving on a 2xx status is untrustworthy, not a real success or a
      // clean structured failure.
      const client = makeClient()
      const fetchMock = mockFetch({ok: true, json: async () => ({ok: false, error: 'no-checkout'})})
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.inspect(makeInspectRequest())

      // #then
      expect(result).toEqual(err({kind: 'parse-error'}))
      vi.unstubAllGlobals()
    })

    it('rejects a status/body contradiction: HTTP 404 with {ok:true}', async () => {
      // #given
      const client = makeClient()
      const fetchMock = mockFetch({
        ok: false,
        status: 404,
        json: async () => ({ok: true, observation: VALID_OBSERVATION}),
      })
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.inspect(makeInspectRequest())

      // #then
      expect(result).toEqual(err({kind: 'parse-error'}))
      vi.unstubAllGlobals()
    })

    it('rejects an unknown head.kind value', async () => {
      // #given — a missing branch field must never be interpreted as "detached"; an unrecognized
      // kind must be rejected outright, not coerced.
      const client = makeClient()
      const observation = {...VALID_OBSERVATION, head: {kind: 'mystery', sha: 'a'.repeat(40)}}
      const fetchMock = mockFetch({ok: true, json: async () => ({ok: true, observation})})
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.inspect(makeInspectRequest())

      // #then
      expect(result).toEqual(err({kind: 'parse-error'}))
      vi.unstubAllGlobals()
    })

    it('rejects an attached head with a missing branch field', async () => {
      // #given
      const client = makeClient()
      const observation = {...VALID_OBSERVATION, head: {kind: 'attached', sha: 'a'.repeat(40)}}
      const fetchMock = mockFetch({ok: true, json: async () => ({ok: true, observation})})
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.inspect(makeInspectRequest())

      // #then
      expect(result).toEqual(err({kind: 'parse-error'}))
      vi.unstubAllGlobals()
    })

    it('rejects an unknown worktree.kind value', async () => {
      // #given
      const client = makeClient()
      const observation = {...VALID_OBSERVATION, worktree: {kind: 'filthy'}}
      const fetchMock = mockFetch({ok: true, json: async () => ({ok: true, observation})})
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.inspect(makeInspectRequest())

      // #then
      expect(result).toEqual(err({kind: 'parse-error'}))
      vi.unstubAllGlobals()
    })

    it('rejects a dirty worktree missing one of the four counts', async () => {
      // #given
      const client = makeClient()
      const observation = {...VALID_OBSERVATION, worktree: {kind: 'dirty', staged: 1, unstaged: 0, untracked: 0}}
      const fetchMock = mockFetch({ok: true, json: async () => ({ok: true, observation})})
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.inspect(makeInspectRequest())

      // #then
      expect(result).toEqual(err({kind: 'parse-error'}))
      vi.unstubAllGlobals()
    })

    it('rejects an unknown operationInProgress value', async () => {
      // #given
      const client = makeClient()
      const observation = {...VALID_OBSERVATION, operationInProgress: 'time-travel'}
      const fetchMock = mockFetch({ok: true, json: async () => ({ok: true, observation})})
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.inspect(makeInspectRequest())

      // #then
      expect(result).toEqual(err({kind: 'parse-error'}))
      vi.unstubAllGlobals()
    })

    it('rejects a SHA shorter than 40 hex characters', async () => {
      // #given
      const client = makeClient()
      const observation = {...VALID_OBSERVATION, head: {kind: 'attached', branch: 'main', sha: 'abc123'}}
      const fetchMock = mockFetch({ok: true, json: async () => ({ok: true, observation})})
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.inspect(makeInspectRequest())

      // #then
      expect(result).toEqual(err({kind: 'parse-error'}))
      vi.unstubAllGlobals()
    })

    it('rejects a SHA with non-hex characters', async () => {
      // #given
      const client = makeClient()
      const observation = {...VALID_OBSERVATION, head: {kind: 'attached', branch: 'main', sha: `g${'a'.repeat(39)}`}}
      const fetchMock = mockFetch({ok: true, json: async () => ({ok: true, observation})})
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.inspect(makeInspectRequest())

      // #then
      expect(result).toEqual(err({kind: 'parse-error'}))
      vi.unstubAllGlobals()
    })

    it('rejects an uppercase SHA', async () => {
      // #given — git rev-parse always emits lowercase hex; uppercase is untrustworthy wire data.
      const client = makeClient()
      const observation = {...VALID_OBSERVATION, head: {kind: 'attached', branch: 'main', sha: 'A'.repeat(40)}}
      const fetchMock = mockFetch({ok: true, json: async () => ({ok: true, observation})})
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.inspect(makeInspectRequest())

      // #then
      expect(result).toEqual(err({kind: 'parse-error'}))
      vi.unstubAllGlobals()
    })

    it('rejects a malformed timestamp (non-canonical, e.g. bare date)', async () => {
      // #given
      const client = makeClient()
      const observation = {...VALID_OBSERVATION, observedAt: '2026-01-01'}
      const fetchMock = mockFetch({ok: true, json: async () => ({ok: true, observation})})
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.inspect(makeInspectRequest())

      // #then
      expect(result).toEqual(err({kind: 'parse-error'}))
      vi.unstubAllGlobals()
    })

    it('rejects an unparseable timestamp', async () => {
      // #given
      const client = makeClient()
      const observation = {...VALID_OBSERVATION, observedAt: 'not-a-date'}
      const fetchMock = mockFetch({ok: true, json: async () => ({ok: true, observation})})
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.inspect(makeInspectRequest())

      // #then
      expect(result).toEqual(err({kind: 'parse-error'}))
      vi.unstubAllGlobals()
    })

    it('rejects a response missing the observation field entirely', async () => {
      // #given
      const client = makeClient()
      const fetchMock = mockFetch({ok: true, json: async () => ({ok: true})})
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.inspect(makeInspectRequest())

      // #then
      expect(result).toEqual(err({kind: 'parse-error'}))
      vi.unstubAllGlobals()
    })

    it('rejects an unknown top-level inspect-error code', async () => {
      // #given
      const client = makeClient()
      const fetchMock = mockFetch({ok: false, status: 500, json: async () => ({ok: false, error: 'made-up-code'})})
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.inspect(makeInspectRequest())

      // #then
      expect(result).toEqual(err({kind: 'http-error', status: 500}))
      vi.unstubAllGlobals()
    })

    it('returns parse-error when response body has an unrelated shape', async () => {
      // #given
      const client = makeClient()
      const fetchMock = mockFetch({ok: true, json: async () => ({unexpected: 'shape'})})
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.inspect(makeInspectRequest())

      // #then
      expect(result).toEqual(err({kind: 'parse-error'}))
      vi.unstubAllGlobals()
    })
  })
})

// ---------------------------------------------------------------------------
// update tests
// ---------------------------------------------------------------------------

describe('WorkspaceClient.update', () => {
  describe('happy path', () => {
    it('returns ok(UpdateReady) on HTTP 200 with a fast-forward result', async () => {
      // #given
      const client = makeClient()
      const readyResult = {
        kind: 'ready',
        change: 'fast-forward',
        branch: 'main',
        sha: 'b'.repeat(40),
        fromSha: 'a'.repeat(40),
        checkedAt: '2026-01-01T00:00:00.000Z',
      }
      const fetchMock = mockFetch({ok: true, status: 200, json: async () => readyResult})
      vi.stubGlobal('fetch', fetchMock)

      // #when
      const result = await client.update(makeUpdateRequest())

      // #then
      expect(result).toEqual(ok(readyResult))
      vi.unstubAllGlobals()
    })

    it('sends the bearer token on Authorization', async () => {
      // #given
      const client = makeClient()
      const fetchMock = mockFetch({ok: false, status: 404, json: async () => ({kind: 'no-checkout'})})
      vi.stubGlobal('fetch', fetchMock)

      // #when
      await client.update(makeUpdateRequest())

      // #then
      expect(fetchMock).toHaveBeenCalledWith(
        'http://workspace:9100/update',
        expect.objectContaining({
          headers: {'Content-Type': 'application/json', Authorization: `Bearer ${TEST_TOKEN}`},
        }),
      )
      vi.unstubAllGlobals()
    })
  })

  describe('status mapping', () => {
    it('404 no-checkout → ok(result)', async () => {
      const client = makeClient()
      const body = {kind: 'no-checkout'}
      vi.stubGlobal('fetch', mockFetch({ok: false, status: 404, json: async () => body}))
      const result = await client.update(makeUpdateRequest())
      expect(result).toEqual(ok(body))
      vi.unstubAllGlobals()
    })

    it('409 refused → ok(result)', async () => {
      const client = makeClient()
      const body = {kind: 'refused', reason: 'needs-recovery'}
      vi.stubGlobal('fetch', mockFetch({ok: false, status: 409, json: async () => body}))
      const result = await client.update(makeUpdateRequest())
      expect(result).toEqual(ok(body))
      vi.unstubAllGlobals()
    })

    it('502 failed (permanent) → ok(result)', async () => {
      const client = makeClient()
      const body = {kind: 'failed', reason: 'fetch-not-found', mutationStarted: false, permanent: true}
      vi.stubGlobal('fetch', mockFetch({ok: false, status: 502, json: async () => body}))
      const result = await client.update(makeUpdateRequest())
      expect(result).toEqual(ok(body))
      vi.unstubAllGlobals()
    })

    it('503 failed (not permanent) → ok(result)', async () => {
      const client = makeClient()
      const body = {kind: 'failed', reason: 'fetch-auth-rejected', mutationStarted: false, permanent: false}
      vi.stubGlobal('fetch', mockFetch({ok: false, status: 503, json: async () => body}))
      const result = await client.update(makeUpdateRequest())
      expect(result).toEqual(ok(body))
      vi.unstubAllGlobals()
    })

    it('504 failed (fetch-timeout) → ok(result)', async () => {
      const client = makeClient()
      const body = {kind: 'failed', reason: 'fetch-timeout', mutationStarted: false, permanent: false}
      vi.stubGlobal('fetch', mockFetch({ok: false, status: 504, json: async () => body}))
      const result = await client.update(makeUpdateRequest())
      expect(result).toEqual(ok(body))
      vi.unstubAllGlobals()
    })

    it('400 (validation failure) → http-error, never parsed as a domain result', async () => {
      const client = makeClient()
      vi.stubGlobal(
        'fetch',
        mockFetch({ok: false, status: 400, json: async () => ({ok: false, error: 'invalid-owner'})}),
      )
      const result = await client.update(makeUpdateRequest())
      expect(result).toEqual(err({kind: 'http-error', status: 400}))
      vi.unstubAllGlobals()
    })

    it('401 (bad bearer) → http-error', async () => {
      const client = makeClient()
      vi.stubGlobal(
        'fetch',
        mockFetch({ok: false, status: 401, json: async () => ({ok: false, error: 'unauthorized'})}),
      )
      const result = await client.update(makeUpdateRequest())
      expect(result).toEqual(err({kind: 'http-error', status: 401}))
      vi.unstubAllGlobals()
    })

    it('malformed body on 200 → parse-error, never cast', async () => {
      const client = makeClient()
      vi.stubGlobal('fetch', mockFetch({ok: true, status: 200, json: async () => ({unexpected: 'shape'})}))
      const result = await client.update(makeUpdateRequest())
      expect(result).toEqual(err({kind: 'parse-error'}))
      vi.unstubAllGlobals()
    })

    it('200 ready/fast-forward with fromSha equal to sha (degenerate, no real advance) → parse-error, never normalized to unchanged', async () => {
      const client = makeClient()
      const body = {
        kind: 'ready',
        change: 'fast-forward',
        branch: 'main',
        sha: 'a'.repeat(40),
        fromSha: 'a'.repeat(40),
        checkedAt: '2026-01-01T00:00:00.000Z',
      }
      vi.stubGlobal('fetch', mockFetch({ok: true, status: 200, json: async () => body}))
      const result = await client.update(makeUpdateRequest())
      expect(result).toEqual(err({kind: 'parse-error'}))
      vi.unstubAllGlobals()
    })

    it('200 ready/fast-forward missing fromSha → parse-error', async () => {
      const client = makeClient()
      const body = {
        kind: 'ready',
        change: 'fast-forward',
        branch: 'main',
        sha: 'a'.repeat(40),
        checkedAt: '2026-01-01T00:00:00.000Z',
      }
      vi.stubGlobal('fetch', mockFetch({ok: true, status: 200, json: async () => body}))
      const result = await client.update(makeUpdateRequest())
      expect(result).toEqual(err({kind: 'parse-error'}))
      vi.unstubAllGlobals()
    })

    it('200 ready/unchanged carrying a fromSha → parse-error', async () => {
      const client = makeClient()
      const body = {
        kind: 'ready',
        change: 'unchanged',
        branch: 'main',
        sha: 'a'.repeat(40),
        fromSha: 'b'.repeat(40),
        checkedAt: '2026-01-01T00:00:00.000Z',
      }
      vi.stubGlobal('fetch', mockFetch({ok: true, status: 200, json: async () => body}))
      const result = await client.update(makeUpdateRequest())
      expect(result).toEqual(err({kind: 'parse-error'}))
      vi.unstubAllGlobals()
    })

    it('non-JSON body → parse-error', async () => {
      const client = makeClient()
      const fetchMock = mockFetch({
        ok: true,
        status: 200,
        json: async () => {
          throw new SyntaxError('bad json')
        },
      })
      vi.stubGlobal('fetch', fetchMock)
      const result = await client.update(makeUpdateRequest())
      expect(result).toEqual(err({kind: 'parse-error'}))
      vi.unstubAllGlobals()
    })
  })

  describe('deadline (100s default, bounded by a caller-supplied remainingBudgetMs)', () => {
    it('aborts at ~5s when remainingBudgetMs=5000, not at the 100s default', async () => {
      // #given
      vi.useFakeTimers()
      const client = makeClient()
      vi.stubGlobal('fetch', mockHangingFetch())

      // #when
      const resultPromise = client.update(makeUpdateRequest(), {remainingBudgetMs: 5_000})
      await vi.advanceTimersByTimeAsync(5_000)
      const result = await resultPromise

      // #then
      expect(result).toEqual(err({kind: 'timeout'}))
      vi.useRealTimers()
      vi.unstubAllGlobals()
    })

    it('does NOT abort before remainingBudgetMs elapses', async () => {
      // #given
      vi.useFakeTimers()
      const client = makeClient()
      vi.stubGlobal('fetch', mockHangingFetch())

      // #when — advance to just short of the 5s ceiling
      const resultPromise = client.update(makeUpdateRequest(), {remainingBudgetMs: 5_000})
      await vi.advanceTimersByTimeAsync(4_999)
      let settled = false
      resultPromise
        .then(() => {
          settled = true
        })
        .catch(() => {
          settled = true
        })
      await Promise.resolve()

      // #then
      expect(settled).toBe(false)

      // Cleanup: let it actually settle so the test doesn't leak a dangling timer.
      await vi.advanceTimersByTimeAsync(1)
      await resultPromise
      vi.useRealTimers()
      vi.unstubAllGlobals()
    })

    it('falls back to the 100s default ceiling when no remainingBudgetMs is given', async () => {
      // #given
      vi.useFakeTimers()
      const client = makeClient()
      vi.stubGlobal('fetch', mockHangingFetch())

      // #when
      const resultPromise = client.update(makeUpdateRequest())
      await vi.advanceTimersByTimeAsync(100_000)
      const result = await resultPromise

      // #then
      expect(result).toEqual(err({kind: 'timeout'}))
      vi.useRealTimers()
      vi.unstubAllGlobals()
    })

    it('a remainingBudgetMs LARGER than the 100s default is still capped at 100s (the lesser wins)', async () => {
      // #given
      vi.useFakeTimers()
      const client = makeClient()
      vi.stubGlobal('fetch', mockHangingFetch())

      // #when
      const resultPromise = client.update(makeUpdateRequest(), {remainingBudgetMs: 600_000})
      await vi.advanceTimersByTimeAsync(100_000)
      const result = await resultPromise

      // #then
      expect(result).toEqual(err({kind: 'timeout'}))
      vi.useRealTimers()
      vi.unstubAllGlobals()
    })
  })
})

// ---------------------------------------------------------------------------
// previewRecovery tests
// ---------------------------------------------------------------------------

describe('WorkspaceClient.previewRecovery', () => {
  describe('happy path', () => {
    it('returns ok(result) on HTTP 200 with an opaque preview', async () => {
      const client = makeClient()
      const body = {
        kind: 'ok',
        preview: {
          inspectionSafe: false,
          estimatedSizeBytes: 10,
          entryCount: 2,
          sizeMeasurementComplete: true,
          retention: {generationCount: 0, hasUnknownSize: false, totalBytes: 0, maxGenerations: 5, maxBytes: 1024},
          fingerprint: 'fp',
        },
      }
      vi.stubGlobal('fetch', mockFetch({ok: true, status: 200, json: async () => body}))
      const result = await client.previewRecovery(makePreviewRecoveryRequest())
      expect(result).toEqual(ok(body))
      vi.unstubAllGlobals()
    })

    it('sends the bearer token', async () => {
      const client = makeClient()
      const fetchMock = mockFetch({ok: false, status: 404, json: async () => ({kind: 'no-checkout'})})
      vi.stubGlobal('fetch', fetchMock)
      await client.previewRecovery(makePreviewRecoveryRequest())
      expect(fetchMock).toHaveBeenCalledWith(
        'http://workspace:9100/recover/preview',
        expect.objectContaining({
          headers: {'Content-Type': 'application/json', Authorization: `Bearer ${TEST_TOKEN}`},
        }),
      )
      vi.unstubAllGlobals()
    })
  })

  describe('status mapping', () => {
    it('404 no-checkout → ok(result)', async () => {
      const client = makeClient()
      const body = {kind: 'no-checkout'}
      vi.stubGlobal('fetch', mockFetch({ok: false, status: 404, json: async () => body}))
      expect(await client.previewRecovery(makePreviewRecoveryRequest())).toEqual(ok(body))
      vi.unstubAllGlobals()
    })

    it('409 refused → ok(result)', async () => {
      const client = makeClient()
      const body = {kind: 'refused', reason: 'maintenance-hold'}
      vi.stubGlobal('fetch', mockFetch({ok: false, status: 409, json: async () => body}))
      expect(await client.previewRecovery(makePreviewRecoveryRequest())).toEqual(ok(body))
      vi.unstubAllGlobals()
    })

    it('503 failed → ok(result)', async () => {
      const client = makeClient()
      const body = {kind: 'failed', reason: 'termination-unconfirmed'}
      vi.stubGlobal('fetch', mockFetch({ok: false, status: 503, json: async () => body}))
      expect(await client.previewRecovery(makePreviewRecoveryRequest())).toEqual(ok(body))
      vi.unstubAllGlobals()
    })

    it('400 → http-error', async () => {
      const client = makeClient()
      vi.stubGlobal(
        'fetch',
        mockFetch({ok: false, status: 400, json: async () => ({ok: false, error: 'invalid-owner'})}),
      )
      expect(await client.previewRecovery(makePreviewRecoveryRequest())).toEqual(err({kind: 'http-error', status: 400}))
      vi.unstubAllGlobals()
    })

    it('malformed body → parse-error, never cast', async () => {
      const client = makeClient()
      vi.stubGlobal('fetch', mockFetch({ok: true, status: 200, json: async () => ({unexpected: 'shape'})}))
      expect(await client.previewRecovery(makePreviewRecoveryRequest())).toEqual(err({kind: 'parse-error'}))
      vi.unstubAllGlobals()
    })
  })
})

describe('WorkspaceClient.previewRecovery — deadline', () => {
  it('aborts at the 45s ceiling under fake timers, not before', async () => {
    // #given
    vi.useFakeTimers()
    const client = makeClient()
    vi.stubGlobal('fetch', mockHangingFetch())

    // #when
    const resultPromise = client.previewRecovery(makePreviewRecoveryRequest())
    let settled = false
    resultPromise.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      },
    )
    await vi.advanceTimersByTimeAsync(44_999)
    const settledEarly = settled
    await vi.advanceTimersByTimeAsync(1)
    const result = await resultPromise

    // #then
    expect(settledEarly).toBe(false)
    expect(result).toEqual(err({kind: 'timeout'}))
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('honours a configured previewRecoveryTimeoutMs', async () => {
    // #given
    vi.useFakeTimers()
    const client = createWorkspaceClient({
      baseUrl: 'http://workspace:9100',
      token: TEST_TOKEN,
      previewRecoveryTimeoutMs: 2_000,
    })
    vi.stubGlobal('fetch', mockHangingFetch())

    // #when
    const resultPromise = client.previewRecovery(makePreviewRecoveryRequest())
    await vi.advanceTimersByTimeAsync(2_000)
    const result = await resultPromise

    // #then
    expect(result).toEqual(err({kind: 'timeout'}))
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('clears its timer once the response arrives, so no abort fires later', async () => {
    // #given
    vi.useFakeTimers()
    const client = makeClient()
    vi.stubGlobal('fetch', mockFetch({ok: false, status: 404, json: async () => ({kind: 'no-checkout'})}))

    // #when
    await client.previewRecovery(makePreviewRecoveryRequest())

    // #then
    expect(vi.getTimerCount()).toBe(0)
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })
})

// ---------------------------------------------------------------------------
// recover tests
// ---------------------------------------------------------------------------

describe('WorkspaceClient.recover', () => {
  describe('happy path', () => {
    it('returns ok(result) on HTTP 200', async () => {
      const client = makeClient()
      const body = {kind: 'ok', recoveryId: 'gen-1', sha: 'a'.repeat(40), branch: 'main'}
      vi.stubGlobal('fetch', mockFetch({ok: true, status: 200, json: async () => body}))
      expect(await client.recover(makeExecuteRecoveryRequest())).toEqual(ok(body))
      vi.unstubAllGlobals()
    })

    it('sends the bearer token', async () => {
      const client = makeClient()
      const fetchMock = mockFetch({ok: false, status: 404, json: async () => ({kind: 'no-checkout'})})
      vi.stubGlobal('fetch', fetchMock)
      await client.recover(makeExecuteRecoveryRequest())
      expect(fetchMock).toHaveBeenCalledWith(
        'http://workspace:9100/recover',
        expect.objectContaining({
          headers: {'Content-Type': 'application/json', Authorization: `Bearer ${TEST_TOKEN}`},
        }),
      )
      vi.unstubAllGlobals()
    })
  })

  describe('status mapping', () => {
    it('404 no-checkout → ok(result)', async () => {
      const client = makeClient()
      const body = {kind: 'no-checkout'}
      vi.stubGlobal('fetch', mockFetch({ok: false, status: 404, json: async () => body}))
      expect(await client.recover(makeExecuteRecoveryRequest())).toEqual(ok(body))
      vi.unstubAllGlobals()
    })

    it('409 refused (quota-exceeded, with usage) → ok(result)', async () => {
      const client = makeClient()
      const body = {
        kind: 'refused',
        reason: 'quota-exceeded',
        usage: {generationCount: 5, hasUnknownSize: false, totalBytes: 1000, maxGenerations: 5, maxBytes: 1024},
      }
      vi.stubGlobal('fetch', mockFetch({ok: false, status: 409, json: async () => body}))
      expect(await client.recover(makeExecuteRecoveryRequest())).toEqual(ok(body))
      vi.unstubAllGlobals()
    })

    it('503 failed → ok(result)', async () => {
      const client = makeClient()
      const body = {kind: 'failed', reason: 'build-failed'}
      vi.stubGlobal('fetch', mockFetch({ok: false, status: 503, json: async () => body}))
      expect(await client.recover(makeExecuteRecoveryRequest())).toEqual(ok(body))
      vi.unstubAllGlobals()
    })

    it('accepts the rollback-failed failure reason on 503 (and rejects an unknown one)', async () => {
      const client = makeClient()
      const body = {kind: 'failed', reason: 'rollback-failed'}
      vi.stubGlobal('fetch', mockFetch({ok: false, status: 503, json: async () => body}))
      expect(await client.recover(makeExecuteRecoveryRequest())).toEqual(ok(body))
      vi.stubGlobal(
        'fetch',
        mockFetch({ok: false, status: 503, json: async () => ({kind: 'failed', reason: 'made-up'})}),
      )
      expect(await client.recover(makeExecuteRecoveryRequest())).toEqual(err({kind: 'parse-error'}))
      vi.unstubAllGlobals()
    })

    it('401 → http-error', async () => {
      const client = makeClient()
      vi.stubGlobal(
        'fetch',
        mockFetch({ok: false, status: 401, json: async () => ({ok: false, error: 'unauthorized'})}),
      )
      expect(await client.recover(makeExecuteRecoveryRequest())).toEqual(err({kind: 'http-error', status: 401}))
      vi.unstubAllGlobals()
    })

    it('malformed body → parse-error, never cast', async () => {
      const client = makeClient()
      vi.stubGlobal('fetch', mockFetch({ok: true, status: 200, json: async () => ({unexpected: 'shape'})}))
      expect(await client.recover(makeExecuteRecoveryRequest())).toEqual(err({kind: 'parse-error'}))
      vi.unstubAllGlobals()
    })
  })
})

describe('WorkspaceClient.recover — run attribution and deadline', () => {
  const RUN_ID = '3f2b8c1e-5d4a-4b7e-9a10-6c2d8e4f1a23'

  it('sends the optional runId in the request body', async () => {
    // #given
    const client = makeClient()
    const fetchMock = mockFetch({ok: false, status: 404, json: async () => ({kind: 'no-checkout'})})
    vi.stubGlobal('fetch', fetchMock)

    // #when
    await client.recover(makeExecuteRecoveryRequest({runId: RUN_ID}))

    // #then
    const init = fetchMock.mock.calls[0]?.[1] as {body: string}
    expect(JSON.parse(init.body)).toMatchObject({runId: RUN_ID})
    vi.unstubAllGlobals()
  })

  it('sends no runId key when the request carries none', async () => {
    // #given
    const client = makeClient()
    const fetchMock = mockFetch({ok: false, status: 404, json: async () => ({kind: 'no-checkout'})})
    vi.stubGlobal('fetch', fetchMock)

    // #when
    await client.recover(makeExecuteRecoveryRequest())

    // #then
    const init = fetchMock.mock.calls[0]?.[1] as {body: string}
    expect(JSON.parse(init.body)).not.toHaveProperty('runId')
    vi.unstubAllGlobals()
  })

  it('aborts at the 5 minute ceiling under fake timers, not before', async () => {
    // #given
    vi.useFakeTimers()
    const client = makeClient()
    vi.stubGlobal('fetch', mockHangingFetch())

    // #when
    const resultPromise = client.recover(makeExecuteRecoveryRequest())
    let settled = false
    resultPromise.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      },
    )
    await vi.advanceTimersByTimeAsync(299_999)
    const settledEarly = settled
    await vi.advanceTimersByTimeAsync(1)
    const result = await resultPromise

    // #then
    expect(settledEarly).toBe(false)
    expect(result).toEqual(err({kind: 'timeout'}))
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('honours a configured recoverTimeoutMs', async () => {
    // #given
    vi.useFakeTimers()
    const client = createWorkspaceClient({baseUrl: 'http://workspace:9100', token: TEST_TOKEN, recoverTimeoutMs: 3_000})
    vi.stubGlobal('fetch', mockHangingFetch())

    // #when
    const resultPromise = client.recover(makeExecuteRecoveryRequest())
    await vi.advanceTimersByTimeAsync(3_000)
    const result = await resultPromise

    // #then
    expect(result).toEqual(err({kind: 'timeout'}))
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('clears its timer once the response arrives, so no abort fires later', async () => {
    // #given
    vi.useFakeTimers()
    const client = makeClient()
    vi.stubGlobal('fetch', mockFetch({ok: false, status: 404, json: async () => ({kind: 'no-checkout'})}))

    // #when
    await client.recover(makeExecuteRecoveryRequest())

    // #then
    expect(vi.getTimerCount()).toBe(0)
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })
})

// ---------------------------------------------------------------------------
// listBackups tests
// ---------------------------------------------------------------------------

describe('WorkspaceClient.listBackups', () => {
  describe('happy path', () => {
    it('returns ok(result) on HTTP 200 with an empty list', async () => {
      const client = makeClient()
      const body = {kind: 'ok', backups: [], totalBytes: 0}
      vi.stubGlobal('fetch', mockFetch({ok: true, status: 200, json: async () => body}))
      expect(await client.listBackups('testowner', 'testrepo')).toEqual(ok(body))
      vi.unstubAllGlobals()
    })

    it('sends the bearer token and GETs the owner/repo path', async () => {
      const client = makeClient()
      const fetchMock = mockFetch({ok: true, status: 200, json: async () => ({kind: 'ok', backups: [], totalBytes: 0})})
      vi.stubGlobal('fetch', fetchMock)
      await client.listBackups('testowner', 'testrepo')
      expect(fetchMock).toHaveBeenCalledWith(
        'http://workspace:9100/backups/testowner/testrepo',
        expect.objectContaining({method: 'GET', headers: {Authorization: `Bearer ${TEST_TOKEN}`}}),
      )
      vi.unstubAllGlobals()
    })
  })

  describe('run attribution', () => {
    const entry = {
      id: 'gen-1',
      metadataOk: true,
      createdAt: '2026-10-22T00:00:00.000Z',
      sizeBytes: 10,
      sizeComplete: true,
    }

    it('passes a backup entry carrying a runId through', async () => {
      const client = makeClient()
      const body = {kind: 'ok', backups: [{...entry, runId: '3f2b8c1e-5d4a-4b7e-9a10-6c2d8e4f1a23'}], totalBytes: 10}
      vi.stubGlobal('fetch', mockFetch({ok: true, status: 200, json: async () => body}))
      expect(await client.listBackups('testowner', 'testrepo')).toEqual(ok(body))
      vi.unstubAllGlobals()
    })

    it('still accepts a backup entry with no runId (metadata written before attribution)', async () => {
      const client = makeClient()
      const body = {kind: 'ok', backups: [entry], totalBytes: 10}
      vi.stubGlobal('fetch', mockFetch({ok: true, status: 200, json: async () => body}))
      expect(await client.listBackups('testowner', 'testrepo')).toEqual(ok(body))
      vi.unstubAllGlobals()
    })

    it.each([
      ['a non-string', 42],
      ['an empty string', ''],
      ['an unsafe string', '`](http://evil)\n'],
    ])('rejects %s runId as a parse-error rather than rendering it', async (_label, runId) => {
      const client = makeClient()
      const body = {kind: 'ok', backups: [{...entry, runId}], totalBytes: 10}
      vi.stubGlobal('fetch', mockFetch({ok: true, status: 200, json: async () => body}))
      expect(await client.listBackups('testowner', 'testrepo')).toEqual(err({kind: 'parse-error'}))
      vi.unstubAllGlobals()
    })
  })

  describe('status mapping', () => {
    it('503 failed → ok(result)', async () => {
      const client = makeClient()
      const body = {kind: 'failed'}
      vi.stubGlobal('fetch', mockFetch({ok: false, status: 503, json: async () => body}))
      expect(await client.listBackups('testowner', 'testrepo')).toEqual(ok(body))
      vi.unstubAllGlobals()
    })

    it('401 → http-error', async () => {
      const client = makeClient()
      vi.stubGlobal(
        'fetch',
        mockFetch({ok: false, status: 401, json: async () => ({ok: false, error: 'unauthorized'})}),
      )
      expect(await client.listBackups('testowner', 'testrepo')).toEqual(err({kind: 'http-error', status: 401}))
      vi.unstubAllGlobals()
    })

    it('malformed body → parse-error, never cast', async () => {
      const client = makeClient()
      vi.stubGlobal('fetch', mockFetch({ok: true, status: 200, json: async () => ({unexpected: 'shape'})}))
      expect(await client.listBackups('testowner', 'testrepo')).toEqual(err({kind: 'parse-error'}))
      vi.unstubAllGlobals()
    })
  })
})

// ---------------------------------------------------------------------------
// deleteBackup tests
// ---------------------------------------------------------------------------

describe('WorkspaceClient.deleteBackup', () => {
  describe('happy path', () => {
    it('returns ok({kind: "ok"}) on HTTP 200', async () => {
      const client = makeClient()
      vi.stubGlobal('fetch', mockFetch({ok: true, status: 200, json: async () => ({kind: 'ok'})}))
      expect(await client.deleteBackup('testowner', 'testrepo', 'gen-1')).toEqual(ok({kind: 'ok'}))
      vi.unstubAllGlobals()
    })

    it('sends the bearer token and DELETEs the owner/repo/id path', async () => {
      const client = makeClient()
      const fetchMock = mockFetch({ok: true, status: 200, json: async () => ({kind: 'ok'})})
      vi.stubGlobal('fetch', fetchMock)
      await client.deleteBackup('testowner', 'testrepo', 'gen-1')
      expect(fetchMock).toHaveBeenCalledWith(
        'http://workspace:9100/backups/testowner/testrepo/gen-1',
        expect.objectContaining({method: 'DELETE', headers: {Authorization: `Bearer ${TEST_TOKEN}`}}),
      )
      vi.unstubAllGlobals()
    })
  })

  describe('status mapping', () => {
    it('400 refused invalid-id → ok(result) — a DOMAIN result, not folded into http-error', async () => {
      const client = makeClient()
      const body = {kind: 'refused', reason: 'invalid-id'}
      vi.stubGlobal('fetch', mockFetch({ok: false, status: 400, json: async () => body}))
      expect(await client.deleteBackup('testowner', 'testrepo', 'bad..id')).toEqual(ok(body))
      vi.unstubAllGlobals()
    })

    it('404 refused not-found → ok(result)', async () => {
      const client = makeClient()
      const body = {kind: 'refused', reason: 'not-found'}
      vi.stubGlobal('fetch', mockFetch({ok: false, status: 404, json: async () => body}))
      expect(await client.deleteBackup('testowner', 'testrepo', 'gen-1')).toEqual(ok(body))
      vi.unstubAllGlobals()
    })

    it('409 refused maintenance-hold → ok(result)', async () => {
      const client = makeClient()
      const body = {kind: 'refused', reason: 'maintenance-hold'}
      vi.stubGlobal('fetch', mockFetch({ok: false, status: 409, json: async () => body}))
      expect(await client.deleteBackup('testowner', 'testrepo', 'gen-1')).toEqual(ok(body))
      vi.unstubAllGlobals()
    })

    it('503 failed → ok(result)', async () => {
      const client = makeClient()
      const body = {kind: 'failed'}
      vi.stubGlobal('fetch', mockFetch({ok: false, status: 503, json: async () => body}))
      expect(await client.deleteBackup('testowner', 'testrepo', 'gen-1')).toEqual(ok(body))
      vi.unstubAllGlobals()
    })

    it('401 → http-error', async () => {
      const client = makeClient()
      vi.stubGlobal(
        'fetch',
        mockFetch({ok: false, status: 401, json: async () => ({ok: false, error: 'unauthorized'})}),
      )
      expect(await client.deleteBackup('testowner', 'testrepo', 'gen-1')).toEqual(
        err({kind: 'http-error', status: 401}),
      )
      vi.unstubAllGlobals()
    })

    it('malformed body → parse-error, never cast', async () => {
      const client = makeClient()
      vi.stubGlobal('fetch', mockFetch({ok: true, status: 200, json: async () => ({unexpected: 'shape'})}))
      expect(await client.deleteBackup('testowner', 'testrepo', 'gen-1')).toEqual(err({kind: 'parse-error'}))
      vi.unstubAllGlobals()
    })
  })
})

describe('totalRecoveryCeilingMs', () => {
  it('sums every workspace call a recovery makes at the ceilings the client applies by default', () => {
    // #given preview 45s, recover 300s, update 100s and the backup lookup 60s
    // #when / #then
    expect(totalRecoveryCeilingMs()).toBe(45_000 + 300_000 + 100_000 + 60_000)
  })

  it('uses the configured ceilings, not the defaults, when the client was built with overrides', () => {
    // #given
    const options = {
      previewRecoveryTimeoutMs: 1_000,
      recoverTimeoutMs: 20_000,
      updateTimeoutMs: 3_000,
      listBackupsTimeoutMs: 4_000,
    }

    // #when / #then
    expect(totalRecoveryCeilingMs(options)).toBe(28_000)
  })

  it('falls back to the default for each ceiling that is not configured', () => {
    // #given only recover is overridden
    // #when / #then
    expect(totalRecoveryCeilingMs({recoverTimeoutMs: 10_000})).toBe(45_000 + 10_000 + 100_000 + 60_000)
  })
})

// ---------------------------------------------------------------------------
// Bounded body read: the deadline covers fetch AND the JSON read
// ---------------------------------------------------------------------------

/**
 * Headers arrive (a 200), but the body never does. `json()` settles only when the request's own
 * signal aborts, exactly as a real streamed body read would.
 */
function mockStalledBodyFetch(status = 200): ReturnType<typeof vi.fn> {
  return vi.fn().mockImplementation(async (_url: string, init: {signal: AbortSignal}) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          reject(Object.assign(new Error('The operation was aborted'), {name: 'AbortError'}))
        })
      }),
  }))
}

describe('WorkspaceClient — a stalled response body is bounded by the call ceiling', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  const CALLS = [
    [
      'previewRecovery',
      45_000,
      async (c: ReturnType<typeof makeClient>) => c.previewRecovery(makePreviewRecoveryRequest()),
    ],
    ['recover', 300_000, async (c: ReturnType<typeof makeClient>) => c.recover(makeExecuteRecoveryRequest())],
    ['update', 100_000, async (c: ReturnType<typeof makeClient>) => c.update(makeUpdateRequest())],
  ] as const

  it.each(CALLS)(
    '%s: headers then a body that never settles returns timeout at the ceiling, not before',
    async (_name, ceilingMs, call) => {
      // #given
      vi.useFakeTimers()
      vi.stubGlobal('fetch', mockStalledBodyFetch())
      const client = makeClient()

      // #when
      const resultPromise = call(client)
      let settled = false
      resultPromise.then(
        () => {
          settled = true
        },
        () => {
          settled = true
        },
      )
      await vi.advanceTimersByTimeAsync(ceilingMs - 1)
      const settledEarly = settled
      await vi.advanceTimersByTimeAsync(1)

      // #then a body-read abort is a timeout, never a parse-error
      expect(settledEarly).toBe(false)
      expect(await resultPromise).toEqual(err({kind: 'timeout'}))
    },
  )

  it.each(CALLS)(
    '%s: a body read that errors for another reason is still a parse-error',
    async (_name, _ceilingMs, call) => {
      // #given
      vi.stubGlobal(
        'fetch',
        mockFetch({
          ok: true,
          status: 200,
          json: async () => {
            throw new SyntaxError('bad json')
          },
        }),
      )

      // #when / #then
      expect(await call(makeClient())).toEqual(err({kind: 'parse-error'}))
    },
  )

  it.each(CALLS)('%s: leaves no timer armed after the body is parsed', async (_name, _ceilingMs, call) => {
    // #given
    vi.useFakeTimers()
    vi.stubGlobal('fetch', mockFetch({ok: true, status: 200, json: async () => ({unexpected: 'shape'})}))

    // #when
    await call(makeClient())

    // #then
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(CALLS)(
    '%s: a non-accepted status returns http-error without reading the body, and clears its timer',
    async (_name, _ceilingMs, call) => {
      // #given a 500 whose body would stall forever
      vi.useFakeTimers()
      vi.stubGlobal('fetch', mockStalledBodyFetch(500))

      // #when
      const result = await call(makeClient())

      // #then
      expect(result).toEqual(err({kind: 'http-error', status: 500}))
      expect(vi.getTimerCount()).toBe(0)
    },
  )
})
