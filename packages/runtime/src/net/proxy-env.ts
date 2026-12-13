import net from 'node:net'

/** The only variables a trace relay child is given: the proxy settings the OpenTelemetry exporter and the relay both honour. */
export const PROXY_ENV_NAMES = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
] as const

/**
 * The operator's extra CA bundle: a file path, not a secret, which `filterAgentEnv` passes to the agent too. A collector behind a
 * TLS-intercepting proxy is only trusted with it, so the relay child needs it beside the proxy settings.
 */
export const CA_ENV_NAME = 'NODE_EXTRA_CA_CERTS'

/** The proxy settings and `NODE_EXTRA_CA_CERTS` in `env` that are set and not empty, and nothing else. `{}` when there are none. */
export function pickProxyEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const picked: Record<string, string> = {}
  for (const name of [...PROXY_ENV_NAMES, CA_ENV_NAME]) {
    const value = env[name]
    if (value !== undefined && value !== '') picked[name] = value
  }
  return picked
}

/**
 * The agent `proxyEnv` option (Node 22.21 and 24.5 on) for `env`, as the OpenTelemetry exporter builds it: the six settings, and
 * only when an HTTP(S) proxy is set. `undefined` otherwise, which leaves the agent without a proxy.
 */
export function proxyEnvFor(env: NodeJS.ProcessEnv): Record<string, string | undefined> | undefined {
  if (!['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy'].some(name => (env[name] ?? '') !== ''))
    return undefined
  return {
    HTTP_PROXY: env.HTTP_PROXY,
    HTTPS_PROXY: env.HTTPS_PROXY,
    NO_PROXY: env.NO_PROXY,
    http_proxy: env.http_proxy,
    https_proxy: env.https_proxy,
    no_proxy: env.no_proxy,
  }
}

/**
 * True when the URL's host is loopback: `localhost` (one trailing root dot allowed), an address in `127.0.0.0/8`, `::1`, or an
 * IPv4-mapped IPv6 address of one in `127.0.0.0/8`. An unparseable URL is not.
 */
export function isLoopbackEndpoint(url: string): boolean {
  let host: string
  try {
    host = new URL(url).hostname.toLowerCase()
  } catch {
    return false
  }
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  if (host.endsWith('.')) host = host.slice(0, -1)
  if (host === 'localhost') return true
  const family = net.isIP(host)
  if (family === 4) return host.startsWith('127.')
  if (family !== 6) return false
  if (host === '::1') return true
  // `new URL` writes `[::ffff:127.0.0.1]` as `[::ffff:7f00:1]`: the mapped address is the last two groups, 32 bits.
  const mapped = /^::ffff:([\da-f]{1,4}):[\da-f]{1,4}$/.exec(host)
  if (mapped?.[1] !== undefined) return Number.parseInt(mapped[1], 16) >> 8 === 127
  const dotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(host)
  return dotted?.[1] !== undefined && dotted[1].startsWith('127.')
}
