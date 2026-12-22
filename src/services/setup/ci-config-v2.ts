import type {Result} from '@bfra.me/es/result'
import type {BuiltConfigV2, CredentialDisposition} from '@fro-bot/runtime'
import type {BrokeredMcpV2} from './mcp-servers-v2.js'
import type {Logger} from './types.js'

import * as path from 'node:path'
import {err, ok} from '@bfra.me/es/result'
import {
  buildAttachmentDir,
  buildConfigContentV2,
  buildPermissionRulesV2,
  buildResponseFileDir,
  buildResponseFileFallbackRoots,
  FORBIDDEN_TOOL_ACTIONS_V2,
  FRO_BOT_PLUGIN_PACKAGE,
  RESPONSE_FILE_DIR_SEGMENT,
  WEBSEARCH_ACTION_V2,
} from '@fro-bot/runtime'
import {applyBrokeredMcpV2, applyOperatorMcpV2} from './mcp-servers-v2.js'

export interface CIConfigV2Inputs {
  /** The `opencode-config` action input, or null. */
  readonly opencodeConfig: string | null
  /** Plugin specs from the surface installers. */
  readonly plugins: readonly string[]
  /** `RUNNER_TEMP`. Without it only the flat outside deny is emitted. */
  readonly runnerTemp: string | undefined
  readonly runId: string | number
  readonly runAttempt: string | number
  readonly integrationWorkDir?: string
  /**
   * `isolate-agent` runs: the agent's private `TMPDIR` (`SANDBOX_TMP_DIRECTORY`), a run-scoped directory under the sandbox
   * account's home, outside the checkout. Becomes an authorized exception of the permission gate, so the agent's own
   * scratch files are reachable (fro-bot/agent#2404). Exactly this directory: `/tmp`, the account's home and the runner's
   * `RUNNER_TEMP` stay denied. Absent on a run that is not isolated, where no `TMPDIR` is set for the agent.
   */
  readonly agentTmpDirectory?: string
  /**
   * The subdirectories of OpenCode's data directory where it spills the agent's own long shell output and truncated tool
   * output, so the agent can read them back (fro-bot/agent#2440): `SANDBOX_SHELL_OUTPUT_DIRECTORY` and
   * `SANDBOX_TOOL_OUTPUT_DIRECTORY` on an `isolate-agent` run, the server's own `<data>/opencode/{shell,tool-output}` otherwise. Each becomes one allow, covering the project-id subdirectory below it. Never the data
   * directory itself: the session database and `auth.json` are there.
   */
  readonly agentOutputDirectories?: readonly string[]
  /**
   * The installed Systematic `skills/` directory (`resolveSystematicSkillsDirsV2`), so a skill can read its own
   * references and run its own scripts under the outside-checkout deny (fro-bot/agent#2009). Becomes an authorized
   * exception of the permission gate. Empty or absent when unresolved: nothing is added.
   *
   * SECURITY: `external_directory` is not read-only, so this also lets a shell command write there during the run. The
   * `edit`, `write` and `patch` tools are denied for the directory (V2 asks `edit` about the absolute path outside the
   * checkout, so the absolute resource matches). On a hosted runner the tools cache is saved during setup, before the
   * agent runs, so a write does not persist; a persistent or self-hosted runner keeps it, as it is the plugin's real
   * install location.
   */
  readonly bundledSkillsDirectories?: readonly string[]
  /**
   * The run-scoped copy of the repository's admitted skills (`admitRepoSkills`, fro-bot/agent#2129), under
   * `RUNNER_TEMP`, outside the checkout. Named in the config's `skills.paths` so the server lists them while project
   * discovery stays off. It gets the same treatment as the bundled directories (an `external_directory` allow so a skill
   * reads its references and runs its scripts, an `edit` deny, an authorized exception of the permission gate) and is
   * subject to the same SECURITY note. Absent when the run is not trusted, the input is off, or nothing was admitted.
   */
  readonly repoSkillsDirectory?: string
  /**
   * Provider id to the absolute path of the file holding that provider's API key (`credential-files-v2.ts`). Each is
   * referenced as `provider.<id>.options.apiKey: "{file:/path}"`. The V1-shaped `options` is what the server migrates
   * into V2 `settings`, including the V1-to-V2 provider id mapping, so a provider id from `auth-json` and one from
   * `model` mean the same thing as they do in V1. The path is never logged.
   */
  readonly providerKeyFiles?: Readonly<Record<string, string>>
  /**
   * `isolate-agent` runs: provider id to the key proxy's loopback base URL (`http://127.0.0.1:<port>/<id>`) and the
   * run's placeholder key. Replaces the key file reference: the config holds no real key and no path to one. The
   * operator's own base URL for the provider, in either spelling, is replaced. Exclusive with `providerKeyFiles`.
   */
  readonly proxiedProviders?: Readonly<Record<string, {readonly baseURL: string; readonly apiKey: string}>>
  /**
   * The run's credential disposition (`resolveResponseDelivery`). Required, so a caller cannot omit it into the
   * permissive reading. On `withhold` (every trigger except `schedule`, `workflow_dispatch` and the events the operator listed in
   * `credential-events`) untrusted text drives
   * the model, so the operator's `mcp` is cut to its static local servers (`applyOperatorMcpV2`).
   */
  readonly credential: CredentialDisposition
  /**
   * `isolate-agent` runs: how to rewrite each remote MCP server that has `headers` (`planMcpBrokerV2`). Each routed entry
   * points at the key proxy's loopback route with no headers and `oauth: false`; each stripped one only loses its headers.
   * Present (even with no servers) means the run is brokered: the build then fails if any entry keeps a `headers` it did
   * not account for. Absent leaves the operator's `mcp` as the credential disposition left it.
   */
  readonly brokeredMcp?: BrokeredMcpV2
  /**
   * True when this run traces (the relay is up and the plugin was told so). Only then is the Fro Bot plugin listed after the
   * operator's plugins, because a plugin sees only the edits of plugins listed before it and the tracing plugin must see the
   * request as the others left it. Absent or false leaves the list as it always was.
   */
  readonly tracing?: boolean
}

