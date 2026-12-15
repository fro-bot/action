/** Plugin setup: registers the subagent session-reuse guard (two hooks, Fro Bot launchers only), then the four session tools. */

import type {Plugin} from '@opencode/plugin'
import type {PluginSessionApi} from './session-client.js'
import type {ToolCallBefore} from './task-reuse-guard.js'
import type {ObserverHost} from './tracing/record-observations.js'
import process from 'node:process'
import {logPluginLine} from './log.js'
import {createPluginOrderCheck} from './plugin-order.js'
import {createPluginSessionClient} from './session-client.js'
import {createSessionTools} from './session-tools.js'
import {createSubagentResumeGuard} from './task-reuse-guard.js'
import {readLauncherKind, resolveTracingSettings, type TracingSettings} from './tracing/settings.js'

type ToolEditor = Parameters<Parameters<Plugin.Context['tool']['transform']>[0]>[0]
type ToolInfo = Parameters<ToolEditor['add']>[0]

/**
 * The slice of `Plugin.Context` this plugin uses: the session tools, the reuse guard and, when tracing is on, the
 * observer hooks and the event stream. Structural, so a fake host can stand in and the real context still fits.
 */
export interface HostSurface {
  readonly location: {readonly directory: string; readonly workspaceID?: string | undefined}
  /** The host application (`Plugin.Context.app`). Only its version is read, for the trace resource. */
  readonly app?: {readonly version?: string | undefined} | undefined
  readonly session: PluginSessionApi & ObserverHost['session']
  readonly tool: {
    transform: (callback: (editor: Pick<ToolEditor, 'add'>) => void) => Promise<unknown>
    hook: {
      (name: 'execute.before', callback: (event: ToolCallBefore) => Promise<void> | void): Promise<unknown>
      (name: 'execute.after', callback: (event: unknown) => void): Promise<unknown>
    }
  }
  readonly event: ObserverHost['event']
  /** `Plugin.Context.plugin`: the host's plugin list, read once per activation by the order check. */
  readonly plugin?: {readonly list: () => Promise<unknown>} | undefined
}

/** Cleanup the host runs when the location shuts down. */
export type PluginCleanup = () => Promise<void>

/**
 * The only way into the tracing chunk. Called only when settings resolved to on, so with tracing off the dynamic import never
 * runs and the chunk and the SDK inside it are never evaluated. Every step (the import, SDK construction, hook
 * registration, and later the cleanup) is wrapped: a failure leaves the plugin exactly as it was, and the one log line
 * names the failure class only, since an error message can carry a path or URL.
 */
async function startTracing(
  host: HostSurface,
  settings: Extract<TracingSettings, {mode: 'on'}>,
  env: Readonly<Record<string, string | undefined>>,
  log: (line: string) => void,
): Promise<PluginCleanup | undefined> {
  try {
    const tracing = await import('./tracing/index.js')
    const handle = await tracing.startTracing(
      {
        // Every activation is handed the server-wide event stream; the recorder keeps only this location's sessions.
        location: host.location,
        session: host.session,
        tool: {
          hook: async (name, callback) =>
            name === 'execute.before' ? host.tool.hook(name, callback) : host.tool.hook(name, callback),
        },
        event: host.event,
      },
      settings,
      {
        env,
        log,
        ...(typeof host.app?.version === 'string' ? {opencodeVersion: host.app.version} : {}),
      },
    )
    await registerOrderCheck(host, log)
    return async () => {
      try {
        await handle.stop()
      } catch (error) {
        log(`tracing cleanup failed (${error instanceof Error ? error.name : 'unknown error'})`)
      }
    }
  } catch (error) {
    log(`tracing could not start (${error instanceof Error ? error.name : 'unknown error'})`)
    return undefined
  }
}

/**
 * With tracing on, one more `context` hook that checks once per activation whether a user plugin is listed after this one (the
 * recorder snapshots a request before such a plugin runs). It reads no event and never fails the plugin: a refused
 * registration leaves the plugin as it was.
 */
async function registerOrderCheck(host: HostSurface, log: (line: string) => void): Promise<void> {
  try {
    const api = host.plugin
    const check = createPluginOrderCheck({list: api === undefined ? undefined : async () => api.list(), log})
    await host.session.hook('context', () => {
      check()
    })
  } catch {
    // No warning is lost that the plugin could act on.
  }
}

/** What `setupFroBotPlugin` reads from outside the host: injected so tests need no real environment. */
export interface SetupOptions {
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly log?: (line: string) => void
}

export async function setupFroBotPlugin(
  host: HostSurface,
  options: SetupOptions = {},
): Promise<PluginCleanup | undefined> {
  // The guard goes first: if it cannot be registered the plugin fails before exposing any tool. It exists only for Fro
  // Bot's own launchers (the Action, the workspace), told by the launcher variable: with none, resumes are stock
  // OpenCode and no hook is registered. Its record of dispatched children lives in this closure, so a reload starts empty
  // and refuses every resume until a new dispatch is seen.
  const env = options.env ?? process.env
  const launcher = readLauncherKind(env)
  if (launcher !== 'none') {
    const guard = createSubagentResumeGuard({actionHost: launcher === 'action'})
    await host.tool.hook('execute.before', async event => {
      guard.before(event)
    })
    await host.tool.hook('execute.after', event => {
      guard.after(event)
    })
  }

  const tools = createSessionTools({
    client: createPluginSessionClient(host.session),
    directory: host.location.directory,
  })
  await host.tool.transform(editor => {
    for (const spec of [tools.list, tools.read, tools.search, tools.info]) {
      const tool: ToolInfo = {
        name: spec.name,
        // Direct tools: the prompt names them, so they stay out of the Code Mode catalog.
        options: {codemode: false},
        description: spec.description,
        input: spec.input,
        execute: async (input: Readonly<Record<string, unknown>>) => ({content: await spec.run(input)}),
      }
      editor.add(tool)
    }
  })

  // Last, and never able to fail the registrations above. The settings decision lives outside the lazy chunk.
  const log = options.log ?? logPluginLine
  const settings = resolveTracingSettings({
    env,
    directory: host.location.directory,
    log,
  })
  if (settings.mode !== 'on') return undefined
  return startTracing(host, settings, env, log)
}
