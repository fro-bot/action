/**
 * Plugin-order warning. The tracing recorder snapshots a request when its own `context` hook fires, and OpenCode runs hooks in
 * plugin-list order, so a plugin listed after this one can still change the request and the trace then shows content the
 * model never received. `Plugin.Context.plugin.list()` is empty while the first setup runs (the inventory is assigned after
 * every plugin has set up), so the check runs on `context` hooks instead, when it is populated. It runs on every request, not
 * once: OpenCode keeps unchanged plugins active across a reload, so a plugin appended after this one never re-runs setup.
 *
 * The host is the only source: no config file is read. Anything that goes wrong is silent, and the check never touches the
 * hook's event.
 */

import {FRO_BOT_PLUGIN_ID} from './plugin-id.js'

const MAX_NAMED = 5
const MAX_NAME_LENGTH = 80
const UNNAMED = 'an unnamed plugin'

interface PluginEntry {
  readonly id?: unknown
  readonly features?: {readonly server?: unknown}
  readonly source?: {readonly type?: unknown}
  readonly state?: {readonly status?: unknown}
}

/** The plugin entries of a `plugin.list()` reply: the bare array or the `{data}` envelope the host wraps it in. */
function entriesOf(reply: unknown): readonly PluginEntry[] | undefined {
  if (Array.isArray(reply)) return reply as PluginEntry[]
  if (typeof reply === 'object' && reply !== null) {
    const data = Reflect.get(reply, 'data') as unknown
    if (Array.isArray(data)) return data as PluginEntry[]
  }
  return undefined
}

/** A plugin id is its own text, so it is bounded and stripped of control characters before it reaches a log line. */
function displayName(entry: PluginEntry): string {
  if (typeof entry.id !== 'string') return UNNAMED
  // eslint-disable-next-line no-control-regex
  const clean = entry.id.replaceAll(/[\u0000-\u001F\u007F]/g, '')
  if (clean === '') return UNNAMED
  return clean.length > MAX_NAME_LENGTH ? `${clean.slice(0, MAX_NAME_LENGTH)}…` : clean
}

/**
 * The active user plugins (`package` or `local`) with a server part listed after this one, by name, sorted. Built-ins and SDK
 * plugins are not user choices: the host puts its built-ins after every user plugin, so counting them would warn on every
 * setup. A GUI- or TUI-only package has no `features.server` and gets a no-op server setup (`PluginModule.load`, 2.5.1), so it
 * cannot change a request. Empty when this plugin is not in the list.
 */
export function laterUserPlugins(reply: unknown): readonly string[] {
  const entries = entriesOf(reply)
  if (entries === undefined) return []
  const self = entries.findIndex(entry => typeof entry === 'object' && entry !== null && entry.id === FRO_BOT_PLUGIN_ID)
  if (self === -1) return []
  return entries
    .slice(self + 1)
    .filter(
      entry =>
        typeof entry === 'object' &&
        entry !== null &&
        entry.state?.status === 'active' &&
        entry.features?.server === true &&
        (entry.source?.type === 'package' || entry.source?.type === 'local'),
    )
    .map(displayName)
    .sort()
}

/** The one warning line, fixed text around the later plugins' ids. */
export function orderWarning(names: readonly string[]): string {
  const shown = names.slice(0, MAX_NAMED).join(', ')
  const more = names.length > MAX_NAMED ? ` and ${names.length - MAX_NAMED} more` : ''
  return (
    `plugin order: ${shown}${more} ${names.length === 1 ? 'is' : 'are'} listed after this plugin and can change a request ` +
    'after it is recorded, so recorded content may differ from what the model receives; list @fro.bot/opencode-plugin last in "plugins"'
  )
}

/**
 * A callback for every `context` hook of one activation. Each call looks at the host's plugin list, fire-and-forget, so the
 * hook returns at once and every failure is swallowed. It warns when the set of trailing plugins is not the one it last warned
 * about; a clean result forgets that set, so a later unsafe order warns again. One lookup is in flight at a time.
 */
export function createPluginOrderCheck(options: {
  readonly list: (() => Promise<unknown>) | undefined
  readonly log: (line: string) => void
}): () => void {
  let pending = false
  let warnedAbout = ''
  return () => {
    if (pending) return
    try {
      const {list, log} = options
      if (typeof list !== 'function') return
      pending = true
      Promise.resolve(list())
        .then(reply => {
          const names = laterUserPlugins(reply)
          const key = names.join('\0')
          if (key !== warnedAbout && names.length > 0) log(orderWarning(names))
          warnedAbout = key
        })
        .catch(() => {})
        .finally(() => {
          pending = false
        })
    } catch {
      pending = false
      // A throwing `list` must not reach the hook.
    }
  }
}
