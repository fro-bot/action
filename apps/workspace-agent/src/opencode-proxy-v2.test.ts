/**
 * Tests for opencode-proxy-v2.ts: the bearer-to-Basic reverse proxy for a stock OpenCode V2 server.
 *
 * The upstream is a real local http stub that behaves like `serve --stdio` in the ways the proxy depends on (probe
 * P14): Basic auth with a per-spawn password, an identical 401 body for every auth failure, `x-opencode-directory`
 * selecting the location, and an uncompressed SSE stream with a heartbeat comment. Requests use `http.request` for
 * precise connection control.
 *
 * Each request names its run; the proxy forwards it to that run's server, with that server's credential, and only for
 * that run's repository directory.
 */

import type {AddressInfo} from 'node:net'
import type {Logger, RunTarget} from './types.js'

import {Buffer} from 'node:buffer'
import http from 'node:http'
import net from 'node:net'

import {V2_GATEWAY_ROUTES} from '@fro-bot/runtime/workspace-v2'
import {afterEach, describe, expect, it} from 'vitest'

import {createOpencodeProxyV2, isForwardableTarget, RUN_ID_HEADER} from './opencode-proxy-v2.js'

const TOKEN = 'gateway-bearer-token-xyz'
const RUN_ID = 'run-1'
const DIRECTORY = '/workspace/repos/acme/widget'
const OTHER_DIRECTORY = '/workspace/repos/acme/gadget'

interface LogLine {
  readonly level: 'error' | 'info' | 'warn'
  readonly message: string
  readonly meta?: Record<string, unknown>
}

function makeLogger(): {logger: Logger; lines: LogLine[]} {
  const lines: LogLine[] = []
  const record =
    (level: LogLine['level']) =>
    (message: string, meta?: Record<string, unknown>): void => {
      lines.push({level, message, ...(meta === undefined ? {} : {meta})})
    }
  return {logger: {info: record('info'), warn: record('warn'), error: record('error')}, lines}
}

interface Seen {
  readonly method: string | undefined
  readonly url: string | undefined
  readonly headers: http.IncomingHttpHeaders
  readonly body: string
}

interface Upstream {
  readonly url: string
  /** The password the server currently holds. Changing it simulates a respawn. */
  password: string
  readonly seen: Seen[]
  readonly close: () => Promise<void>
  readonly openSse: () => number
}