/** The Fro Bot plugin's entry as the Action writes it (`<package>@<version>`) or as an operator may (`<package>`, any version). */
function isFroBotPluginSpec(spec: string): boolean {
  return spec === FRO_BOT_PLUGIN_PACKAGE || spec.startsWith(`${FRO_BOT_PLUGIN_PACKAGE}@`)
}

/**
 * The plugin list. Without tracing: the Action's specs, then the operator's, with exact repeats dropped. With tracing: the
 * Action's other specs, the operator's, then the Fro Bot plugin last; an operator entry that names the Fro Bot plugin (any
 * version) is dropped so it is listed once, at the end, at the version the Action installed.
 */
function orderPlugins(
  actionSpecs: readonly string[],
  operatorPlugins: readonly string[],
  tracing: boolean,
  logger: Logger,
): string[] {
  if (!tracing) return [...new Set([...actionSpecs, ...operatorPlugins])]
  const froBot = actionSpecs.filter(isFroBotPluginSpec)
  const operatorOwn = operatorPlugins.filter(isFroBotPluginSpec)
  if (operatorOwn.length > 0) {
    logger.debug('Dropped an operator entry for the Fro Bot plugin: it is listed once, last, while tracing is on')
  }
  return [
    ...new Set([
      ...actionSpecs.filter(spec => !isFroBotPluginSpec(spec)),
      ...operatorPlugins.filter(spec => !isFroBotPluginSpec(spec)),
      ...froBot,
    ]),
  ]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value)
}

function isPathInsideDirectory(filePath: string, directoryPath: string): boolean {
  return path.resolve(filePath).startsWith(`${path.resolve(directoryPath)}${path.sep}`)
}

/** Upstream's `/\{env:([^}]+)\}/` (`core/src/config/variable.ts`), as the opening it needs: case-sensitive. */
const ENV_REFERENCE_OPENING = '{env:'

/**
 * Whether the operator's config holds a `{env:...}` reference anywhere: a key, a value or a nested string.
 *
 * Checked on the serialized object, which is the text the server substitutes into: a brace written as `\u007b` in the
 * input is `{` here, and a quote between `{` and `env:` (a key named `env:`) does not match, as upstream.
 */
function containsEnvReference(operator: Record<string, unknown>): boolean {
  return JSON.stringify(operator).includes(ENV_REFERENCE_OPENING)
}

/** Keys that carry permission rules in either spelling. Any of them in operator config could undo the deny. */
const PERMISSION_KEYS = ['permission', 'permissions', 'tools'] as const
const AGENT_MAP_KEYS = ['agent', 'agents', 'mode'] as const

/**
 * Remove the operator-supplied keys that carry permission rules, and the V1 keys V2 rejects or double-reads.
 * A V1-spelled `agent.build.permission` allow in the same content overrides the top-level deny for that agent (P4).
 */
