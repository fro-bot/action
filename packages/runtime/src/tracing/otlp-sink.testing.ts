/**
 * Test support for the OTLP exporter and its callers: a loopback OTLP/HTTP collector, and an HTTPS one with a certificate
 * nothing trusts. Shared by the runtime's exporter suite, the plugin's tracing suites and the Action's real-binary tests (the
 * plugin's `integration.fixture.ts` re-exports it).
 */

import type {Duplex} from 'node:stream'
import {Buffer} from 'node:buffer'
import {execFileSync} from 'node:child_process'
import dns from 'node:dns'
import {mkdtempSync, readFileSync, rmSync} from 'node:fs'
import {createServer} from 'node:http'
import {createServer as createHttpsServer} from 'node:https'
import net from 'node:net'
import {tmpdir} from 'node:os'
import path from 'node:path'
import process from 'node:process'
import tls from 'node:tls'

export interface SinkRequest {
  readonly method: string
  readonly path: string
  readonly contentType: string
  readonly headers: Readonly<Record<string, string | string[] | undefined>>
  readonly body: unknown
  /** The raw request body, for walking every string that was sent. */
  readonly text: string
  /** The status this request was answered with. */
  readonly status: number
}

export interface SinkResponse {
  readonly status: number
  readonly headers?: Record<string, string>
  readonly body?: string
  /** Wait this long before answering. */
  readonly delayMs?: number
  /** Never answer: the connection stays open until the sink stops, which destroys it. No timer is left running. */
  readonly hold?: boolean
  /** Start the answer and never end it, a byte every 20 ms: the connection is never idle. `stop` ends it. */
  readonly trickle?: boolean
  /** Read the whole request, then close the connection without an answer. */
  readonly reset?: boolean
}

export interface OtlpSink {
  /** The full traces URL, for example `http://127.0.0.1:4318/v1/traces`. */
  readonly url: string
  /** Every request, in arrival order, whatever it was answered with. */
  readonly requests: SinkRequest[]
  /** Requests answered with a status below 300. */
  readonly accepted: () => SinkRequest[]
  /** Requests received in full, whatever they were or will be answered with (a held one is counted when it arrives). */
  readonly received: () => number
  /** Most requests that were in flight at once. */
  readonly peakConcurrent: () => number
  readonly stop: () => Promise<void>
}

export interface OtlpSinkOptions {
  /** Decides the answer to request number `n` (from 1). Default: 200 with an empty JSON body. */
  readonly respond?: (n: number, request: Omit<SinkRequest, 'status'>) => SinkResponse
  /** Listen on this port, to bring a stopped collector back where its sender still looks for it. Default: any free one. */
  readonly port?: number
}

