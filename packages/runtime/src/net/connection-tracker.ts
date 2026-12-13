import type {Agent} from 'node:http'
import type {Duplex} from 'node:stream'

/**
 * The sockets an agent has opened, including the ones no request owns yet.
 *
 * Why: an HTTPS agent that goes through a proxy opens its socket to the proxy, sends `CONNECT`, and only hands the socket to
 * the request (and to its own pool) once the tunnel and the TLS handshake are up (`createConnection` in Node's `lib/https.js`
 * marks it `kWaitForProxyTunnel`, and `Agent.prototype.createSocket` in `lib/_http_agent.js` skips `oncreate` for it). Until
 * then `request.destroy()` and `agent.destroy()` cannot reach it: a proxy that accepts the `CONNECT` and never answers keeps the
 * socket open after the caller has given up. This wraps the agent's `createConnection` to see every socket it returns.
 */
export interface ConnectionTracker {
  /** Runs `open` (a request being made) and returns its result with the sockets the agent opened while it ran. */
  readonly capture: <T>(open: () => T) => {readonly result: T; readonly sockets: readonly Duplex[]}
  /** Destroys every socket the agent has opened that is still open, pending tunnels included. */
  readonly destroyAll: () => void
}

/**
 * Closes a tracked socket so the request waiting on it ends, with an error. A silent `destroy()` is not enough: while the proxy has
 * not answered the `CONNECT`, Node completes the pending request only from the socket's `error` (`onProxyError` in
 * `establishTunnel` and `onError` in `createConnection`, both in `lib/https.js`, which call the agent's `oncreate` callback and
 * so `req.onSocket(undefined, err)` in `lib/_http_agent.js`); a plain `close` reaches neither, and the request is never settled.
 * The listener keeps the error from being thrown when nothing else is listening any more.
 */
export function abandonSocket(socket: Duplex): void {
  socket.once('error', () => undefined)
  socket.destroy(new Error('connection abandoned'))
}

export function trackConnections(agent: Agent): ConnectionTracker {
  const open = new Set<Duplex>()
  let capturing: Duplex[] | undefined
  const create = agent.createConnection.bind(agent)
  agent.createConnection = (options, callback) => {
    const socket = create(options, callback)
    if (socket !== null && socket !== undefined) {
      open.add(socket)
      socket.once('close', () => open.delete(socket))
      capturing?.push(socket)
    }
    return socket
  }
  return {
    capture: openRequest => {
      const sockets: Duplex[] = []
      capturing = sockets
      try {
        return {result: openRequest(), sockets}
      } finally {
        capturing = undefined
      }
    },
    destroyAll: () => {
      for (const socket of open) abandonSocket(socket)
    },
  }
}
