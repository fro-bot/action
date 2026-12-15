import type {HostSurface} from './setup.js'

import {afterEach, describe, expect, it, vi} from 'vitest'

import {FRO_BOT_PLUGIN_ID} from './plugin-id.js'
import {createPluginOrderCheck, laterUserPlugins} from './plugin-order.js'
import {TRACING_LAUNCHER_ENV} from './tracing/settings.js'

const active = {status: 'active'} as const
const SELF = {id: FRO_BOT_PLUGIN_ID, source: {type: 'package', target: '@fro.bot/opencode-plugin@1.0.0'}, state: active}
const builtin = (id: string) => ({id, source: {type: 'builtin'}, state: active})
const pkg = (id: string) => ({id, source: {type: 'package', target: `${id}@1`}, state: active})
const local = (id: string) => ({id, source: {type: 'local', path: `/work/${id}`}, state: active})

/** Lets a fire-and-forget lookup settle. */
const settle = async () => new Promise<void>(resolve => setTimeout(resolve, 0))

function checked(reply: () => unknown) {
  const lines: string[] = []
  const list = vi.fn(async () => reply())
  const check = createPluginOrderCheck({list, log: line => lines.push(line)})
  return {check, list, lines}
}

describe('laterUserPlugins', () => {
  it('names the active package and local plugins after this one, in the list envelope the host returns', () => {
    // #given the host's reply: this plugin, a package, a local plugin, then built-ins
    const reply = {location: {}, data: [pkg('before'), SELF, pkg('after.pkg'), local('after.local'), builtin('core')]}

    // #when / #then
    expect(laterUserPlugins(reply)).toEqual(['after.pkg', 'after.local'])
  })

  it.each([
    ['this plugin is last', [pkg('before'), SELF]],
    ['only built-ins follow', [SELF, builtin('a'), builtin('b')]],
    ['a failed plugin follows', [SELF, {...pkg('broken'), state: {status: 'failed', error: 'x'}}]],
    ['this plugin is not listed', [pkg('a'), pkg('b')]],
  ])('finds nothing when %s', (_label, entries) => {
    expect(laterUserPlugins(entries)).toEqual([])
  })

  it.each([[undefined], [null], ['x'], [{data: 'x'}], [[null, 1, SELF, null]]])(
    'ignores a malformed reply %j',
    reply => {
      expect(laterUserPlugins(reply)).toEqual([])
    },
  )
})

describe('createPluginOrderCheck', () => {
  it('warns exactly once across repeated calls when a package plugin follows', async () => {
    // #given a list with a user package after this plugin
    const {check, list, lines} = checked(() => ({data: [SELF, pkg('@acme/trim-tools')]}))

    // #when the first and second context hooks run the check
    check()
    check()
    await settle()

    // #then one lookup and one line, naming the plugin and the consequence
    expect(list).toHaveBeenCalledOnce()
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('@acme/trim-tools')
    expect(lines[0]).toContain('differ from what the model receives')
    expect(lines[0]).toContain('last')
  })

  it('stays silent when this plugin is last', async () => {
    const {check, lines} = checked(() => ({data: [pkg('a'), SELF]}))
    check()
    await settle()
    expect(lines).toEqual([])
  })

  it('stays silent when only built-ins follow', async () => {
    const {check, lines} = checked(() => ({data: [SELF, builtin('agent'), builtin('provider')]}))
    check()
    await settle()
    expect(lines).toEqual([])
  })

  it.each([
    ['rejects', () => vi.fn(async () => Promise.reject(new Error('boom')))],
    [
      'throws synchronously',
      () =>
        vi.fn(() => {
          throw new Error('boom')
        }),
    ],
  ])('stays silent and does not throw when list %s', async (_label, make) => {
    const lines: string[] = []
    const check = createPluginOrderCheck({list: make(), log: line => lines.push(line)})

    expect(() => check()).not.toThrow()
    await settle()
    expect(lines).toEqual([])
  })

  it('stays silent when the host has no plugin list', async () => {
    const lines: string[] = []
    const check = createPluginOrderCheck({list: undefined, log: line => lines.push(line)})
    expect(() => check()).not.toThrow()
    await settle()
    expect(lines).toEqual([])
  })

  it('returns before the lookup settles: the hook is not delayed', () => {
    // #given a list that never answers
    const check = createPluginOrderCheck({list: async () => new Promise(() => {}), log: () => {}})

    // #when / #then the callback is synchronous and returns undefined
    expect(check()).toBeUndefined()
  })

  it('caps the names in the line', async () => {
    const many = Array.from({length: 8}, (_, index) => pkg(`p${index}`))
    const {check, lines} = checked(() => ({data: [SELF, ...many]}))
    check()
    await settle()
    expect(lines[0]).toContain('p0, p1, p2, p3, p4 and 3 more')
    expect(lines[0]).not.toContain('p5')
  })
})