/** A loopback OTLP/HTTP collector that records every request and answers as scripted. */
export async function startOtlpSink(options: OtlpSinkOptions = {}): Promise<OtlpSink> {
  const requests: SinkRequest[] = []
  let inFlight = 0
  let peak = 0
  let count = 0
  let received = 0
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    inFlight += 1
    peak = Math.max(peak, inFlight)
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      let body: unknown = text
      try {
        body = JSON.parse(text)
      } catch {
        // Keep the text.
      }
      count += 1
      received += 1
      const seen = {
        method: req.method ?? '',
        path: req.url ?? '',
        contentType: req.headers['content-type'] ?? '',
        headers: {...req.headers},
        body,
        text,
      }
      const answer = options.respond?.(count, seen) ?? {status: 200, body: '{}'}
      // Held: no answer and no timer; `stop` destroys the connection.
      if (answer.hold === true) return
      if (answer.reset === true) {
        requests.push({...seen, status: answer.status})
        inFlight -= 1
        res.socket?.destroy()
        return
      }
      if (answer.trickle === true) {
        requests.push({...seen, status: answer.status})
        res.writeHead(answer.status, {'content-type': 'application/json'})
        const tick = setInterval(() => {
          if (!res.destroyed) res.write(' ')
        }, 20)
        res.on('close', () => clearInterval(tick))
        return
      }
      const finish = (): void => {
        requests.push({...seen, status: answer.status})
        res.writeHead(answer.status, {'content-type': 'application/json', ...answer.headers})
        res.end(answer.body ?? '{}')
        inFlight -= 1
      }
      if (answer.delayMs === undefined) finish()
      else setTimeout(finish, answer.delayMs)
    })
  })
  await new Promise<void>(resolve => server.listen(options.port ?? 0, '127.0.0.1', resolve))
  const address = server.address()
  if (address == null || typeof address === 'string') throw new Error('OTLP sink did not bind a TCP port')
  return {
    url: `http://127.0.0.1:${address.port}/v1/traces`,
    requests,
    accepted: () => requests.filter(request => request.status < 300),
    received: () => received,
    peakConcurrent: () => peak,
    stop: async () =>
      new Promise<void>(resolve => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}

export interface TlsSink {
  /** The full traces URL over https, for example `https://127.0.0.1:4318/v1/traces`. */
  readonly url: string
  /**
   * The self-signed certificate file, for a client that is meant to trust it (`NODE_EXTRA_CA_CERTS` of a child process).
   * Removed by `stop`.
   */
  readonly certFile: string
  /** HTTP requests that got through TLS. A client that refuses the certificate never produces one. */
  readonly requests: SinkRequest[]
  /** TCP connections accepted, and TLS handshakes that completed or were refused by the client. */
  readonly connections: () => number
  readonly handshakes: () => number
  readonly tlsErrors: () => number
  readonly stop: () => Promise<void>
}

/** Whether `openssl` can be run: the one thing that makes the TLS tests skip, by name. Anything else going wrong fails them. */
export function opensslAvailable(): boolean {
  try {
    execFileSync('openssl', ['version'], {stdio: 'ignore'})
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

/**
 * A loopback HTTPS collector with a self-signed certificate nothing trusts, made with `openssl` at run time (no key is
 * committed). A client that validates certificates refuses it. Throws when the certificate cannot be made: callers skip
 * only when `opensslAvailable()` is false.
 */
export async function startTlsSink(
  options: OtlpSinkOptions & {readonly dnsNames?: readonly string[]} = {},
): Promise<TlsSink> {
  const dir = mkdtempSync(path.join(tmpdir(), 'tls-sink-'))
  const keyFile = path.join(dir, 'key.pem')
  const certFile = path.join(dir, 'cert.pem')
  try {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        keyFile,
        '-out',
        certFile,
        '-days',
        '2',
        '-subj',
        '/CN=127.0.0.1',
        '-addext',
        `subjectAltName=${['IP:127.0.0.1', ...(options.dnsNames ?? []).map(name => `DNS:${name}`)].join(',')}`,
      ],
      {stdio: 'ignore'},
    )
  } catch (error) {
    rmSync(dir, {recursive: true, force: true})
    throw error
  }
  const requests: SinkRequest[] = []
  let connections = 0
  let handshakes = 0
  let tlsErrors = 0
  let count = 0
  const server = createHttpsServer({key: readFileSync(keyFile), cert: readFileSync(certFile)}, (req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      count += 1
      const seen = {
        method: req.method ?? '',
        path: req.url ?? '',
        contentType: req.headers['content-type'] ?? '',
        headers: {...req.headers},
        body: text,
        text,
      }
      const answer = options.respond?.(count, seen) ?? {status: 200, body: '{}'}
      requests.push({...seen, status: answer.status})
      res.writeHead(answer.status, {'content-type': 'application/json'})
      res.end(answer.body ?? '{}')
    })
  })
  server.on('connection', () => {
    connections += 1
  })
  server.on('secureConnection', () => {
    handshakes += 1
  })
  server.on('tlsClientError', () => {
    tlsErrors += 1
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address == null || typeof address === 'string') throw new Error('TLS sink did not bind a TCP port')
  return {
    url: `https://127.0.0.1:${address.port}/v1/traces`,
    certFile,
    requests,
    connections: () => connections,
    handshakes: () => handshakes,
    tlsErrors: () => tlsErrors,
    stop: async () =>
      new Promise<void>(resolve => {
        server.closeAllConnections()
        server.close(() => {
          rmSync(dir, {recursive: true, force: true})
          resolve()
        })
      }),
  }
}

/**
 * Makes `host` resolve to 127.0.0.1 for this process, so a test can reach a local sink by a name that does not look like
 * loopback (a collector that `NO_PROXY` names). It replaces `dns.lookup`, which `net` calls to connect. Returns the restore.
 */