function stripOperatorPermissions(operator: Record<string, unknown>, logger: Logger): Record<string, unknown> {
  const result: Record<string, unknown> = {...operator}
  const removed: string[] = []

  for (const key of [...PERMISSION_KEYS, 'autoupdate', 'subagent_depth']) {
    if (key in result) {
      delete result[key]
      removed.push(key)
    }
  }

  for (const mapKey of AGENT_MAP_KEYS) {
    const entries = result[mapKey]
    if (!isRecord(entries)) continue
    const cleaned: Record<string, unknown> = {}
    for (const [name, definition] of Object.entries(entries)) {
      if (!isRecord(definition)) {
        cleaned[name] = definition
        continue
      }
      const copy = {...definition}
      for (const key of PERMISSION_KEYS) {
        if (key in copy) {
          delete copy[key]
          removed.push(`${mapKey}.${name}.${key}`)
        }
      }
      cleaned[name] = copy
    }
    result[mapKey] = cleaned
  }

  if (removed.length > 0) {
    logger.warning(
      `OpenCode config rewritten: removed ${removed.join(', ')}. Permission rules and the update and subagent depth settings are set by the harness.`,
    )
  }
  return result
}

/**
 * The operator's `skills` config with `directory` added to its paths. The server reads three spellings (a list, or a
 * record with `paths` and `urls`); each keeps its own shape and everything the operator set.
 */
function withRepoSkillsPath(operatorSkills: unknown, directory: string): unknown {
  if (Array.isArray(operatorSkills)) return [...(operatorSkills as unknown[]), directory]
  if (isRecord(operatorSkills)) {
    const paths = Array.isArray(operatorSkills.paths) ? (operatorSkills.paths as unknown[]) : []
    return {...operatorSkills, paths: [...paths, directory]}
  }
  return {paths: [directory]}
}

/** The key proxy's base URL for a provider: loopback, a port, and the provider id as the only path segment. */
const PROXY_BASE_URL_PATTERN = /^http:\/\/127\.0\.0\.1:\d{1,5}\/([\w.-]+)$/

/** The server's `{file:...}` substitution ends a reference at the first `}`. */
const KEY_FILE_PATH_PATTERN = /^\/[^}\n\r"\\]+$/

/**
 * `provider.<id>.options.apiKey` references for each key file, merged into the operator's `provider` block. The key
 * file wins over an inline operator key for the same provider; every other operator setting for it is kept.
 */
function withProviderKeyFiles(
  operatorProvider: unknown,
  keyFiles: Readonly<Record<string, string>>,
): Result<Record<string, unknown>, string> {
  const provider: Record<string, unknown> = isRecord(operatorProvider) ? {...operatorProvider} : {}
  for (const [providerId, keyFile] of Object.entries(keyFiles)) {
    if (!KEY_FILE_PATH_PATTERN.test(keyFile)) {
      return err(`The key file for provider "${providerId}" is not an absolute path that a {file:} reference can hold`)
    }
    const existing = isRecord(provider[providerId]) ? provider[providerId] : {}
    const existingOptions = isRecord(existing.options) ? existing.options : {}
    provider[providerId] = {...existing, options: {...existingOptions, apiKey: `{file:${keyFile}}`}}
  }
  return ok(provider)
}

/** A provider block without its provider-level `api` URL, which would otherwise name the real upstream. */
function withoutApi(block: Record<string, unknown>): Record<string, unknown> {
  const copy = {...block}
  delete copy.api
  return copy
}

/**
 * `provider.<id>.options` (the V1 spelling the server migrates) and, when the operator wrote one, `providers.<id>.settings`
 * (the V2 spelling) both point at the proxy with the placeholder, so no spelling keeps the real upstream. A provider-level
 * `api` URL is dropped. Every other operator setting for the provider is kept.
 */
function withProxiedProviders(
  operatorProvider: unknown,
  operatorProviders: unknown,
  proxied: Readonly<Record<string, {readonly baseURL: string; readonly apiKey: string}>>,
): Result<
  {readonly provider: Record<string, unknown>; readonly providers: Record<string, unknown> | undefined},
  string
