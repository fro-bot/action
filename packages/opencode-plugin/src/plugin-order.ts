/**
 * Plugin-order warning. The tracing recorder snapshots a request when its own `context` hook fires, and OpenCode runs hooks in
 * plugin-list order, so a plugin listed after this one can still change the request and the trace then shows content the
 * model never received. `Plugin.Context.plugin.list()` is empty while the first setup runs (the inventory is assigned after
 * every plugin has set up), so the check runs on the first `context` hook of an activation instead, when it is populated.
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
 * The active user plugins (`package` or `local`) listed after this one, by name. Built-ins and SDK plugins are not user
 * choices: the host puts its built-ins after every user plugin, so counting them would warn on every setup. Empty when
 * this plugin is not in the list.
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
        (entry.source?.type === 'package' || entry.source?.type === 'local'),
    )
    .map(displayName)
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
 * A callback for the first `context` hook of one activation: the first call looks at the host's plugin list and warns at most
 * once; later calls do nothing. The lookup is fire-and-forget, so the hook returns at once, and every failure is swallowed.
 */
export function createPluginOrderCheck(options: {
  readonly list: (() => Promise<unknown>) | undefined
  readonly log: (line: string) => void
}): () => void {
  let started = false
  return () => {
    if (started) return
    started = true
    try {
      const {list, log} = options
      if (typeof list !== 'function') return
      Promise.resolve(list())
        .then(reply => {
          const names = laterUserPlugins(reply)
          if (names.length > 0) log(orderWarning(names))
        })
        .catch(() => {})
    } catch {
      // A throwing `list` must not reach the hook.
    }
  }
}