export function resolveHostToLoopback(host: string): () => void {
  const original = dns.lookup
  const patched = (hostname: string, ...rest: unknown[]): unknown => {
    if (hostname !== host) return (original as (...args: unknown[]) => unknown)(hostname, ...rest)
    const callback = rest.at(-1) as (...args: unknown[]) => void
    const options = rest.length > 1 ? (rest[0] as {all?: boolean} | number | undefined) : undefined
    process.nextTick(() => {
      if (typeof options === 'object' && options.all === true) callback(null, [{address: '127.0.0.1', family: 4}])
      else callback(null, '127.0.0.1', 4)
    })
    return undefined
  }
  dns.lookup = patched as typeof dns.lookup
  return () => {
    dns.lookup = original
  }
}

/** Makes looking `host` up fail as a name that does not exist, for this process. Returns the restore. */
export function failHostLookup(host: string): () => void {
  const original = dns.lookup
  const patched = (hostname: string, ...rest: unknown[]): unknown => {
    if (hostname !== host) return (original as (...args: unknown[]) => unknown)(hostname, ...rest)
    const callback = rest.at(-1) as (...args: unknown[]) => void
    const error = Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), {
      code: 'ENOTFOUND',
      syscall: 'getaddrinfo',
    })
    process.nextTick(() => callback(error))
    return undefined
  }
  dns.lookup = patched as typeof dns.lookup
  return () => {
    dns.lookup = original
  }
}

/**
 * Adds the PEM certificate in `certFile` to this process's default trust, as `NODE_EXTRA_CA_CERTS` does for a child (which
 * cannot be set in a running process). Returns the restore.
 */
export function trustCertificate(certFile: string): () => void {
  const before = tls.getCACertificates('default')
  tls.setDefaultCACertificates([...before, readFileSync(certFile, 'utf8')])
  return () => {
    tls.setDefaultCACertificates(before)
  }
}

export interface FakeProxy {
  /** `http://127.0.0.1:<port>`: the value for `HTTP_PROXY`. */
  readonly url: string
  /** Every request the proxy received: `METHOD target` for a plain one, `CONNECT host:port` for a tunnel, in order. */
  readonly seen: string[]
  /** Tunnel sockets the proxy has accepted that are still open on its side (a `stall` proxy's, which it never answers). */
  readonly openTunnels: () => number
  readonly stop: () => Promise<void>
}

/**
 * A loopback forward proxy that records what it is asked for. A plain request is answered 200 `{}`. A `CONNECT` is refused with
 * 502, or, with `stall`, accepted and never answered (all of them, or the first n when it is a number), or, with `tunnelTo`, really tunnelled to that loopback port whatever the host asked for (the name is only reachable
 * through the proxy), so a TLS collector behind it can be reached end to end.
 */
export async function startFakeProxy(
  options: {readonly tunnelTo?: number; readonly stall?: boolean | number} = {},
): Promise<FakeProxy> {
  const seen: string[] = []
  const sockets = new Set<Duplex>()
  const open = new Set<Duplex>()
  let stalled = 0
  const server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`)
    res.writeHead(200, {'content-type': 'application/json'})
    res.end('{}')
  })
  server.on('connect', (req, client) => {
    seen.push(`CONNECT ${req.url}`)
    stalled += 1
    if (options.stall === true || (typeof options.stall === 'number' && stalled <= options.stall)) {
      // Accepts the CONNECT and never answers: the client's tunnel stays pending until the client closes it.
      open.add(client)
      sockets.add(client)
      client.on('close', () => {
        open.delete(client)
        sockets.delete(client)
      })
      client.on('error', () => client.destroy())
      // Read, and ended when the client ends: a proxy socket is half-open and unread until then, so it never reports a close.
      client.resume()
      client.on('end', () => client.end())
      return
    }
    if (options.tunnelTo === undefined) {
      client.end('HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\n\r\n')
      return
    }
    const upstream = net.connect(options.tunnelTo, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      upstream.pipe(client)
      client.pipe(upstream)
    })
    for (const socket of [client, upstream]) {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
      socket.on('error', () => socket.destroy())
    }
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address == null || typeof address === 'string') throw new Error('fake proxy did not bind a TCP port')
  return {
    url: `http://127.0.0.1:${address.port}`,
    seen,
    openTunnels: () => open.size,
    stop: async () =>
      new Promise<void>(resolve => {
        for (const socket of sockets) socket.destroy()
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}