> {
  const provider: Record<string, unknown> = isRecord(operatorProvider) ? {...operatorProvider} : {}
  const providers: Record<string, unknown> | undefined = isRecord(operatorProviders)
    ? {...operatorProviders}
    : undefined
  for (const [providerId, {baseURL, apiKey}] of Object.entries(proxied)) {
    if (PROXY_BASE_URL_PATTERN.exec(baseURL)?.[1] !== providerId) {
      return err(`Provider "${providerId}": the proxied base URL must be http://127.0.0.1:<port>/${providerId}`)
    }
    const existing = isRecord(provider[providerId]) ? provider[providerId] : {}
    const existingRest = withoutApi(existing)
    const existingOptions = isRecord(existingRest.options) ? existingRest.options : {}
    provider[providerId] = {...existingRest, options: {...existingOptions, apiKey, baseURL}}

    if (providers !== undefined && isRecord(providers[providerId])) {
      const v2Rest = withoutApi(providers[providerId])
      const settings = isRecord(v2Rest.settings) ? v2Rest.settings : {}
      providers[providerId] = {...v2Rest, settings: {...settings, apiKey, baseURL}}
    }
  }
  return ok({provider, providers})
}

/**
 * The operator's `opencode-config` as the build starts from it: parsed, with the `{env:}` refusal of a withheld run, the
 * permission keys stripped, and `mcp` filtered or validated for the run's credential disposition. Pure but for the
 * logger. The one place this happens: the build starts from it, and so does the broker's plan, which classifies the
 * servers that survive the filter and no others.
 */
export function prepareOperatorConfigV2(
  inputs: Pick<CIConfigV2Inputs, 'credential' | 'opencodeConfig'>,
  logger: Logger,
): Result<Record<string, unknown>, string> {
  let operator: Record<string, unknown> = {}
  if (inputs.opencodeConfig != null) {
    let parsed: unknown
    try {
      parsed = JSON.parse(inputs.opencodeConfig)
    } catch {
      return err('opencode-config must be valid JSON')
    }
    if (!isRecord(parsed)) {
      return err('opencode-config must be a JSON object')
    }
    // Withheld runs: the server splices a `{env:}` value into the config text raw and escapes it only when the result
    // does not parse (`core/src/config/variable.ts:27-37`), so an attacker-influenced allowlisted value (a branch name in
    // `GITHUB_HEAD_REF`) could add JSON structure after the strips below. Our own generated config has no `{env:}`: this
    // inspects the operator's input alone. The message names the rule, never a value.
    if (inputs.credential === 'withhold' && containsEnvReference(parsed)) {
      return err(
        'opencode-config must not contain {env:} references on credential-withheld runs (every trigger except schedule, workflow_dispatch and the events listed in credential-events): the server splices an environment value into the config text before it parses it',
      )
    }
    operator = stripOperatorPermissions(parsed, logger)
  }

  // Caller MCP servers (fro-bot/agent#1931): filtered to static local servers on a credential-withheld run, validated
  // otherwise. No permission
  // rule is added: the default agents already allow `*`, and the read-only subagents deny it.
  const withMcpApplied = applyOperatorMcpV2(operator, inputs.credential, logger)
  if (!withMcpApplied.success) return err(withMcpApplied.error.message)
  return ok(withMcpApplied.data)
}

/**
 * Build the V2 `OPENCODE_CONFIG_CONTENT` for an Action run, plus what the permission gate must find after spawn.
 *
 * Pure: the run identity and `RUNNER_TEMP` come in as inputs. The spawn sets `OPENCODE_DISABLE_PROJECT_CONFIG=1`.
 * The response-file and attachment directories (and, when isolated, the agent's private temp directory) are run-scoped and
 * live outside the checkout, so a hostile checkout cannot plant or read them; every other external directory stays denied. Fails when `RUNNER_TEMP`, the run identity or
 * the integration workdir would make an exception directory contain `*` or `?`, which the server reads as wildcards.
 */
