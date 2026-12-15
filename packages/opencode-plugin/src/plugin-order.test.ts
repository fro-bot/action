import type {HostSurface} from './setup.js'

import {afterEach, describe, expect, it, vi} from 'vitest'

import {FRO_BOT_PLUGIN_ID} from './plugin-id.js'
import {createPluginOrderCheck, laterUserPlugins} from './plugin-order.js'
import {TRACING_LAUNCHER_ENV} from './tracing/settings.js'

const active = {status: 'active'} as const
const server = {server: true}
const SELF = {
  id: FRO_BOT_PLUGIN_ID,
  source: {type: 'package', target: '@fro.bot/opencode-plugin@1.0.0'},
  features: server,
  state: active,
}
const builtin = (id: string) => ({id, source: {type: 'builtin'}, features: server, state: active})
const pkg = (id: string) => ({id, source: {type: 'package', target: `${id}@1`}, features: server, state: active})
const local = (id: string) => ({id, source: {type: 'local', path: `/work/${id}`}, features: server, state: active})
/** A package with only a GUI or TUI part: the host gives it a no-op server setup and no `features.server`. */
const guiOnly = (id: string) => ({...pkg(id), features: {gui: true}})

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
    expect(laterUserPlugins(reply)).toEqual(['after.local', 'after.pkg'])
  })

  it.each([
    ['this plugin is last', [pkg('before'), SELF]],
    ['only built-ins follow', [SELF, builtin('a'), builtin('b')]],
    ['a failed plugin follows', [SELF, {...pkg('broken'), state: {status: 'failed', error: 'x'}}]],
    ['this plugin is not listed', [pkg('a'), pkg('b')]],
    ['a GUI-only package follows', [SELF, guiOnly('@acme/panel')]],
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
  it('warns once for an unchanged trailing set across repeated requests', async () => {
    // #given a list with a user package after this plugin
    const {check, list, lines} = checked(() => ({data: [SELF, pkg('@acme/trim-tools')]}))

    // #when two requests run the check, each settling before the next
    check()
    await settle()
    check()
    await settle()

    // #then every request looked, but the same set warned once, naming the plugin and the consequence
    expect(list).toHaveBeenCalledTimes(2)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('@acme/trim-tools')
    expect(lines[0]).toContain('differ from what the model receives')
    expect(lines[0]).toContain('last')
  })

  it('warns when a trailing server plugin appears on a later request, with no setup in between', async () => {
    // #given a safe order on the first request
    let entries: unknown[] = [pkg('a'), SELF, builtin('core')]
    const {check, lines} = checked(() => ({data: entries}))
    check()
    await settle()
    expect(lines).toEqual([])

    // #when a server plugin is appended after this one (a reload keeps this plugin active, so setup does not run again)
    entries = [pkg('a'), SELF, pkg('@acme/late'), builtin('core')]
    check()
    await settle()
    check()
    await settle()

    // #then it warns once, and the repeated request with the same set stays quiet
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('@acme/late')
  })

  it('warns again when the trailing set changes, and again after a clean order is followed by an unsafe one', async () => {
    // #given a warned set
    let entries: unknown[] = [SELF, pkg('b')]
    const {check, lines} = checked(() => ({data: entries}))
    check()
    await settle()

    // #when the set grows, then the order is fixed, then the same plugin trails again
    entries = [SELF, pkg('b'), pkg('a')]
    check()
    await settle()
    entries = [pkg('b'), pkg('a'), SELF]
    check()
    await settle()
    entries = [SELF, pkg('a'), pkg('b')]
    check()
    await settle()

    // #then three warnings; the third is the same set (sorted) as the second, warned about again after the clean result
    expect(lines).toHaveLength(3)
  })

  it('stays silent for a trailing GUI-only package', async () => {
    const {check, lines} = checked(() => ({data: [SELF, guiOnly('@acme/panel'), builtin('core')]}))
    check()
    await settle()
    expect(lines).toEqual([])
  })

  it('starts no second lookup while one is in flight', async () => {
    // #given a list that has not answered
    const list = vi.fn(async () => new Promise(() => {}))
    const check = createPluginOrderCheck({list, log: () => {}})

    // #when three requests arrive
    check()
    check()
    check()

    // #then only one lookup is pending
    expect(list).toHaveBeenCalledOnce()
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
  readonly entries: unknown[]
  readonly list?: () => Promise<unknown>
}) {
  /** The host's list, replaceable between requests: a reload that keeps this plugin active runs no setup. */
  const hostList = {entries: options.entries}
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
    plugin: {list: options.list ?? (async () => ({data: hostList.entries}))},
  } as unknown as HostSurface
  await setupFroBotPlugin(host, {env: options.env, log: line => lines.push(line)})
  return {contextHooks, lines, replaceList: (entries: unknown[]) => (hostList.entries = entries)}
}

describe('the order check, wired at setup', () => {
  afterEach(() => {
    vi.doUnmock('./tracing/index.js')
    vi.resetModules()
  })

  it('warns once when a server plugin is appended after setup, and not again for the same set', async () => {
    // #given tracing on and a safe order at setup
    const {contextHooks, lines, replaceList} = await setupWith({
      env: {[TRACING_LAUNCHER_ENV]: ON},
      entries: [SELF, builtin('core')],
    })
    expect(contextHooks).toHaveLength(1)
    contextHooks[0]?.({})
    await settle()
    expect(lines).toEqual([])

    // #when a plugin is appended after this one without setup running again, and three more requests follow
    replaceList([SELF, pkg('@acme/trim-tools'), builtin('core')])
    for (let request = 0; request < 3; request++) {
      contextHooks[0]?.({})
      await settle()
    }

    // #then one warning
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