const ON = JSON.stringify({
  version: 1,
  host: 'action',
  tracing: 'on',
  relay: 'http://127.0.0.1:43211/v1/traces',
  identity: {repository: 'fro-bot/agent', runId: '1', attempt: '1', job: 'j', trigger: 'push'},
})

async function setupWith(options: {
  readonly env: Record<string, string>
  readonly entries: unknown
  readonly list?: () => Promise<unknown>
}) {
  vi.resetModules()
  vi.doMock('./tracing/index.js', () => ({startTracing: async () => ({stop: async () => {}})}))
  const {setupFroBotPlugin} = await import('./setup.js')
  const contextHooks: ((event: unknown) => void)[] = []
  const lines: string[] = []
  const host = {
    location: {directory: '/work/repo'},
    session: {
      list: async () => ({data: []}),
      get: async () => null,
      context: async () => [],
      hook: async (name: string, callback: (event: unknown) => void) => {
        if (name === 'context') contextHooks.push(callback)
        return {dispose: async () => {}}
      },
    },
    tool: {transform: async () => ({}), hook: async () => ({})},
    event: {subscribe: () => (async function* () {})()},
    plugin: {list: options.list ?? (async () => ({data: options.entries}))},
  } as unknown as HostSurface
  await setupFroBotPlugin(host, {env: options.env, log: line => lines.push(line)})
  return {contextHooks, lines}
}

describe('the order check, wired at setup', () => {
  afterEach(() => {
    vi.doUnmock('./tracing/index.js')
    vi.resetModules()
  })

  it('warns once across two context hooks when a package plugin follows', async () => {
    // #given tracing on and a user package listed after this plugin
    const {contextHooks, lines} = await setupWith({
      env: {[TRACING_LAUNCHER_ENV]: ON},
      entries: [SELF, pkg('@acme/trim-tools'), builtin('core')],
    })

    // #when two context hooks fire
    expect(contextHooks).toHaveLength(1)
    contextHooks[0]?.({})
    contextHooks[0]?.({})
    await settle()

    // #then
    expect(lines.filter(line => line.startsWith('plugin order:'))).toHaveLength(1)
  })

  it.each([
    ['this plugin is last', [pkg('a'), SELF, builtin('core')]],
    ['only built-ins follow', [SELF, builtin('core')]],
  ])('stays silent when %s', async (_label, entries) => {
    const {contextHooks, lines} = await setupWith({env: {[TRACING_LAUNCHER_ENV]: ON}, entries})
    contextHooks[0]?.({})
    await settle()
    expect(lines).toEqual([])
  })

  it('stays silent when list throws', async () => {
    const {contextHooks, lines} = await setupWith({
      env: {[TRACING_LAUNCHER_ENV]: ON},
      entries: [],
      list: async () => Promise.reject(new Error('boom')),
    })
    expect(() => contextHooks[0]?.({})).not.toThrow()
    await settle()
    expect(lines).toEqual([])
  })

  it('registers no context hook with tracing off: nothing is recorded, so there is nothing to warn about', async () => {
    const {contextHooks} = await setupWith({
      env: {HOME: '/nonexistent/fro-bot-home', XDG_CONFIG_HOME: '/nonexistent/fro-bot-xdg'},
      entries: [SELF, pkg('x')],
    })
    expect(contextHooks).toHaveLength(0)
  })
})