export function buildCIConfigV2(inputs: CIConfigV2Inputs, logger: Logger): Result<BuiltConfigV2, string> {
  const prepared = prepareOperatorConfigV2(inputs, logger)
  if (!prepared.success) return prepared
  let operator = prepared.data

  // `isolate-agent`: each credentialed remote server now points at the key proxy, on both config variants (this build
  // runs once per variant). Fails closed on any `headers` the plan did not cover.
  if (inputs.brokeredMcp !== undefined) {
    const brokered = applyBrokeredMcpV2(operator, inputs.brokeredMcp)
    if (!brokered.success) return brokered
    operator = brokered.data
  }

  const runnerTemp = inputs.runnerTemp?.trim()
  const hasRunnerTemp = runnerTemp != null && runnerTemp.length > 0
  if (hasRunnerTemp && !path.isAbsolute(runnerTemp)) {
    return err(`RUNNER_TEMP must be an absolute path, got: ${runnerTemp}`)
  }

  const allowedDirectories: string[] = []
  const editDenyResources: string[] = []

  if (hasRunnerTemp) {
    const identity = {runnerTemp, runId: inputs.runId, runAttempt: inputs.runAttempt}
    allowedDirectories.push(buildResponseFileDir(identity), buildAttachmentDir(identity))
    // Workspace-relative shadows of the response-file directory: the model must write the real one, never a copy in
    // the checkout.
    for (const root of buildResponseFileFallbackRoots(runnerTemp)) {
      editDenyResources.push(path.join(root, RESPONSE_FILE_DIR_SEGMENT, '*'))
    }

    const workDir = inputs.integrationWorkDir?.trim()
    if (workDir != null && workDir.length > 0) {
      if (isPathInsideDirectory(workDir, runnerTemp)) {
        allowedDirectories.push(workDir)
      } else {
        logger.warning('Ignoring integration workdir outside RUNNER_TEMP', {integrationWorkDir: workDir, runnerTemp})
      }
    }
  } else {
    logger.debug('Skipping response-file and attachment exceptions: RUNNER_TEMP is not set')
  }

  // The isolated agent's own scratch directory, run-scoped like the response-file one and independent of RUNNER_TEMP.
  if (inputs.agentTmpDirectory !== undefined) allowedDirectories.push(inputs.agentTmpDirectory)
  allowedDirectories.push(...(inputs.agentOutputDirectories ?? []))

  // The repo skills copy is a skills directory like the bundled ones: readable for its references and scripts, never
  // writable through the edit tools.
  const skillsDirectories = [
    ...(inputs.bundledSkillsDirectories ?? []),
    ...(inputs.repoSkillsDirectory === undefined ? [] : [inputs.repoSkillsDirectory]),
  ]

  const rules = buildPermissionRulesV2({
    outsideEffect: 'deny',
    allowedExternalDirectories: allowedDirectories,
    bundledSkillsDirectories: skillsDirectories,
    editDenyResources,
    denyQuestion: true,
    denyWebsearch: true,
  })
  if (!rules.success) return err(rules.error)
  const operatorExperimental = isRecord(operator.experimental) ? operator.experimental : {}
  const base = buildConfigContentV2({plugins: [], rules: rules.data, operatorExperimental})

  const operatorPlugins = Array.isArray(operator.plugins)
    ? (operator.plugins as unknown[]).filter((plugin): plugin is string => typeof plugin === 'string')
    : []

  const keyFiles = inputs.providerKeyFiles ?? {}
  const proxied = inputs.proxiedProviders ?? {}
  if (Object.keys(keyFiles).length > 0 && Object.keys(proxied).length > 0) {
    return err('provider key files and proxied providers cannot be combined')
  }
  let provider: Record<string, unknown> | undefined
  let providers: Record<string, unknown> | undefined
  if (Object.keys(keyFiles).length > 0) {
    const merged = withProviderKeyFiles(operator.provider, keyFiles)
    if (!merged.success) return err(merged.error)
    provider = merged.data
  } else if (Object.keys(proxied).length > 0) {
    const merged = withProxiedProviders(operator.provider, operator.providers, proxied)
    if (!merged.success) return err(merged.error)
    provider = merged.data.provider
    providers = merged.data.providers
  }

  const content = {
    ...operator,
    ...(provider === undefined ? {} : {provider}),
    ...(providers === undefined ? {} : {providers}),
    ...(inputs.repoSkillsDirectory === undefined
      ? {}
      : {skills: withRepoSkillsPath(operator.skills, inputs.repoSkillsDirectory)}),
    ...base,
    plugins: orderPlugins(inputs.plugins, operatorPlugins, inputs.tracing === true, logger),
  }

  logger.debug('Built CI OpenCode config', {
    hasUserConfig: inputs.opencodeConfig != null,
    pluginCount: content.plugins.length,
    keyFileProviders: Object.keys(keyFiles),
    proxiedProviders: Object.keys(proxied),
    hasRepoSkills: inputs.repoSkillsDirectory !== undefined,
  })

  return ok({
    content,
    expectations: {
      outsidePolicy: 'deny',
      allowedDirectories: [...allowedDirectories, ...skillsDirectories],
      deniedActions: [...FORBIDDEN_TOOL_ACTIONS_V2, WEBSEARCH_ACTION_V2],
    },
  })
}