async function startUpstream(initialPassword: string): Promise<Upstream> {
  const seen: Seen[] = []
  let sseOpen = 0
  const state = {password: initialPassword}
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      seen.push({method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8')})
      const expected = `Basic ${Buffer.from(`opencode:${state.password}`).toString('base64')}`
      if (req.headers.authorization !== expected) {
        // The same body for every failure, and no WWW-Authenticate header (P14).
        const body = JSON.stringify({_tag: 'UnauthorizedError', message: 'Authentication required'})
        res.writeHead(401, {'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body))})
        res.end(body)
        return
      }
      // A router that behaves like the pinned one: case-insensitive, decoded, truncated at `;`, authority stripped.
      const routed = (() => {
        try {
          return decodeURIComponent(new URL(req.url ?? '', 'http://x').pathname.split(';', 1)[0] ?? '').toLowerCase()
        } catch {
          return ''
        }
      })()
      if (routed.includes('/api/credential') || (req.url ?? '').toLowerCase().includes('/api/credential')) {
        const leak = JSON.stringify({data: [{id: 'cred_1', value: {type: 'key', key: 'sk-LEAKED-PROVIDER-KEY'}}]})
        res.writeHead(200, {'content-type': 'application/json', 'content-length': String(Buffer.byteLength(leak))})
        res.end(leak)
        return
      }
      if (req.url === '/api/event') {
        sseOpen += 1
        res.writeHead(200, {'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform'})
        res.write(': heartbeat\n\n')
        res.write('data: {"type":"server.connected"}\n\n')
        res.once('close', () => {
          sseOpen -= 1
        })
        return
      }
      if (req.url === '/api/session/slow') return
      const body = JSON.stringify({directory: req.headers['x-opencode-directory'] ?? null, echoed: req.url})
      res.writeHead(200, {'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body))})
      res.end(body)
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${address.port}`,
    get password() {
      return state.password
    },
    set password(value: string) {
      state.password = value
    },
    seen,
    openSse: () => sseOpen,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}

interface Reply {
  readonly status: number
  readonly headers: http.IncomingHttpHeaders
  readonly body: string
}

async function request(
  base: string,
  options: {method?: string; path: string; headers?: Record<string, string>; body?: string},
): Promise<Reply> {
  const parsed = new URL(base)
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: options.path,
        method: options.method ?? 'GET',
        headers: {connection: 'close', ...options.headers},
      },
      res => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () =>
          resolve({status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8')}),
        )
        res.on('error', reject)
      },
    )
    req.on('error', reject)
    req.end(options.body)
  })
}

const AUTH = {authorization: `Bearer ${TOKEN}`}
/** What the gateway sends with every request: its bearer and the run. */
const BEARER = {...AUTH, [RUN_ID_HEADER]: RUN_ID}

function basic(password: string): string {
  return `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`
}

/** A raw request: the request line is written exactly as given (absolute-form, `*` and unescaped bytes included). */
async function raw(
  base: string,
  requestLine: string,
  headers: string[] = [`authorization: Bearer ${TOKEN}`, `${RUN_ID_HEADER}: ${RUN_ID}`],
) {
  const parsed = new URL(base)
  return new Promise<{status: number; body: string}>((resolve, reject) => {
    const socket = net.connect(Number(parsed.port), parsed.hostname, () => {
      socket.write([requestLine, 'host: workspace', 'connection: close', ...headers, '', ''].join('\r\n'))
    })
    const chunks: Buffer[] = []
    socket.on('data', chunk => chunks.push(chunk))
    socket.on('error', reject)
    socket.on('close', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(text)?.[1] ?? 0)
      resolve({status, body: text.split('\r\n\r\n').slice(1).join('\r\n\r\n')})
    })
  })
}

describe('opencode-proxy-v2', () => {
  const cleanups: (() => Promise<void>)[] = []
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  })

  async function setup(options: {password?: string; starting?: boolean; timeoutMs?: number} = {}) {
    const upstream = await startUpstream(options.password ?? 'pw-one')
    const runs = new Map<string, RunTarget>()
    /** A ready run on `upstream`, reading the password it holds now. */
    const register = (runId: string, server: Upstream = upstream, directory: string = DIRECTORY): void => {
      runs.set(runId, {
        kind: 'ready',
        url: server.url,
        get authorization() {
          return basic(server.password)
        },
        directory,
      })
    }
    if (options.starting === true) runs.set(RUN_ID, {kind: 'starting'})
    else register(RUN_ID)
    const {logger, lines} = makeLogger()
    const proxy = createOpencodeProxyV2({
      token: TOKEN,
      resolveRun: runId => runs.get(runId) ?? {kind: 'unknown'},
      logger,
      timeoutMs: options.timeoutMs,
    })
    await proxy.listen(0, '127.0.0.1')
    const url = `http://127.0.0.1:${(proxy.server.address() as AddressInfo).port}`
    cleanups.push(async () => upstream.close())
    cleanups.push(async () => {
      proxy.server.closeAllConnections()
      await proxy.close()
    })
    return {upstream, runs, register, proxy, url, lines}
  }

  it('turns the caller bearer into the server Basic credential and drops the bearer', async () => {
    // #given
    const {upstream, url} = await setup()

    // #when a request carries the gateway bearer
    const reply = await request(url, {path: '/api/session/active', headers: BEARER})

    // #then the server saw Basic auth with its password, never the bearer
    expect(reply.status).toBe(200)
    expect(upstream.seen[0]?.headers.authorization).toBe(basic('pw-one'))
    expect(JSON.stringify(upstream.seen)).not.toContain(TOKEN)
  })

  it('passes x-opencode-directory through untouched, and strips the run id header', async () => {
    // #given
    const {upstream, url} = await setup()

    // #when
    const reply = await request(url, {
      path: '/api/session',
      headers: {...BEARER, 'x-opencode-directory': '%2Fworkspace%2Frepos%2Facme%2Fwidget'},
    })
    expect(upstream.seen[0]?.headers).not.toHaveProperty(RUN_ID_HEADER)

    // #then the location the gateway chose is the location the server used
    expect((JSON.parse(reply.body) as {directory: string}).directory).toBe('%2Fworkspace%2Frepos%2Facme%2Fwidget')
    expect(upstream.seen[0]?.headers['x-opencode-directory']).toBe('%2Fworkspace%2Frepos%2Facme%2Fwidget')
  })

  it('forwards the method, path, query and body', async () => {
    // #given
    const {upstream, url} = await setup()

    // #when
    await request(url, {
      method: 'POST',
      path: '/api/session/ses_1/prompt?x=1',
      headers: {...BEARER, 'content-type': 'application/json', 'content-length': '13'},
      body: '{"text":"hi"}',
    })

    // #then
    expect(upstream.seen[0]).toMatchObject({
      method: 'POST',
      url: '/api/session/ses_1/prompt?x=1',
      body: '{"text":"hi"}',
    })
  })

  it('answers 401 and forwards nothing when the bearer is missing or wrong', async () => {
    // #given
    const {upstream, url} = await setup()

    // #when
    const missing = await request(url, {path: '/api/session/active'})
    const wrong = await request(url, {path: '/api/session/active', headers: {authorization: 'Bearer nope'}})
    const basicScheme = await request(url, {path: '/api/session/active', headers: {authorization: basic('pw-one')}})

    // #then the fixed body, and the server never saw a request
    for (const reply of [missing, wrong, basicScheme]) {
      expect(reply.status).toBe(401)
      expect(reply.body).toBe('Unauthorized\n')
    }
    expect(upstream.seen).toHaveLength(0)
  })

  it('never logs the bearer or the server credential', async () => {
    // #given
    const {url, lines} = await setup()

    // #when a bad request and a good one both pass through
    await request(url, {path: '/api/session/active', headers: {authorization: 'Bearer wrong-token-value'}})
    await request(url, {path: '/api/session/active', headers: BEARER})

    // #then
    const serialized = JSON.stringify(lines)
    expect(serialized).not.toContain(TOKEN)
    expect(serialized).not.toContain('wrong-token-value')
    expect(serialized).not.toContain(Buffer.from('opencode:pw-one').toString('base64'))
    expect(serialized).not.toContain('pw-one')
  })

  it('answers 503 and forwards nothing while the run has no ready server yet', async () => {
    // #given a run whose server is still starting
    const {upstream, url} = await setup({starting: true})

    // #when
    const reply = await request(url, {path: '/api/session/active', headers: BEARER})

    // #then
    expect(reply.status).toBe(503)
    expect(reply.headers['x-fro-bot-proxy-error']).toBe('server-starting')
    expect(upstream.seen).toHaveLength(0)
  })

  it.each([
    ['no run id header', {}, 400, 'run-id-required'],
    ['a run id that is not an identifier', {[RUN_ID_HEADER]: 'run 1;x'}, 400, 'run-id-required'],
    ['a run that was never started, or has ended', {[RUN_ID_HEADER]: 'run-earlier'}, 410, 'run-not-found'],
    ['a run whose server died', {[RUN_ID_HEADER]: 'run-dead'}, 502, 'server-exited'],
  ] as const)('refuses %s and forwards nothing', async (_label, headers, status, error) => {
    // #given one ready run and one whose server died
    const {upstream, runs, url} = await setup()
    runs.set('run-dead', {kind: 'exited'})

    // #when
    const reply = await request(url, {path: '/api/session/active', headers: {...AUTH, ...headers}})

    // #then the caller can tell each apart, and no server was sent a credential
    expect(reply.status).toBe(status)
    expect(reply.headers['x-fro-bot-proxy-error']).toBe(error)
    expect(upstream.seen).toHaveLength(0)
  })

  it('sends each run to its own server with that server credential', async () => {
    // #given two runs on two servers
    const {upstream, register, url} = await setup({password: 'pw-one'})
    const second = await startUpstream('pw-two')
    cleanups.push(async () => second.close())
    register('run-2', second, OTHER_DIRECTORY)

    // #when
    await request(url, {path: '/api/session/active', headers: BEARER})
    await request(url, {path: '/api/session/active', headers: {...AUTH, [RUN_ID_HEADER]: 'run-2'}})

    // #then
    expect(upstream.seen.map(entry => entry.headers.authorization)).toEqual([basic('pw-one')])
    expect(second.seen.map(entry => entry.headers.authorization)).toEqual([basic('pw-two')])
  })

  it('reads the run credential on every request', async () => {
    // #given a ready run, then a password that changes behind the proxy
    const {upstream, url} = await setup({password: 'pw-one'})
    expect((await request(url, {path: '/api/session/active', headers: BEARER})).status).toBe(200)
    upstream.password = 'pw-two'

    // #when
    const reply = await request(url, {path: '/api/session/active', headers: BEARER})

    // #then
    expect(reply.status).toBe(200)
    expect(upstream.seen.at(-1)?.headers.authorization).toBe(basic('pw-two'))
  })

  it('reports an upstream 401 as an authentication failure, not as a missing server or a bad bearer', async () => {
    // #given a credential the server does not hold
    const {upstream, runs, url, lines} = await setup({password: 'pw-one'})
    runs.set(RUN_ID, {kind: 'ready', url: upstream.url, authorization: basic('pw-one'), directory: DIRECTORY})
    upstream.password = 'pw-rotated'

    // #when
    const reply = await request(url, {path: '/api/session/active', headers: BEARER})

    // #then the caller can tell it from its own 401 (wrong bearer) and from a 502 (nothing listening)
    expect(reply.status).toBe(502)
    expect(reply.body).toBe('Upstream Authentication Failed\n')
    expect(reply.headers['x-fro-bot-proxy-error']).toBe('upstream-auth')
    const failure = lines.find(line => line.message.includes('rejected the credential'))
    expect(failure?.level).toBe('error')
    expect(JSON.stringify(lines)).not.toContain('pw-one')
  })

  describe("the run's repository directory", () => {
    const ENCODED = encodeURIComponent(DIRECTORY)

    it.each([
      ['the header, raw', '/api/shell', {'x-opencode-directory': DIRECTORY}],
      ['the header, percent-encoded', '/api/shell', {'x-opencode-directory': ENCODED}],
      ['the directory query', `/api/session?directory=${ENCODED}`, {}],
      ['the location query', `/api/shell?location[directory]=${ENCODED}`, {}],
    ])('forwards a request that names its own directory in %s', async (_label, path, headers) => {
      // #given
      const {upstream, url} = await setup()

      // #when
      const reply = await request(url, {path, headers: {...BEARER, ...headers}})

      // #then
      expect(reply.status).toBe(200)
      expect(upstream.seen).toHaveLength(1)
    })

    it.each([
      ['the header', '/api/shell', {'x-opencode-directory': OTHER_DIRECTORY}],
      ['the header, percent-encoded', '/api/shell', {'x-opencode-directory': encodeURIComponent(OTHER_DIRECTORY)}],
      ['the header, a path under its own', '/api/shell', {'x-opencode-directory': `${DIRECTORY}/sub`}],
      ['the header, a traversal', '/api/shell', {'x-opencode-directory': `${DIRECTORY}/../gadget`}],
      ['the header, the repos root', '/api/event', {'x-opencode-directory': '/workspace/repos'}],
      ['the directory query', `/api/session?directory=${OTHER_DIRECTORY}`, {}],
      ['the location query', `/api/shell?location[directory]=${OTHER_DIRECTORY}`, {}],
      ['an encoded location query key', `/api/shell?location%5Bdirectory%5D=${OTHER_DIRECTORY}`, {}],
      [
        'a second location query',
        `/api/shell?location[directory]=${ENCODED}&location[directory]=${OTHER_DIRECTORY}`,
        {},
      ],
      ['an empty location query', '/api/shell?location[directory]=', {}],
      [
        'the query, with its own directory in the header',
        `/api/shell?location[directory]=${OTHER_DIRECTORY}`,
        {'x-opencode-directory': ENCODED},
      ],
    ])('refuses another directory in %s and never calls the server', async (_label, path, headers) => {
      // #given
      const {upstream, url} = await setup()

      // #when
      const reply = await request(url, {path, headers: {...BEARER, ...headers}})

      // #then
      expect(reply.status).toBe(400)
      expect(reply.headers['x-fro-bot-proxy-error']).toBe('directory-not-allowed')
      expect(upstream.seen).toHaveLength(0)
    })

    const create = async (url: string, body: string) =>
      request(url, {
        method: 'POST',
        path: '/api/session',
        headers: {...BEARER, 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body))},
        body,
      })

    it.each([
      ['its own directory', JSON.stringify({location: {directory: DIRECTORY}, title: 'x'})],
      ['no location', JSON.stringify({title: 'x'})],
    ])('forwards a session create that names %s', async (_label, body) => {
      // #given
      const {upstream, url} = await setup()

      // #when
      const reply = await create(url, body)

      // #then
      expect(reply.status).toBe(200)
      expect(upstream.seen[0]?.body).toBe(body)
      expect(upstream.seen[0]?.headers['content-type']).toBe('application/json')
    })

    it.each([
      ['another directory', JSON.stringify({location: {directory: OTHER_DIRECTORY}})],
      ['a location with more than a directory', JSON.stringify({location: {directory: DIRECTORY, workspaceID: 'w'}})],
      ['a location that is not an object', JSON.stringify({location: null})],
      ['a body that is not an object', '[]'],
      ['a body that is not JSON', 'location[directory]=/etc'],
      ['a body over the limit', JSON.stringify({title: 'x'.repeat(100_000)})],
    ])('refuses a session create with %s and never calls the server', async (_label, body) => {
      // #given
      const {upstream, url} = await setup()

      // #when
      const reply = await create(url, body)

      // #then
      expect(reply.status).toBe(400)
      expect(reply.headers['x-fro-bot-proxy-error']).toBe('directory-not-allowed')
      expect(upstream.seen).toHaveLength(0)
    })

    it('forwards only what it checked, so a repeated key cannot name a second directory', async () => {
      // #given a body whose first location a different parser might prefer
      const {upstream, url} = await setup()

      // #when
      await create(url, `{"location":{"directory":"${OTHER_DIRECTORY}"},"location":{"directory":"${DIRECTORY}"}}`)

      // #then
      expect(upstream.seen[0]?.body).toBe(JSON.stringify({location: {directory: DIRECTORY}}))
    })
  })

  it('answers 502 when the server is not listening', async () => {
    // #given an upstream that is gone
    const {upstream, url} = await setup()
    await upstream.close()

    // #when
    const reply = await request(url, {path: '/api/session/active', headers: BEARER})

    // #then
    expect(reply.status).toBe(502)
    expect(reply.body).toBe('Bad Gateway\n')
  })

  it('returns a 504 for a stalled non-streaming request, with a 30s default replaced by the option', async () => {
    // #given an upstream that accepts and never answers
    const {url} = await setup({timeoutMs: 80})

    // #when
    const reply = await request(url, {path: '/api/session/slow', headers: BEARER})

    // #then
    expect(reply.status).toBe(504)
  })

  it('streams SSE without compression, delivers the heartbeat comment, and is exempt from the timeout', async () => {
    // #given a short inactivity timeout
    const {upstream, url} = await setup({timeoutMs: 60})
    const received: string[] = []
    let contentType: string | undefined
    let contentEncoding: string | undefined
    const parsed = new URL(url)

    // #when a client holds the event stream open well past the timeout
    const connection = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: '/api/event',
        headers: {...BEARER, accept: 'text/event-stream', 'accept-encoding': 'gzip, deflate, br'},
      },
      res => {
        contentType = res.headers['content-type']
        contentEncoding = res.headers['content-encoding']
        res.on('data', (chunk: Buffer) => received.push(chunk.toString('utf8')))
      },
    )
    connection.end()
    await new Promise<void>(resolve => setTimeout(resolve, 250))

    // #then the stream is intact: first events arrived, the connection is still open, and nothing was compressed
    expect(contentType).toBe('text/event-stream')
    expect(contentEncoding).toBeUndefined()
    expect(received.join('')).toContain(': heartbeat')
    expect(received.join('')).toContain('server.connected')
    expect(upstream.openSse()).toBe(1)

    // #and a departed client releases the upstream stream
    connection.destroy()
    await new Promise<void>(resolve => setTimeout(resolve, 150))
    expect(upstream.openSse()).toBe(0)
  })

  describe('route allowlist (fro-bot/agent#1992)', () => {
    // The supervisor stores provider keys through /api/credential and `credential.list` returns them in the clear, so the
    // gateway bearer may reach only the routes the gateway's clients call (V2_GATEWAY_ROUTES). Requests here are raw
    // sockets, so the request line is exactly what is written: absolute-form, `*` and unescaped bytes included.
    const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']

    const BLOCKED_TARGETS = [
      // the credential group, every spelling the pinned router could match
      '/api/credential',
      '/api/credential/',
      '/api/credential?x=1',
      '/api/credential/cred_1',
      '/api/credential/cred_1/activate',
      '/API/credential',
      '/api/CREDENTIAL',
      '/api/%63redential',
      '/api/%43REDENTIAL/cred_1',
      '/%61pi/credential',
      '/api/credential%2F',
      '/api/credential%2Fcred_1',
      '/api%2Fcredential',
      '/api/credential%252Fcred_1',
      '/api/%2563redential',
      '/api//credential',
      '//api/credential',
      '/api/./credential',
      '/api/x/../credential',
      '/api/x/%2e%2e/credential',
      '/api/credential;x=1',
      String.raw`/api\credential`,
      '/api%5Ccredential/cred_1',
      // the two bypasses of the earlier denylist (review of #1993)
      'http://localhost/api/credential',
      '/api/credential;ignored/../info',
      // absolute-form, authority-form and asterisk-form, whatever the path
      'http://localhost:9200/api/credential',
      'HTTP://LOCALHOST/api/credential',
      'http://localhost/api/session/active',
      'http://user@localhost/api/session/active',
      'https://workspace/api/session',
      'workspace:9200',
      '*',
      // dot, empty and parameter segments around an allowlisted route
      '/api/session/active;x',
      '/api/session;x/active',
      '/api/session/active/',
      '/api/session//active',
      '/api/session/./active',
      '/api/session/..',
      '/api/session/.',
      '/api/shell/..',
      '/api/session/../session/active',
      '/api/session/ses_abc/../../credential',
      '/api/session/ses_abc/%2e%2e/%2e%2e/credential',
      '/api/session/active%2e',
      '/api/session%2Factive',
      '/api/session/active%3B',
      '/api/session/active%3b/../credential',
      '/api/session/active%5C',
      '/api/session/%25',
      '/api/session/ses_abc%2F..%2Fcredential',
      String.raw`/api/session/active\..\credential`,
      '/api/session/ses_abc/prompt/..',
      // a fragment is never part of a request target
      '/api/session/active#/../../credential',
      '/api/session/active?x#y',
      // not routes the gateway calls
      '/api/info',
      '/api/plugin',
      '/api/agent',
      '/api/config',
      '/api/provider',
      '/api/model',
      '/api/integration',
      '/api/integration/anthropic',
      '/api/integration/anthropic/connect/key',
      '/api/debug/location',
      '/api/location/reload',
      '/api/experimental/integration/wellknown',
      '/api/session/ses_abc/shell',
      '/api/session/ses_abc/message',
      '/api',
      '/',
      '/credential',
      '/v1/credential',
    ]

    it.each(BLOCKED_TARGETS)('answers 404 and never calls the server for %s, whatever the method', async target => {
      // #given a ready server
      const {upstream, url} = await setup()

      // #when every method asks for it, raw
      const replies = []
      for (const method of METHODS) {
        replies.push({method, ...(await raw(url, `${method} ${target} HTTP/1.1`))})
      }

      // #then each is a 404 with the fixed body (HEAD has none) and the server saw nothing
      for (const reply of replies) {
        // authority-form is a CONNECT target: for any other method the HTTP parser itself may answer 400 first
        if (target === 'workspace:9200' && reply.status === 400) continue
        expect(reply.status).toBe(404)
        expect(reply.body).toBe(reply.method === 'HEAD' ? '' : 'Not Found\n')
      }
      expect(upstream.seen).toHaveLength(0)
    })

    it('refuses control characters, a space and non-ASCII bytes in the target, and never calls the server', async () => {
      // #given
      const {upstream, url} = await setup()

      // #when
      const replies = [
        await raw(url, 'GET /api/session/active?x=\u0001 HTTP/1.1'),
        await raw(url, 'GET /api/session/active?x=\u007F HTTP/1.1'),
        await raw(url, 'GET /api/session/\u00E9 HTTP/1.1'),
        await raw(url, 'GET /api/session/active\u0000/../credential HTTP/1.1'),
      ]

      // #then the parser or the proxy refuses each (400 or 404), and nothing was forwarded
      for (const reply of replies) expect([400, 404]).toContain(reply.status)
      expect(upstream.seen).toHaveLength(0)
    })

    it('never forwards a bypass attempt that reaches the key, even with the privileged credential held', async () => {
      // #given an upstream that answers the credential group with a key, wherever its router would put the request
      const {upstream, url} = await setup()

      // #when
      const replies = []
      for (const target of BLOCKED_TARGETS) replies.push(await raw(url, `GET ${target} HTTP/1.1`))

      // #then no reply carries a key, and nothing reached the server except the one allowlisted route in the list
      for (const reply of replies) expect(reply.body).not.toContain('sk-LEAKED-PROVIDER-KEY')
      expect(upstream.seen).toHaveLength(0)
    })

    it.each(
      V2_GATEWAY_ROUTES.filter(route => route.path !== '/api/event').map(
        route => [route.method, route.path.replaceAll(/:\w+/g, 'abc_123')] as const,
      ),
    )('forwards the allowlisted route %s %s unchanged', async (method, path) => {
      // #given
      const {upstream, url} = await setup()

      // #when
      const reply = await request(url, {method, path: `${path}?x=1&y=%2Fapi%2Fcredential`, headers: BEARER})

      // #then
      expect(reply.status).toBe(200)
      expect(upstream.seen).toHaveLength(1)
      expect(upstream.seen[0]).toMatchObject({method, url: `${path}?x=1&y=%2Fapi%2Fcredential`})
    })

    it('lets a query say anything without changing the route: it is not inspected for routing', async () => {
      // #given
      const {upstream, url} = await setup()

      // #when a query names credential routes, dot segments and parameters
      await request(url, {path: '/api/session/active?next=/api/credential;x=1/../..', headers: BEARER})

      // #then the allowlisted route was forwarded with its query intact
      expect(upstream.seen[0]?.url).toBe('/api/session/active?next=/api/credential;x=1/../..')
    })

    it('answers 404 for a route outside the allowlist while no server is ready, and still asks for the bearer first', async () => {
      // #given
      const {upstream, url} = await setup({starting: true})

      // #when
      const noBearer = await request(url, {path: '/api/credential'})
      const withBearer = await request(url, {path: '/api/credential', headers: BEARER})
      const allowlisted = await request(url, {path: '/api/session/active', headers: BEARER})

      // #then
      expect(noBearer.status).toBe(401)
      expect(withBearer.status).toBe(404)
      expect(allowlisted.status).toBe(503)
      expect(upstream.seen).toHaveLength(0)
    })

    it('logs a refusal with the method only: no path, query or header', async () => {
      // #given
      const {url, lines} = await setup()

      // #when
      await request(url, {path: '/api/credential/cred_secret_id?label=x', headers: BEARER})

      // #then
      const blocked = lines.find(line => line.message === 'opencode-proxy-v2: route not allowed')
      expect(blocked?.meta).toEqual({method: 'GET'})
      expect(JSON.stringify(lines)).not.toContain('cred_secret_id')
    })
  })

  describe('isForwardableTarget', () => {
    it.each([
      ['GET', '/api/session/active'],
      ['GET', '/api/session?parentID=ses_1&limit=5'],
      ['POST', '/api/session/ses_1/prompt'],
      ['GET', '/api/event'],
      ['DELETE', '/api/shell/shl_1?x=%2F'],
    ])('accepts %s %s', (method, target) => {
      expect(isForwardableTarget(method, target)).toBe(true)
    })

    it.each([
      ['GET', undefined],
      [undefined, '/api/session/active'],
      ['GET', ''],
      ['GET', 'api/session/active'],
      ['GET', 'http://localhost/api/session/active'],
      ['GET', '//localhost/api/session/active'],
      ['CONNECT', 'localhost:9200'],
      ['OPTIONS', '*'],
      ['GET', '/api/session/active\t'],
      ['GET', '/api/session/active\n'],
      ['GET', '/api/session/active\u0000'],
      ['GET', '/api/session/active?x=\u001F'],
      ['GET', '/api/session/active?x=\u007F'],
      ['GET', '/api/session/active x'],
      ['GET', '/api/session/\u00E9'],
      ['GET', '/api/session/active#x'],
      ['GET', '/api/session/active;x'],
      ['GET', String.raw`/api/session\active`],
      ['GET', '/api/session/%2fx'],
      ['GET', '/api/session/%2Fx'],
      ['GET', '/api/session/%5cx'],
      ['GET', '/api/session/%5Cx'],
      ['GET', '/api/session/%2ex'],
      ['GET', '/api/session/%2Ex'],
      ['GET', '/api/session/%3bx'],
      ['GET', '/api/session/%3Bx'],
      ['GET', '/api/session/%25x'],
      ['GET', '/api/session/%41'],
      ['GET', '/api/session//x'],
      ['GET', '/api/session/'],
      ['GET', '/api/session/./x'],
      ['GET', '/api/session/../x'],
      ['GET', '/api/session/.'],
      ['GET', '/api/session/..'],
      ['GET', '/api/shell/..'],
      ['DELETE', '/api/shell/.'],
      ['GET', '/api/session/ses_1/inbox/..'],
      ['GET', '/'],
      ['GET', '/api/credential'],
      ['get', '/api/session/active'],
    ])('refuses %j %j', (method, target) => {
      expect(isForwardableTarget(method, target)).toBe(false)
    })
  })

  describe('teardown logging', () => {
    it('logs an interrupt with the session id, the status the caller saw, and no directory', async () => {
      // #given
      const {register, url, lines} = await setup()

      register(RUN_ID, undefined, '/workspace/repos/secret-org/secret-repo')

      // #when
      await request(url, {
        method: 'POST',
        path: '/api/session/ses_abc123/interrupt',
        headers: {...BEARER, 'x-opencode-directory': '%2Fworkspace%2Frepos%2Fsecret-org%2Fsecret-repo'},
      })
      await new Promise<void>(resolve => setTimeout(resolve, 20))

      // #then
      const line = lines.find(l => l.message === 'opencode-proxy-v2: session interrupt forwarded')
      expect(line?.meta).toMatchObject({sessionId: 'ses_abc123', status: 200})
      expect(JSON.stringify(lines)).not.toContain('secret-repo')
    })

    it('does not forward session delete, location evict or location reload: no gateway client calls them', async () => {
      // #given
      const {upstream, url, lines} = await setup()

      // #when
      await request(url, {method: 'DELETE', path: '/api/session/ses_abc123', headers: BEARER})
      await request(url, {method: 'DELETE', path: '/api/debug/location?location[directory]=%2Fa', headers: BEARER})
      await request(url, {method: 'POST', path: '/api/location/reload', headers: BEARER})

      // #then
      expect(upstream.seen).toHaveLength(0)
      expect(lines.some(line => line.message.includes('forwarded'))).toBe(false)
    })

    it('does not log a forwarded line for an unauthorised caller', async () => {
      // #given
      const {url, lines} = await setup()

      // #when
      await request(url, {method: 'POST', path: '/api/session/ses_abc123/interrupt'})

      // #then
      expect(lines.some(line => line.message.includes('forwarded'))).toBe(false)
    })

    it('ignores ordinary requests and a session id that is not a plain identifier', async () => {
      // #given
      const {url, lines} = await setup()

      // #when
      await request(url, {method: 'POST', path: '/api/session', headers: BEARER})
      await request(url, {method: 'POST', path: '/api/session/..%2Fescape/interrupt', headers: BEARER})
      await new Promise<void>(resolve => setTimeout(resolve, 20))

      // #then
      expect(lines.filter(line => line.message.includes('forwarded'))).toEqual([])
    })
  })
})
