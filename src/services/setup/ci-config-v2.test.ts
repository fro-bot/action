import type {PermissionRuleV2} from '@fro-bot/runtime'
import {
  evaluatePermissionV2,
  resolveResponseDelivery,
  SANDBOX_SHELL_OUTPUT_DIRECTORY,
  SANDBOX_TOOL_OUTPUT_DIRECTORY,
  verifyPermissionRules,
} from '@fro-bot/runtime'
import {describe, expect, it, vi} from 'vitest'
import {createMockLogger, serializeLoggerCalls, unwrapErr, unwrapOk} from '../../shared/test-helpers.js'
import {buildCIConfigV2, prepareOperatorConfigV2} from './ci-config-v2.js'

const RUNNER_TEMP = '/home/runner/work/_temp'
const RESPONSE_DIR = `${RUNNER_TEMP}/fro-bot-response/12345-1`
const ATTACHMENT_DIR = `${RUNNER_TEMP}/fro-bot-attachments/12345-1`

const BASE_INPUTS = {
  opencodeConfig: null,
  plugins: ['@fro.bot/systematic@9.9.9'],
  runnerTemp: RUNNER_TEMP,
  runId: 12345,
  runAttempt: 1,
  credential: 'provision',
} as const

function build(overrides: Partial<Parameters<typeof buildCIConfigV2>[0]> = {}) {
  const logger = createMockLogger()
  const result = buildCIConfigV2({...BASE_INPUTS, ...overrides}, logger)
  if (!result.success) throw new Error(`expected a config, got: ${result.error}`)
  return {...result.data, logger}
}

function permissionsOf(content: Readonly<Record<string, unknown>>): readonly PermissionRuleV2[] {
  return content.permissions as readonly PermissionRuleV2[]
}

function withMcp(mcp: unknown, overrides: Partial<Parameters<typeof buildCIConfigV2>[0]> = {}) {
  return build({opencodeConfig: JSON.stringify({mcp}), ...overrides})
}

function buildWith(opencodeConfig: unknown, credential: 'provision' | 'withhold') {
  return buildCIConfigV2(
    {...BASE_INPUTS, credential, opencodeConfig: JSON.stringify(opencodeConfig)},
    createMockLogger(),
  )
}

describe('buildCIConfigV2', () => {
  describe('V2 shape and placement', () => {
    it('emits the V2 keys and pins update and subagent depth, leaving the default agent to the host', () => {
      // #given / #when
      const {content} = build()

      // #then
      expect(content.plugins).toEqual(['@fro.bot/systematic@9.9.9'])
      expect(content.update).toBe('disable')
      expect(content).not.toHaveProperty('default_agent')
      expect(content.experimental).toEqual({codemode_agents: true, subagent_depth: 1})
    })

    it('puts the deny in the top-level permissions list and nowhere that does not hold', () => {
      // #given / #when
      const {content} = build()

      // #then
      expect(Array.isArray(content.permissions)).toBe(true)
      expect(content).not.toHaveProperty('policies')
      expect(content).not.toHaveProperty('permission')
      expect(content).not.toHaveProperty('agent')
      expect(content).not.toHaveProperty('agents')
      expect(content).not.toHaveProperty('autoupdate')
      expect(content).not.toHaveProperty('subagent_depth')
      expect(content).not.toHaveProperty('plugin')
      expect(JSON.stringify(content)).not.toContain('tool.use')
    })

    it('uses the native rule shape {action, resource, effect}', () => {
      // #given / #when
      const {content} = build()

      // #then
      for (const rule of permissionsOf(content)) {
        expect(Object.keys(rule).sort()).toEqual(['action', 'effect', 'resource'])
      }
    })
  })

  describe('deny set', () => {
    it('denies outside the checkout and excepts only this run response-file and attachment directories', () => {
      // #given / #when
      const {content} = build()
      const rules = permissionsOf(content)

      // #then
      expect(rules.filter(rule => rule.action === 'external_directory')).toEqual([
        {action: 'external_directory', resource: '*', effect: 'deny'},
        {action: 'external_directory', resource: `${RESPONSE_DIR}/*`, effect: 'allow'},
        {action: 'external_directory', resource: `${ATTACHMENT_DIR}/*`, effect: 'allow'},
      ])
    })

    it('tells the gate to expect the exceptions and the deny policy', () => {
      // #given / #when
      const {expectations} = build()

      // #then
      expect(expectations.allowedDirectories).toEqual([RESPONSE_DIR, ATTACHMENT_DIR])
      expect(expectations.outsidePolicy).toBe('deny')
      expect(expectations.deniedActions).toEqual([
        'opencode_session_move',
        'opencode_worktree_create',
        'opencode_session_create',
        'opencode_session_prompt',
        'websearch',
      ])
    })

    it('denies websearch so the model is never offered a tool that opens a provider form, and keeps webfetch', () => {
      // #given / #when
      const rules = permissionsOf(build().content)

      // #then
      expect(rules).toContainEqual({action: 'websearch', resource: '*', effect: 'deny'})
      expect(evaluatePermissionV2('websearch', '*', rules)).toBe('deny')
      expect(rules.some(rule => rule.action === 'webfetch')).toBe(false)
    })

    it('does not except a sibling run directory', () => {
      // #given / #when
      const {content} = build()
      const rules = permissionsOf(content)

      // #then
      expect(evaluatePermissionV2('external_directory', `${RUNNER_TEMP}/fro-bot-response/99999-1/*`, rules)).toBe(
        'deny',
      )
      expect(evaluatePermissionV2('external_directory', `${RUNNER_TEMP}/fro-bot-attachments/99999-1/*`, rules)).toBe(
        'deny',
      )
      expect(evaluatePermissionV2('external_directory', '/etc/*', rules)).toBe('deny')
    })

    it('denies .env reads and edits and keeps .env.example readable', () => {
      // #given / #when
      const rules = permissionsOf(build().content)

      // #then
      for (const action of ['read', 'edit']) {
        expect(evaluatePermissionV2(action, '.env', rules)).toBe('deny')
        expect(evaluatePermissionV2(action, 'apps/web/.env', rules)).toBe('deny')
        expect(evaluatePermissionV2(action, '.env.production', rules)).toBe('deny')
        expect(evaluatePermissionV2(action, '.env.example', rules)).toBe('allow')
      }
      expect(evaluatePermissionV2('read', 'src/index.ts', rules)).toBe('ask')
    })

    it('denies edits of workspace-relative shadows of the response-file directory', () => {
      // #given / #when
      const rules = permissionsOf(build().content)

      // #then
      expect(evaluatePermissionV2('edit', '_temp/fro-bot-response/12345-1/n.md', rules)).toBe('deny')
      expect(evaluatePermissionV2('edit', 'fro-bot-response/12345-1/n.md', rules)).toBe('deny')
    })

    it('denies question in Action runs', () => {
      // #given / #when
      const rules = permissionsOf(build().content)

      // #then
      expect(evaluatePermissionV2('question', '*', rules)).toBe('deny')
    })

    it('denies the tools that move, create or prompt sessions and create worktrees', () => {
      // #given / #when
      const rules = permissionsOf(build().content)

      // #then
      expect(evaluatePermissionV2('opencode_session_move', '*', rules)).toBe('deny')
      expect(evaluatePermissionV2('opencode_worktree_create', '*', rules)).toBe('deny')
      expect(evaluatePermissionV2('opencode_session_create', '*', rules)).toBe('deny')
      expect(evaluatePermissionV2('opencode_session_prompt', '*', rules)).toBe('deny')
    })

    it('keeps the deny last so no built-in agent allow outranks it', () => {
      // #given
      const rules = permissionsOf(build().content)
      const builtinAllow: readonly PermissionRuleV2[] = [
        {action: 'external_directory', resource: '*', effect: 'allow'},
        {action: 'question', resource: '*', effect: 'allow'},
      ]

      // #when
      const effective = [...builtinAllow, ...rules]

      // #then
      expect(evaluatePermissionV2('external_directory', '/etc/*', effective)).toBe('deny')
      expect(evaluatePermissionV2('question', '*', effective)).toBe('deny')
    })
  })

  describe('integration workdir', () => {
    it('excepts a workdir inside RUNNER_TEMP', () => {
      // #given
      const workDir = `${RUNNER_TEMP}/integration`

      // #when
      const {content, expectations} = build({integrationWorkDir: workDir})

      // #then
      expect(evaluatePermissionV2('external_directory', `${workDir}/*`, permissionsOf(content))).toBe('allow')
      expect(expectations.allowedDirectories).toContain(workDir)
    })

    it('ignores a workdir outside RUNNER_TEMP with a warning', () => {
      // #given / #when
      const {content, logger} = build({integrationWorkDir: '/srv/other'})

      // #then
      expect(evaluatePermissionV2('external_directory', '/srv/other/*', permissionsOf(content))).toBe('deny')
      expect(logger.warning).toHaveBeenCalledWith('Ignoring integration workdir outside RUNNER_TEMP', expect.anything())
    })
  })

  describe('isolated agent temp directory (fro-bot/agent#2404)', () => {
    const SCRATCH = '/home/fro-bot-sandbox/tmp'

    it('allows the scratch directory and everything under it for the external-directory check', () => {
      // #given / #when
      const rules = permissionsOf(build({agentTmpDirectory: SCRATCH}).content)

      // #then the check `write`, `edit` and `shell` all go through
      expect(evaluatePermissionV2('external_directory', `${SCRATCH}/*`, rules)).toBe('allow')
      expect(evaluatePermissionV2('external_directory', `${SCRATCH}/nested/deeper/*`, rules)).toBe('allow')
    })

    it('keeps a sibling of the scratch directory, its parent and /tmp denied', () => {
      // #given / #when
      const rules = permissionsOf(build({agentTmpDirectory: SCRATCH}).content)

      // #then
      for (const resource of [
        '/home/fro-bot-sandbox/tmp-other/*',
        '/home/fro-bot-sandbox/tmpfile/*',
        '/home/fro-bot-sandbox/*',
        '/home/fro-bot-sandbox/.ssh/*',
        '/home/*',
        '/tmp/*',
        '/tmp/x/*',
      ]) {
        expect(evaluatePermissionV2('external_directory', resource, rules)).toBe('deny')
      }
    })

    it('adds exactly one allow, after the response-file and attachment exceptions, which stay as they were', () => {
      // #given / #when
      const {content, expectations} = build({agentTmpDirectory: SCRATCH})

      // #then
      expect(permissionsOf(content).filter(rule => rule.action === 'external_directory')).toEqual([
        {action: 'external_directory', resource: '*', effect: 'deny'},
        {action: 'external_directory', resource: `${RESPONSE_DIR}/*`, effect: 'allow'},
        {action: 'external_directory', resource: `${ATTACHMENT_DIR}/*`, effect: 'allow'},
        {action: 'external_directory', resource: `${SCRATCH}/*`, effect: 'allow'},
      ])
      expect(expectations.allowedDirectories).toEqual([RESPONSE_DIR, ATTACHMENT_DIR, SCRATCH])
    })

    it('adds no rule and no expectation when the run is not isolated', () => {
      // #given / #when
      const {content, expectations} = build()

      // #then
      expect(JSON.stringify(content)).not.toContain('fro-bot-sandbox')
      expect(expectations.allowedDirectories).toEqual([RESPONSE_DIR, ATTACHMENT_DIR])
    })

    it('does not depend on RUNNER_TEMP', () => {
      // #given / #when
      const {content, expectations} = build({runnerTemp: undefined, agentTmpDirectory: SCRATCH})

      // #then
      expect(permissionsOf(content).filter(rule => rule.action === 'external_directory')).toEqual([
        {action: 'external_directory', resource: '*', effect: 'deny'},
        {action: 'external_directory', resource: `${SCRATCH}/*`, effect: 'allow'},
      ])
      expect(expectations.allowedDirectories).toEqual([SCRATCH])
    })

    it('is in the traced and the untraced config alike', () => {
      // #given / #when
      const untraced = build({agentTmpDirectory: SCRATCH, tracing: false})
      const traced = build({agentTmpDirectory: SCRATCH, tracing: true})

      // #then
      for (const built of [untraced, traced]) {
        expect(evaluatePermissionV2('external_directory', `${SCRATCH}/*`, permissionsOf(built.content))).toBe('allow')
        expect(built.expectations.allowedDirectories).toContain(SCRATCH)
      }
      expect(permissionsOf(traced.content)).toEqual(permissionsOf(untraced.content))
    })

    it('refuses a directory the server would read as a pattern, or that is not absolute', () => {
      // #given / #when
      const wildcard = buildCIConfigV2(
        {...BASE_INPUTS, agentTmpDirectory: '/home/fro-bot-sandbox/tm*'},
        createMockLogger(),
      )
      const relative = buildCIConfigV2({...BASE_INPUTS, agentTmpDirectory: 'tmp'}, createMockLogger())

      // #then
      expect(wildcard.success).toBe(false)
      expect(relative.success).toBe(false)
    })
  })

  describe("the agent's own output directories (fro-bot/agent#2440)", () => {
    const DATA_ROOT = '/home/fro-bot-sandbox/.local/share/opencode'
    const OUTPUT_DIRECTORIES = [SANDBOX_SHELL_OUTPUT_DIRECTORY, SANDBOX_TOOL_OUTPUT_DIRECTORY] as const

    it('names only the shell and tool-output subdirectories of the data directory', () => {
      // #given / #when / #then
      expect(SANDBOX_SHELL_OUTPUT_DIRECTORY).toBe(`${DATA_ROOT}/shell`)
      expect(SANDBOX_TOOL_OUTPUT_DIRECTORY).toBe(`${DATA_ROOT}/tool-output`)
    })

    it('allows a spill file at any depth under the shell and tool-output directories', () => {
      // #given / #when
      const rules = permissionsOf(build({agentOutputDirectories: OUTPUT_DIRECTORIES}).content)

      // #then the project-id subdirectory of `shell/<projectId>/sh_*.out` is covered, since `*` crosses `/`
      expect(evaluatePermissionV2('external_directory', `${DATA_ROOT}/shell/*`, rules)).toBe('allow')
      expect(evaluatePermissionV2('external_directory', `${DATA_ROOT}/shell/prj_abc123/*`, rules)).toBe('allow')
      expect(evaluatePermissionV2('external_directory', `${DATA_ROOT}/tool-output/*`, rules)).toBe('allow')
    })

    it('keeps the data directory (session database, auth.json), its siblings and the home denied', () => {
      // #given / #when
      const rules = permissionsOf(build({agentOutputDirectories: OUTPUT_DIRECTORIES}).content)

      // #then `auth.json` and the database are asked about as `<data root>/*`
      for (const resource of [
        `${DATA_ROOT}/*`,
        `${DATA_ROOT}/log/*`,
        `${DATA_ROOT}/shell-other/*`,
        `${DATA_ROOT}/tool-output-other/*`,
        '/home/fro-bot-sandbox/.local/share/*',
        '/home/fro-bot-sandbox/*',
      ]) {
        expect(evaluatePermissionV2('external_directory', resource, rules)).toBe('deny')
      }
    })

    it('adds one allow per directory, after the others, and lists them for the permission gate', () => {
      // #given / #when
      const {content, expectations} = build({
        agentTmpDirectory: '/home/fro-bot-sandbox/tmp',
        agentOutputDirectories: OUTPUT_DIRECTORIES,
      })

      // #then
      expect(permissionsOf(content).filter(rule => rule.action === 'external_directory')).toEqual([
        {action: 'external_directory', resource: '*', effect: 'deny'},
        {action: 'external_directory', resource: `${RESPONSE_DIR}/*`, effect: 'allow'},
        {action: 'external_directory', resource: `${ATTACHMENT_DIR}/*`, effect: 'allow'},
        {action: 'external_directory', resource: '/home/fro-bot-sandbox/tmp/*', effect: 'allow'},
        {action: 'external_directory', resource: `${SANDBOX_SHELL_OUTPUT_DIRECTORY}/*`, effect: 'allow'},
        {action: 'external_directory', resource: `${SANDBOX_TOOL_OUTPUT_DIRECTORY}/*`, effect: 'allow'},
      ])
      expect(expectations.allowedDirectories).toEqual([
        RESPONSE_DIR,
        ATTACHMENT_DIR,
        '/home/fro-bot-sandbox/tmp',
        ...OUTPUT_DIRECTORIES,
      ])
    })

    it('adds nothing when none are given', () => {
      // #given / #when
      const {content} = build()

      // #then
      expect(JSON.stringify(content)).not.toContain('.local/share')
    })

    it('refuses a directory the server would read as a pattern', () => {
      // #given / #when
      const result = buildCIConfigV2(
        {...BASE_INPUTS, agentOutputDirectories: ['/home/x/.local/share/opencode/sh*']},
        createMockLogger(),
      )

      // #then
      expect(result.success).toBe(false)
    })
  })

  describe('without RUNNER_TEMP', () => {
    it('keeps a flat outside deny with no exceptions', () => {
      // #given / #when
      const {content, expectations} = build({runnerTemp: undefined})

      // #then
      expect(permissionsOf(content).filter(rule => rule.action === 'external_directory')).toEqual([
        {action: 'external_directory', resource: '*', effect: 'deny'},
      ])
      expect(expectations.allowedDirectories).toEqual([])
    })
  })

  describe('plugin order and tracing', () => {
    const SYSTEMATIC = '@fro.bot/systematic@9.9.9'
    const FRO_BOT = '@fro.bot/opencode-plugin@9.9.8'
    const plugins = [SYSTEMATIC, FRO_BOT]
    const operator = (...entries: unknown[]) => JSON.stringify({plugins: entries})

    it('lists the Fro Bot plugin after operator plugins when tracing is on', () => {
      // #given two operator plugins
      // #when
      const {content} = build({plugins, opencodeConfig: operator('op-one', 'op-two'), tracing: true})

      // #then a plugin sees only the edits of plugins listed before it, so this one is last
      expect(content.plugins).toEqual([SYSTEMATIC, 'op-one', 'op-two', FRO_BOT])
    })

    it('keeps the order it has today when tracing is off', () => {
      // #given the same inputs, with tracing omitted and with tracing false
      const opencodeConfig = operator('op-one', 'op-two')
      const omitted = build({plugins, opencodeConfig})
      const off = build({plugins, opencodeConfig, tracing: false})

      // #then Systematic, this plugin, then the operator's, exactly as before
      expect(omitted.content.plugins).toEqual([SYSTEMATIC, FRO_BOT, 'op-one', 'op-two'])
      expect(JSON.stringify(off.content)).toBe(JSON.stringify(omitted.content))
    })

    it('changes nothing but the plugin list when tracing is on', () => {
      // #given
      const opencodeConfig = operator('op-one')
      const off = build({plugins, opencodeConfig}).content
      const on = build({plugins, opencodeConfig, tracing: true}).content

      // #then
      expect({...on, plugins: undefined}).toEqual({...off, plugins: undefined})
    })

    it.each([
      ['the same spec', FRO_BOT],
      ['the bare package name', '@fro.bot/opencode-plugin'],
      ['another version of it', '@fro.bot/opencode-plugin@0.0.1'],
    ])('does not list the Fro Bot plugin twice when the operator lists it as %s and tracing is on', (_name, entry) => {
      // #given the operator names the plugin, before another of theirs
      const {content} = build({plugins, opencodeConfig: operator(entry, 'op-one'), tracing: true})

      // #then exactly one entry names it, and it is last
      const named = (content.plugins as string[]).filter(plugin => plugin.startsWith('@fro.bot/opencode-plugin'))
      expect(named).toEqual([FRO_BOT])
      expect(content.plugins).toEqual([SYSTEMATIC, 'op-one', FRO_BOT])
    })

    it('still de-duplicates an exact repeat when tracing is off, as before', () => {
      const {content} = build({plugins, opencodeConfig: operator(FRO_BOT, 'op-one')})

      expect(content.plugins).toEqual([SYSTEMATIC, FRO_BOT, 'op-one'])
    })

    it('leaves object-form operator entries dropped, with tracing on and off', () => {
      // #given an object-form entry for this plugin and a tuple for another
      const opencodeConfig = operator({name: '@fro.bot/opencode-plugin', tracing: 'on'}, ['other', {a: 1}], 'op-one')

      // #when
      const on = build({plugins, opencodeConfig, tracing: true}).content.plugins
      const off = build({plugins, opencodeConfig}).content.plugins

      // #then only string entries survive, as today
      expect(on).toEqual([SYSTEMATIC, 'op-one', FRO_BOT])
      expect(off).toEqual([SYSTEMATIC, FRO_BOT, 'op-one'])
    })
  })

  describe('operator config', () => {
    it('merges operator keys and de-duplicates plugins', () => {
      // #given
      const opencodeConfig = JSON.stringify({
        model: 'anthropic/claude-sonnet-4-6',
        plugins: ['@fro.bot/systematic@9.9.9', 'some-other-plugin'],
        experimental: {todo: true, subagent_depth: 5},
      })

      // #when
      const {content} = build({opencodeConfig})

      // #then
      expect(content.model).toBe('anthropic/claude-sonnet-4-6')
      expect(content.plugins).toEqual(['@fro.bot/systematic@9.9.9', 'some-other-plugin'])
      expect(content.experimental).toEqual({todo: true, codemode_agents: true, subagent_depth: 1})
    })

    it("honours an operator's `codemode_agents: false`, and still forces the depth", () => {
      // #given
      const opencodeConfig = JSON.stringify({experimental: {codemode_agents: false, subagent_depth: 5}})

      // #when
      const {content} = build({opencodeConfig})

      // #then
      expect(content.experimental).toEqual({codemode_agents: false, subagent_depth: 1})
    })

    it('passes the operator default agent through and pins update over the operator value', () => {
      // #given
      const opencodeConfig = JSON.stringify({default_agent: 'plan', update: 'auto'})

      // #when
      const {content} = build({opencodeConfig})

      // #then
      expect(content.default_agent).toBe('plan')
      expect(content.update).toBe('disable')
    })

    it('removes operator permission spellings that would undo the deny, and says so', () => {
      // #given
      const opencodeConfig = JSON.stringify({
        permission: {external_directory: 'allow'},
        permissions: [{action: 'question', resource: '*', effect: 'allow'}],
        tools: {question: true},
        agent: {build: {permission: {question: 'allow'}, tools: {question: true}, model: 'a/b'}},
        agents: {build: {permissions: [{action: 'external_directory', resource: '*', effect: 'allow'}]}},
        mode: {build: {permission: {question: 'allow'}}},
        autoupdate: true,
        subagent_depth: 4,
      })

      // #when
      const {content, logger} = build({opencodeConfig})
      const serialized = JSON.stringify(content)

      // #then
      expect(content).not.toHaveProperty('permission')
      expect(content).not.toHaveProperty('tools')
      expect(content).not.toHaveProperty('autoupdate')
      expect(content).not.toHaveProperty('subagent_depth')
      expect(serialized).not.toContain('"permission"')
      expect(serialized).not.toContain('"tools"')
      expect(content.agent).toEqual({build: {model: 'a/b'}})
      expect(evaluatePermissionV2('question', '*', permissionsOf(content))).toBe('deny')
      expect(evaluatePermissionV2('external_directory', '/etc/*', permissionsOf(content))).toBe('deny')
      expect(logger.warning).toHaveBeenCalled()
    })

    it.each([true, false])('keeps automations off when the operator sets automations: %s', automations => {
      // #given an operator config that sets the switch
      const opencodeConfig = JSON.stringify({automations})

      // #when
      const {content} = build({opencodeConfig})

      // #then
      expect(content.automations).toBe(false)
    })

    it('turns automations off with no operator config', () => {
      // #given / #when
      const {content} = build()

      // #then 2.6.6 defaults them on, and a restored database would run a due prompt at server start
      expect(content.automations).toBe(false)
    })

    it('rejects malformed operator JSON', () => {
      // #given / #when
      const result = buildCIConfigV2({...BASE_INPUTS, opencodeConfig: '{nope'}, createMockLogger())

      // #then
      expect(result).toEqual({success: false, error: 'opencode-config must be valid JSON'})
    })

    it('rejects an operator config that is not an object', () => {
      // #given / #when
      const result = buildCIConfigV2({...BASE_INPUTS, opencodeConfig: '[1]'}, createMockLogger())

      // #then
      expect(result).toEqual({success: false, error: 'opencode-config must be a JSON object'})
    })
  })

  it('rejects a relative RUNNER_TEMP, which would make the exception patterns meaningless', () => {
    // #given / #when
    const result = buildCIConfigV2({...BASE_INPUTS, runnerTemp: 'tmp'}, createMockLogger())

    // #then
    expect(result.success).toBe(false)
  })

  describe('literal exception paths', () => {
    it.each([
      ['a ? in RUNNER_TEMP', {runnerTemp: '/home/runner/work/_temp?'}],
      ['a * in RUNNER_TEMP', {runnerTemp: '/home/runner/*/_temp'}],
      ['a * in the run id', {runId: '12*'}],
      ['a ? in the run attempt', {runAttempt: '1?'}],
      ['a ? in the integration workdir', {integrationWorkDir: `${RUNNER_TEMP}/integration?`}],
      ['a * in the integration workdir', {integrationWorkDir: `${RUNNER_TEMP}/integration*`}],
    ])('rejects %s instead of widening it into a grant', (_label, overrides) => {
      // #given / #when
      const result = buildCIConfigV2({...BASE_INPUTS, ...overrides}, createMockLogger())

      // #then
      expect(result.success).toBe(false)
      expect(JSON.stringify(result)).toMatch(/wildcard/)
    })
  })

  describe('permission gate', () => {
    const BUILTIN_EXPLORE: readonly PermissionRuleV2[] = [
      {action: '*', resource: '*', effect: 'deny'},
      {action: 'read', resource: '*', effect: 'allow'},
      {action: 'external_directory', resource: '*', effect: 'allow'},
    ]

    it('passes for build, general and explore built with these rules', async () => {
      // #given
      const {content, expectations} = build()
      const configured = permissionsOf(content)
      const agents = [
        {id: 'build', permissions: [{action: '*', resource: '*', effect: 'allow'}, ...configured]},
        {id: 'general', permissions: [{action: '*', resource: '*', effect: 'allow'}, ...configured]},
        {id: 'explore', permissions: [...BUILTIN_EXPLORE, ...configured]},
      ]

      // #when
      const result = await verifyPermissionRules(
        {listAgents: async () => ({location: {}, data: agents})},
        expectations,
        createMockLogger(),
      )

      // #then
      expect(result.success).toBe(true)
    })

    it('fails for a later targeted external_directory allow on any agent', async () => {
      // #given
      const {content, expectations} = build()
      const hostile = [...permissionsOf(content), {action: 'external_directory', resource: '/etc/*', effect: 'allow'}]
      const agents = [
        {id: 'build', permissions: [{action: '*', resource: '*', effect: 'allow'}, ...permissionsOf(content)]},
        {id: 'explore', permissions: [...BUILTIN_EXPLORE, ...hostile]},
      ]

      // #when
      const result = await verifyPermissionRules(
        {listAgents: async () => ({location: {}, data: agents})},
        expectations,
        createMockLogger(),
      )

      // #then
      expect(result).toMatchObject({success: false, error: {kind: 'rules-missing'}})
    })

    it('fails for a subagent that never received the rules', async () => {
      // #given
      const {content, expectations} = build()
      const agents = [
        {id: 'build', permissions: [{action: '*', resource: '*', effect: 'allow'}, ...permissionsOf(content)]},
        {id: 'general', permissions: [{action: '*', resource: '*', effect: 'allow'}]},
      ]

      // #when
      const result = await verifyPermissionRules(
        {listAgents: async () => ({location: {}, data: agents})},
        expectations,
        createMockLogger(),
      )

      // #then
      expect(result.success).toBe(false)
    })
  })

  describe('provider key files', () => {
    const KEY_FILES = {
      anthropic: '/home/runner/work/_temp/fro-bot-credentials-AbC123/anthropic.key',
      openai: '/home/runner/work/_temp/fro-bot-credentials-AbC123/openai.key',
    } as const

    it('references each key file with {file:} under provider.<id>.options.apiKey', () => {
      // #given / #when
      const {content} = build({providerKeyFiles: KEY_FILES})

      // #then
      expect(content.provider).toEqual({
        anthropic: {options: {apiKey: `{file:${KEY_FILES.anthropic}}`}},
        openai: {options: {apiKey: `{file:${KEY_FILES.openai}}`}},
      })
    })

    it('adds no provider block when there are no key files', () => {
      expect(build().content).not.toHaveProperty('provider')
      expect(build({providerKeyFiles: {}}).content).not.toHaveProperty('provider')
    })

    it('keeps an operator baseURL and models, and lets the key file win over an inline operator key', () => {
      // #given operator config that sets a proxy URL and an inline key for the same provider
      const opencodeConfig = JSON.stringify({
        model: 'anthropic/claude-sonnet',
        provider: {
          anthropic: {options: {baseURL: 'https://proxy.example.test', apiKey: 'operator-inline-key'}, models: {x: {}}},
          custom: {options: {baseURL: 'https://custom.example.test'}},
        },
      })

      // #when
      const {content} = build({opencodeConfig, providerKeyFiles: {anthropic: KEY_FILES.anthropic}})

      // #then
      expect(content.model).toBe('anthropic/claude-sonnet')
      expect(content.provider).toEqual({
        anthropic: {
          options: {baseURL: 'https://proxy.example.test', apiKey: `{file:${KEY_FILES.anthropic}}`},
          models: {x: {}},
        },
        custom: {options: {baseURL: 'https://custom.example.test'}},
      })
      expect(JSON.stringify(content)).not.toContain('operator-inline-key')
    })

    it('refuses a key file path that could end the reference early', () => {
      const result = buildCIConfigV2(
        {...BASE_INPUTS, providerKeyFiles: {anthropic: '/tmp/bad}path/anthropic.key'}},
        createMockLogger(),
      )

      expect(unwrapErr(result)).toContain('anthropic')
    })

    it('does not log a key file path', () => {
      const {logger} = build({providerKeyFiles: KEY_FILES})

      const logged = serializeLoggerCalls(logger)
      expect(logged).not.toContain('fro-bot-credentials')
    })

    it('still denies question, so no turn waits on an answer nobody can give', () => {
      const {content} = build({providerKeyFiles: KEY_FILES})

      expect(evaluatePermissionV2('question', '*', permissionsOf(content))).toBe('deny')
    })
  })

  describe('bundled Systematic skills directory (fro-bot/agent#2009)', () => {
    const PACKAGE =
      '/home/runner/.cache/opencode/npm/@fro.bot/systematic@9.9.9/1800000000000/node_modules/@fro.bot/systematic'
    const SKILLS = `${PACKAGE}/skills`

    it('lets a skill read its references and run its scripts, and nothing else outside the checkout', () => {
      // #given
      const {content} = build({bundledSkillsDirectories: [SKILLS]})
      const rules = permissionsOf(content)

      // #then
      expect(evaluatePermissionV2('external_directory', `${SKILLS}/*`, rules)).toBe('allow')
      expect(evaluatePermissionV2('external_directory', `${SKILLS}/ce-review/references/*`, rules)).toBe('allow')
      expect(evaluatePermissionV2('external_directory', `${PACKAGE}/*`, rules)).toBe('deny')
      expect(evaluatePermissionV2('external_directory', `${PACKAGE}/dist/*`, rules)).toBe('deny')
      expect(evaluatePermissionV2('external_directory', '/home/runner/.cache/opencode/*', rules)).toBe('deny')
      expect(evaluatePermissionV2('external_directory', '/etc/*', rules)).toBe('deny')
      // #then the response and attachment exceptions are untouched
      expect(evaluatePermissionV2('external_directory', `${RESPONSE_DIR}/*`, rules)).toBe('allow')
      expect(evaluatePermissionV2('external_directory', `${ATTACHMENT_DIR}/*`, rules)).toBe('allow')
    })

    it('denies the edit tools there (V2 asks `edit` about the absolute path outside the checkout)', () => {
      const rules = permissionsOf(build({bundledSkillsDirectories: [SKILLS]}).content)

      expect(evaluatePermissionV2('edit', `${SKILLS}/ce-review/scripts/validate-review.mjs`, rules)).toBe('deny')
      expect(evaluatePermissionV2('edit', `${PACKAGE}/package.json`, rules)).not.toBe('deny')
      expect(evaluatePermissionV2('edit', 'src/index.ts', rules)).not.toBe('deny')
    })

    it('denies edits through every granted spelling, including a real path outside the cache layout', () => {
      // #given the lexical path and a real path elsewhere (a symlinked cache)
      const REAL = '/mnt/agent-cache/@fro.bot/systematic/skills'
      const rules = permissionsOf(build({bundledSkillsDirectories: [SKILLS, REAL]}).content)

      // #then each is readable and neither is writable through the edit tools
      for (const dir of [SKILLS, REAL]) {
        expect(evaluatePermissionV2('external_directory', `${dir}/*`, rules)).toBe('allow')
        expect(evaluatePermissionV2('edit', `${dir}/ce-review/scripts/validate-review.mjs`, rules)).toBe('deny')
      }
    })

    it('is an authorized exception of the permission gate, so the real gate passes', async () => {
      // #given
      const {content, expectations} = build({bundledSkillsDirectories: [SKILLS]})
      const agents = [
        {id: 'build', permissions: [{action: '*', resource: '*', effect: 'allow'}, ...permissionsOf(content)]},
        {
          id: 'explore',
          permissions: [{action: 'external_directory', resource: '*', effect: 'allow'}, ...permissionsOf(content)],
        },
      ]

      // #when
      const result = await verifyPermissionRules(
        {listAgents: async () => ({location: {}, data: agents})},
        expectations,
        createMockLogger(),
      )

      // #then
      expect(expectations.allowedDirectories).toContain(SKILLS)
      expect(result.success).toBe(true)
    })

    it('still fails the gate when an allow that is not an authorized exception follows the boundary', async () => {
      const {content, expectations} = build({bundledSkillsDirectories: [SKILLS]})
      const agents = [
        {
          id: 'build',
          permissions: [
            ...permissionsOf(content),
            {action: 'external_directory', resource: `${PACKAGE}/*`, effect: 'allow'},
          ],
        },
      ]

      const result = await verifyPermissionRules(
        {listAgents: async () => ({location: {}, data: agents})},
        expectations,
        createMockLogger(),
      )

      expect(result.success).toBe(false)
    })

    it('adds nothing when no directory is given', () => {
      expect(build().content).toEqual(build({bundledSkillsDirectories: []}).content)
      expect(JSON.stringify(build().content)).not.toContain('node_modules')
    })

    it.each(['skills', '/cache/skills?', '/cache/*/skills', '/'])('refuses the unusable directory %j', directory => {
      expect(buildCIConfigV2({...BASE_INPUTS, bundledSkillsDirectories: [directory]}, createMockLogger()).success).toBe(
        false,
      )
    })
  })

  describe('repoSkillsDirectory (fro-bot/agent#2129)', () => {
    const REPO_SKILLS = `${RUNNER_TEMP}/fro-bot-repo-skills-abc123/skills`
    const BUNDLED =
      '/home/runner/.cache/opencode/npm/@fro.bot/systematic@9.9.9/1800000000000/node_modules/@fro.bot/systematic/skills'

    it('points skills.paths at the run-scoped copy', () => {
      // #given an admitted repo skills directory and no operator skills
      const {content} = build({repoSkillsDirectory: REPO_SKILLS})

      // #then the server is told to scan exactly that directory
      expect(content.skills).toEqual({paths: [REPO_SKILLS]})
    })

    it('writes no skills key when no directory is given', () => {
      // #given / #when no repo skills
      const {content} = build()

      // #then nothing skill-related is emitted and the permission rules equal the empty-list build
      expect('skills' in content).toBe(false)
      expect(content.permissions).toEqual(build({bundledSkillsDirectories: []}).content.permissions)
    })

    it('keeps an operator skills array and appends the directory', () => {
      // #given an operator skills list
      const {content} = build({
        repoSkillsDirectory: REPO_SKILLS,
        opencodeConfig: JSON.stringify({skills: ['/opt/team-skills']}),
      })

      // #then the operator's path stays first
      expect(content.skills).toEqual(['/opt/team-skills', REPO_SKILLS])
    })

    it('keeps an operator skills record and appends the directory to its paths', () => {
      // #given an operator skills record with paths and urls
      const {content} = build({
        repoSkillsDirectory: REPO_SKILLS,
        opencodeConfig: JSON.stringify({skills: {paths: ['/opt/team-skills'], urls: ['https://example.com/skills']}}),
      })

      // #then urls are untouched and the directory joins the paths
      expect(content.skills).toEqual({
        paths: ['/opt/team-skills', REPO_SKILLS],
        urls: ['https://example.com/skills'],
      })
    })

    it('leaves an operator skills config alone when no directory is given', () => {
      // #given an operator skills list and no repo skills
      const {content} = build({opencodeConfig: JSON.stringify({skills: ['/opt/team-skills']})})

      // #then it passes through as before
      expect(content.skills).toEqual(['/opt/team-skills'])
    })

    it('lets a skill read its references and run its scripts there, and nothing else under RUNNER_TEMP', () => {
      // #given the repo skills directory
      const rules = permissionsOf(build({repoSkillsDirectory: REPO_SKILLS}).content)

      // #then the copy is readable, a sibling directory under RUNNER_TEMP is not
      expect(evaluatePermissionV2('external_directory', `${REPO_SKILLS}/*`, rules)).toBe('allow')
      expect(evaluatePermissionV2('external_directory', `${REPO_SKILLS}/probe/references/*`, rules)).toBe('allow')
      expect(evaluatePermissionV2('external_directory', `${RUNNER_TEMP}/fro-bot-repo-skills-abc123/*`, rules)).toBe(
        'deny',
      )
      expect(evaluatePermissionV2('external_directory', `${RUNNER_TEMP}/*`, rules)).toBe('deny')
    })

    it('denies the edit tools there, like the bundled skills', () => {
      // #given the repo skills directory
      const rules = permissionsOf(build({repoSkillsDirectory: REPO_SKILLS}).content)

      // #then the copy cannot be rewritten through edit, write or patch
      expect(evaluatePermissionV2('edit', `${REPO_SKILLS}/probe/scripts/run.mjs`, rules)).toBe('deny')
      expect(evaluatePermissionV2('edit', 'src/index.ts', rules)).not.toBe('deny')
    })

    it('is an authorized exception of the permission gate beside the bundled directory, so the real gate passes', async () => {
      // #given both skills directories
      const {content, expectations} = build({
        repoSkillsDirectory: REPO_SKILLS,
        bundledSkillsDirectories: [BUNDLED],
      })
      const agents = [
        {id: 'build', permissions: [{action: '*', resource: '*', effect: 'allow'}, ...permissionsOf(content)]},
      ]

      // #when the gate reads the effective rules
      const result = await verifyPermissionRules(
        {listAgents: async () => ({location: {}, data: agents})},
        expectations,
        createMockLogger(),
      )

      // #then both are expected exceptions and it passes
      expect(expectations.allowedDirectories).toEqual(expect.arrayContaining([REPO_SKILLS, BUNDLED]))
      expect(result.success).toBe(true)
    })

    it.each(['skills', `${RUNNER_TEMP}/skills?`, `${RUNNER_TEMP}/*/skills`, '/'])(
      'refuses the unusable directory %j',
      directory => {
        expect(buildCIConfigV2({...BASE_INPUTS, repoSkillsDirectory: directory}, createMockLogger()).success).toBe(
          false,
        )
      },
    )
  })

  describe('{env:} references in opencode-config', () => {
    const RULE =
      /\{env:\} references.*credential-withheld.*every trigger except schedule, workflow_dispatch and the events listed in credential-events/s

    it.each([
      ['a value', {share: '{env:SHARE}'}],
      ['a key', {'{env:KEY}': 1}],
      ['a key in the middle of its name', {'a{env:KEY}b': 1}],
      ['a deeply nested value', {a: {b: [{c: {d: ['x', 'prefix {env:DEEP} suffix']}}]}}],
      ['a nested key', {a: {b: {'{env:K}': true}}}],
      ['an mcp header', {mcp: {docs: {type: 'remote', url: 'https://x.example', headers: {'X-A': '{env:A}'}}}}],
    ])('fails setup on a withheld run for {env:} in %s', (_label, config) => {
      // #given / #when
      const result = buildWith(config, 'withhold')

      // #then
      expect(result.success).toBe(false)
      expect(unwrapErr(result)).toMatch(RULE)
    })

    it('fails setup on a review-comment run with a message that states the rule, not a trigger list', () => {
      // #given a review-comment run, which withholds the credential
      const credential = resolveResponseDelivery('pull_request_review_comment', 'github').credential

      // #when an {env:} reference is in the operator config
      const result = buildCIConfigV2(
        {...BASE_INPUTS, credential, opencodeConfig: JSON.stringify({share: '{env:SHARE}'})},
        createMockLogger(),
      )

      // #then setup fails with the rule and does not list the three old trigger names
      expect(credential).toBe('withhold')
      const error = unwrapErr(result)
      expect(error).toMatch(RULE)
      expect(error).not.toContain('pull_request, issue_comment, issues')
    })

    it.each(['issue_comment', 'issues', 'pull_request_review_comment', 'discussion_comment'] as const)(
      'does not refuse {env:} on the %s event when the operator listed it in credential-events',
      eventName => {
        // #given a mention event the operator opted into the credential for
        const credential = resolveResponseDelivery(eventName, 'github', [eventName]).credential

        // #when an {env:} reference is in the operator config
        const result = buildCIConfigV2(
          {...BASE_INPUTS, credential, opencodeConfig: JSON.stringify({share: '{env:SHARE}'})},
          createMockLogger(),
        )

        // #then it is a provisioned run and setup accepts the config, as it does for schedule
        expect(credential).toBe('provision')
        expect(result.success).toBe(true)
      },
    )

    it('matches the way upstream does: after JSON decoding, so an escaped brace does not hide it', () => {
      // #given: the text is `\u007benv:X}` in the input and `{env:X}` once the server sees our serialized config
      const result = buildCIConfigV2(
        {...BASE_INPUTS, credential: 'withhold', opencodeConfig: String.raw`{"share": "\u007benv:X}"}`},
        createMockLogger(),
      )

      // #then
      expect(result.success).toBe(false)
    })

    it('does not echo any config value in the error', () => {
      // #given
      const config = {share: 'secret-value-123 {env:SECRET_NAME_456}', other: 'another-value-789'}

      // #when
      const error = unwrapErr(buildWith(config, 'withhold'))

      // #then
      for (const value of ['secret-value-123', 'SECRET_NAME_456', 'another-value-789']) {
        expect(error).not.toContain(value)
      }
    })

    it('fails before it removes mcp: the withheld run never reaches the MCP warning', () => {
      // #given
      const logger = createMockLogger()

      // #when
      const result = buildCIConfigV2(
        {
          ...BASE_INPUTS,
          credential: 'withhold',
          opencodeConfig: JSON.stringify({share: '{env:X}', mcp: {docs: {type: 'local', command: ['node']}}}),
        },
        logger,
      )

      // #then
      expect(result.success).toBe(false)
      expect(logger.warning).not.toHaveBeenCalled()
    })

    it('passes on a withheld run with no {env:}, including {file:} and look-alikes', () => {
      // #given
      const config = {
        share: 'disabled',
        a: '{file:./x}',
        b: '{ENV:X}',
        c: '{env}',
        d: '{ env:X}',
        e: 'env:X',
      }

      // #when
      const result = buildWith(config, 'withhold')

      // #then
      expect(result.success).toBe(true)
    })

    it('does not trip on the config the Action generates itself', () => {
      // #given: the provider key files are `{file:}` references, and nothing generated is an {env:} one
      const result = buildCIConfigV2(
        {...BASE_INPUTS, credential: 'withhold', providerKeyFiles: {anthropic: '/tmp/keys/anthropic'}},
        createMockLogger(),
      )

      // #then
      expect(result.success).toBe(true)
      expect(JSON.stringify(result.success && result.data.content)).not.toContain('{env:')
    })

    it.each([
      ['mcp.<name>', {docs: {type: 'remote', url: '{env:MCP_URL}'}}],
      ['mcp.servers.<name>', {servers: {docs: {type: 'remote', url: '{env:MCP_URL}'}}}],
      ['a whole-value {file:} url', {docs: {type: 'remote', url: '{file:./mcp-url}'}}],
    ])('leaves a substituted mcp url to OpenCode on a provisioned run: %s', (_label, mcp) => {
      // #given / #when
      const result = buildWith({mcp}, 'provision')

      // #then
      expect(result.success).toBe(true)
      expect(result.success && result.data.content.mcp).toEqual(mcp)
    })

    it('allows {env:} on a provisioned run, as today', () => {
      // #given / #when
      const result = buildWith({share: '{env:SHARE}', '{env:K}': 1}, 'provision')

      // #then
      expect(result.success).toBe(true)
    })
  })

  describe('caller MCP servers (fro-bot/agent#1931)', () => {
    const LOCAL = {type: 'local', command: ['node', 'echo.mjs'], environment: {GREETING: 'hi'}} as const
    const REMOTE = {type: 'remote', url: 'https://mcp.example.com/mcp'} as const

    it('passes a legacy map through unchanged', () => {
      // #given / #when
      const {content} = withMcp({docs: LOCAL, search: REMOTE})

      // #then
      expect(content.mcp).toEqual({docs: LOCAL, search: REMOTE})
    })

    it('passes the native servers map through unchanged', () => {
      // #given
      const mcp = {timeout: {catalog: 9000}, servers: {docs: LOCAL}}

      // #when
      const {content} = withMcp(mcp)

      // #then
      expect(content.mcp).toEqual(mcp)
    })

    it('adds no mcp key when the operator configured no server', () => {
      // #given / #when
      const {content} = build()

      // #then
      expect(content).not.toHaveProperty('mcp')
    })

    it('adds no permission rule for a server: the default agents allow it, the read-only subagents stay without', () => {
      // #given / #when
      const {content} = withMcp({docs: LOCAL, search: REMOTE})

      // #then
      expect(permissionsOf(content)).toEqual(permissionsOf(build().content))
      expect(evaluatePermissionV2('docs_lookup', '*', permissionsOf(content))).toBe('ask')
    })

    it('still strips an operator permission rule, so the operator cannot allow an MCP tool by hand', () => {
      // #given / #when
      const {content} = build({
        opencodeConfig: JSON.stringify({mcp: {docs: LOCAL}, permissions: [{action: 'docs_*', effect: 'allow'}]}),
      })

      // #then
      expect(permissionsOf(content)).toEqual(permissionsOf(build().content))
    })

    it.each([
      ['a non-object mcp', []],
      ['a server of an unknown type', {docs: {type: 'sse', url: 'https://x.example'}}],
      ['a local server with no command', {docs: {type: 'local'}}],
      ['a remote server with a bad url', {docs: {type: 'remote', url: 'nope'}}],
      ['a malformed recognized field', {docs: {...LOCAL, timeout: 'invalid', codemode: 'yes'}}],
      ['a non-string environment value', {docs: {...LOCAL, environment: {A: 1}}}],
      ['colliding sanitized names', {'a.b': LOCAL, a_b: REMOTE}],
    ])('fails setup for %s', (_label, mcp) => {
      // #given / #when
      const result = buildCIConfigV2({...BASE_INPUTS, opencodeConfig: JSON.stringify({mcp})}, createMockLogger())

      // #then
      expect(result.success).toBe(false)
      expect(unwrapErr(result)).toMatch(/mcp/i)
    })

    it('names the server and field in a shape error', () => {
      // #given / #when
      const result = buildCIConfigV2(
        {...BASE_INPUTS, opencodeConfig: JSON.stringify({mcp: {docs: {type: 'local', command: []}}})},
        createMockLogger(),
      )

      // #then
      expect(unwrapErr(result)).toBe(
        'opencode-config mcp server "docs": local servers need a non-empty command array of strings',
      )
    })

    describe.each(['pull_request', 'issue_comment', 'issues'])('on a credential-withheld %s trigger', eventName => {
      const credential = resolveResponseDelivery(eventName, 'github').credential
      const STATIC_LOCAL = {type: 'local', command: ['node', 'tools/knowledge.mjs']} as const

      const spellings = [
        ['mcp.<name>', (servers: Record<string, unknown>): Record<string, unknown> => servers],
        ['mcp.servers.<name>', (servers: Record<string, unknown>): Record<string, unknown> => ({servers})],
      ] as const

      it('withholds the credential', () => {
        expect(credential).toBe('withhold')
      })

      it.each(spellings)(
        'keeps a static local server and drops a {file:} local and a remote one: %s',
        (_spelling, spell) => {
          // #given
          const mcp = spell({
            knowledge: STATIC_LOCAL,
            viaFile: {type: 'local', command: ['node', '{file:./tool}']},
            wiki: REMOTE,
          })

          // #when
          const {content, logger} = withMcp(mcp, {credential})

          // #then
          expect(content.mcp).toEqual(spell({knowledge: STATIC_LOCAL}))
          const infos = vi.mocked(logger.info).mock.calls.map(call => String(call[0]))
          const warnings = vi.mocked(logger.warning).mock.calls.map(call => String(call[0]))
          expect(infos.filter(text => text.includes('MCP servers kept'))).toHaveLength(1)
          expect(infos.join('\n')).toContain('knowledge')
          expect(warnings.filter(text => text.includes('MCP servers removed'))).toHaveLength(1)
          expect(warnings.join('\n')).toContain('viaFile, wiki')
        },
      )

      it.each(spellings)('removes the mcp key when no server survives: %s', (_spelling, spell) => {
        // #given / #when
        const {content} = withMcp(spell({wiki: REMOTE, viaFile: {type: 'local', command: ['{file:./c}']}}), {
          credential,
        })

        // #then
        expect(content).not.toHaveProperty('mcp')
      })

      it.each(spellings)('fails setup before any filtering for a local server with {env:}: %s', (_spelling, spell) => {
        // #given
        const logger = createMockLogger()
        const mcp = spell({knowledge: STATIC_LOCAL, viaEnv: {type: 'local', command: ['node', '{env:TOOL}']}})

        // #when
        const result = buildCIConfigV2({...BASE_INPUTS, credential, opencodeConfig: JSON.stringify({mcp})}, logger)

        // #then: the whole-config rule fires first, so the static server is not kept either
        expect(result.success).toBe(false)
        expect(unwrapErr(result)).toMatch(/\{env:\} references.*credential-withheld/s)
        expect(logger.info).not.toHaveBeenCalled()
        expect(logger.warning).not.toHaveBeenCalled()
      })

      it('keeps the other operator keys beside a kept server', () => {
        // #given / #when
        const {content} = build({
          credential,
          opencodeConfig: JSON.stringify({mcp: {servers: {docs: STATIC_LOCAL}}, share: 'disabled'}),
        })

        // #then
        expect(content.mcp).toEqual({servers: {docs: STATIC_LOCAL}})
        expect(content.share).toBe('disabled')
      })

      it('removes a block that would not parse, instead of failing setup', () => {
        // #given / #when
        const result = buildCIConfigV2(
          {
            ...BASE_INPUTS,
            credential,
            opencodeConfig: JSON.stringify({mcp: {timeout: {type: '{file:./t}', command: ['node']}}}),
          },
          createMockLogger(),
        )

        // #then
        expect(result.success).toBe(true)
        expect(result.success && result.data.content).not.toHaveProperty('mcp')
      })

      it('removes a top-level key whose name is a file reference, which could resolve to mcp', () => {
        // #given / #when
        const {content} = build({
          credential,
          opencodeConfig: JSON.stringify({'{file:./key}': {docs: STATIC_LOCAL}, share: 'disabled'}),
        })

        // #then
        expect(JSON.stringify(content)).not.toContain('{file:./key}')
        expect(content.share).toBe('disabled')
      })

      it('logs no configured value', () => {
        // #given
        const mcp = {
          docs: {
            type: 'local',
            command: ['node', '/opt/secret-tool.mjs'],
            environment: {SECRET_VALUE: 'env-value-1'},
          },
          authed: {
            type: 'remote',
            url: 'https://mcp.example.com/mcp',
            headers: {Authorization: 'Bearer header-value-2', 'X-Session': '{file:./secret}'},
          },
        }

        // #when
        const {logger} = withMcp(mcp, {credential})

        // #then
        const logged = serializeLoggerCalls(logger)
        for (const value of ['/opt/secret-tool', 'env-value-1', 'header-value-2', './secret', 'Authorization']) {
          expect(logged).not.toContain(value)
        }
        expect(logged).toContain('docs')
      })

      it('leaves the permission rules as they are with a kept server', () => {
        // #given / #when
        const {content} = withMcp({docs: STATIC_LOCAL}, {credential})

        // #then
        expect(permissionsOf(content)).toEqual(permissionsOf(build().content))
      })
    })

    it('keeps a local server and a credentialed remote server on a provisioned trigger', () => {
      // #given
      const mcp = {docs: LOCAL, authed: {...REMOTE, headers: {Authorization: 'Bearer abc'}}}

      // #when
      const {content, logger} = withMcp(mcp, {credential: 'provision'})

      // #then
      expect(content.mcp).toEqual(mcp)
      expect(vi.mocked(logger.warning)).not.toHaveBeenCalled()
    })

    it.each(['issue_comment', 'issues', 'pull_request_review_comment', 'discussion_comment'] as const)(
      'keeps a local server and a credentialed remote server on the %s event when the operator listed it in credential-events',
      eventName => {
        // #given a mention event opted into the credential, and a config the withheld filter would cut
        const credential = resolveResponseDelivery(eventName, 'github', [eventName]).credential
        const mcp = {docs: LOCAL, authed: {...REMOTE, headers: {Authorization: 'Bearer abc'}}}

        // #when
        const {content, logger} = withMcp(mcp, {credential})

        // #then it is provisioned, so the caller's workflow is trusted and nothing is dropped
        expect(credential).toBe('provision')
        expect(content.mcp).toEqual(mcp)
        expect(vi.mocked(logger.warning)).not.toHaveBeenCalled()
      },
    )

    it('leaves the real permission gate passing with servers configured', async () => {
      // #given
      const {content, expectations} = withMcp({docs: LOCAL, wiki: REMOTE})
      const agents = [{id: 'build', permissions: permissionsOf(content)}]

      // #when
      const result = await verifyPermissionRules(
        {listAgents: async () => ({location: {}, data: agents})},
        expectations,
        createMockLogger(),
      )

      // #then
      expect(result.success).toBe(true)
    })
  })
})

function providerOf(content: Readonly<Record<string, unknown>>): Record<string, {options: Record<string, unknown>}> {
  return content.provider as Record<string, {options: Record<string, unknown>}>
}

describe('buildCIConfigV2 proxied providers (isolate-agent key proxy)', () => {
  const PLACEHOLDER = 'placeholder-0123456789abcdefghijklmnopqrstuvwxyz'
  const PROXIED = {
    anthropic: {baseURL: 'http://127.0.0.1:43111/anthropic', apiKey: PLACEHOLDER},
    openai: {baseURL: 'http://127.0.0.1:43111/openai', apiKey: PLACEHOLDER},
  } as const

  it('gives each proxied provider the loopback base URL and the placeholder, and no key file reference', () => {
    // #given two proxied providers
    // #when the config is built
    const {content} = build({proxiedProviders: PROXIED})

    // #then each carries only the loopback URL and the placeholder
    expect(providerOf(content)).toEqual({
      anthropic: {options: PROXIED.anthropic},
      openai: {options: PROXIED.openai},
    })
    expect(JSON.stringify(content)).not.toContain('{file:')
  })

  it('keeps the operator settings that do not bypass the proxy and replaces their base URL and key', () => {
    // #given an operator provider with a timeout, a base URL and a key reference
    const opencodeConfig = JSON.stringify({
      provider: {
        anthropic: {
          npm: '@ai-sdk/anthropic',
          options: {timeout: 600_000, baseURL: 'https://gw.example/v1', apiKey: '{env:ANTHROPIC_API_KEY}'},
        },
      },
    })

    // #when built with that provider proxied
    const {content} = build({opencodeConfig, proxiedProviders: {anthropic: PROXIED.anthropic}})

    // #then the timeout and package stay; the URL and key are the proxy's
    expect(providerOf(content).anthropic).toEqual({
      npm: '@ai-sdk/anthropic',
      options: {timeout: 600_000, baseURL: PROXIED.anthropic.baseURL, apiKey: PLACEHOLDER},
    })
  })

  it('rewrites the V2 providers.<id>.settings spelling too, so no spelling keeps the real upstream', () => {
    // #given an operator config in the V2 shape, plus a provider-level `api` URL
    const opencodeConfig = JSON.stringify({
      providers: {openai: {settings: {baseURL: 'https://gw.example/v1', apiKey: 'x', retries: 2}}},
      provider: {openai: {api: 'https://gw.example/v1'}},
    })

    // #when built
    const {content} = build({opencodeConfig, proxiedProviders: {openai: PROXIED.openai}})

    // #then every spelling points at the proxy
    const v2 = content.providers as Record<string, {settings: Record<string, unknown>}>
    expect(v2.openai?.settings).toEqual({baseURL: PROXIED.openai.baseURL, apiKey: PLACEHOLDER, retries: 2})
    expect(providerOf(content).openai).toEqual({options: PROXIED.openai})
    expect(JSON.stringify(content)).not.toContain('gw.example')
  })

  it('refuses to combine key files with proxied providers', () => {
    const result = buildCIConfigV2(
      {...BASE_INPUTS, proxiedProviders: PROXIED, providerKeyFiles: {anthropic: '/tmp/keys/anthropic.key'}},
      createMockLogger(),
    )
    expect(unwrapErr(result)).toMatch(/key files and proxied providers/)
  })

  it.each([
    ['a remote URL', 'https://gw.example/anthropic'],
    ['a non-loopback host', 'http://10.0.0.5:4000/anthropic'],
    ['another provider prefix', 'http://127.0.0.1:43111/openai'],
    ['no port', 'http://127.0.0.1/anthropic'],
    ['a trailing path', 'http://127.0.0.1:43111/anthropic/v1'],
  ])('refuses a proxied base URL that is %s', (_name, baseURL) => {
    const result = buildCIConfigV2(
      {...BASE_INPUTS, proxiedProviders: {anthropic: {baseURL, apiKey: PLACEHOLDER}}},
      createMockLogger(),
    )
    expect(unwrapErr(result)).toMatch(/anthropic/)
  })

  it('leaves the config as it was when nothing is proxied', () => {
    expect(build({proxiedProviders: {}}).content).toEqual(build().content)
  })
})

describe('prepareOperatorConfigV2', () => {
  const logger = () => createMockLogger()

  it('is an empty operator config when there is no input', () => {
    expect(unwrapOk(prepareOperatorConfigV2({opencodeConfig: null, credential: 'provision'}, logger()))).toEqual({})
  })

  it.each([
    ['text that is not JSON', '{nope', 'opencode-config must be valid JSON'],
    ['JSON that is not an object', '[1]', 'opencode-config must be a JSON object'],
  ])('refuses %s', (_label, opencodeConfig, message) => {
    expect(unwrapErr(prepareOperatorConfigV2({opencodeConfig, credential: 'provision'}, logger()))).toBe(message)
  })

  it('refuses an {env:} reference on a withheld run, and allows it on a provisioned one', () => {
    const opencodeConfig = JSON.stringify({model: '{env:MODEL}'})

    expect(unwrapErr(prepareOperatorConfigV2({opencodeConfig, credential: 'withhold'}, logger()))).toContain('{env:}')
    expect(unwrapOk(prepareOperatorConfigV2({opencodeConfig, credential: 'provision'}, logger()))).toEqual({
      model: '{env:MODEL}',
    })
  })

  it('applies the per-trigger MCP filter and strips operator permissions, as the build does', () => {
    const opencodeConfig = JSON.stringify({
      permission: {bash: 'allow'},
      mcp: {
        docs: {type: 'local', command: ['node']},
        authed: {type: 'remote', url: 'https://a.example/mcp', headers: {A: 'b'}},
      },
    })

    const operator = unwrapOk(prepareOperatorConfigV2({opencodeConfig, credential: 'withhold'}, logger()))

    expect(operator).toEqual({mcp: {docs: {type: 'local', command: ['node']}}})
  })
})

describe('buildCIConfigV2 brokered MCP servers (isolate-agent)', () => {
  const HEADER = 'Bearer ci-config-CANARY-0123456789'
  const LOOPBACK = 'http://127.0.0.1:43111/mcp/s1'
  const CREDENTIALED = {type: 'remote', url: 'https://mcp.example.com/mcp', headers: {Authorization: HEADER}} as const
  const route = (name: string, layout: 'legacy' | 'native' = 'legacy') =>
    ({name, layout, action: 'route', url: LOOPBACK}) as const

  it('rewrites a planned entry to its loopback route with no headers and `oauth: false`', () => {
    // #given a credentialed remote and its plan
    // #when the config is built
    const {content} = build({
      opencodeConfig: JSON.stringify({mcp: {authed: CREDENTIALED}}),
      brokeredMcp: {servers: [route('authed')]},
    })

    // #then the entry the sandbox reads has no credential anywhere
    expect(content.mcp).toEqual({authed: {type: 'remote', url: LOOPBACK, oauth: false}})
    expect(JSON.stringify(content)).not.toContain(HEADER)
  })

  it('rewrites the native layout, and does so in the traced and the untraced config alike', () => {
    const inputs = {
      opencodeConfig: JSON.stringify({mcp: {servers: {authed: CREDENTIALED}}}),
      brokeredMcp: {servers: [route('authed', 'native')]},
    }

    const untraced = build({...inputs, tracing: false}).content
    const traced = build({...inputs, tracing: true}).content

    for (const content of [untraced, traced]) {
      expect(content.mcp).toEqual({servers: {authed: {type: 'remote', url: LOOPBACK, oauth: false}}})
      expect(JSON.stringify(content)).not.toContain(HEADER)
    }
  })

  it('composes with the provider rewrite', () => {
    const {content} = build({
      opencodeConfig: JSON.stringify({mcp: {authed: CREDENTIALED}}),
      brokeredMcp: {servers: [route('authed')]},
      proxiedProviders: {openai: {baseURL: 'http://127.0.0.1:43111/openai', apiKey: 'placeholder-0123456789abcdefgh'}},
    })

    expect(content.mcp).toEqual({authed: {type: 'remote', url: LOOPBACK, oauth: false}})
    expect(providerOf(content).openai?.options.baseURL).toBe('http://127.0.0.1:43111/openai')
  })

  it('strips the headers of a disabled entry that the plan marks as stripped', () => {
    const {content} = build({
      opencodeConfig: JSON.stringify({mcp: {off: {...CREDENTIALED, enabled: false}}}),
      brokeredMcp: {servers: [{name: 'off', layout: 'legacy', action: 'strip'}]},
    })

    expect(content.mcp).toEqual({off: {type: 'remote', url: 'https://mcp.example.com/mcp', enabled: false}})
  })

  it('leaves the entry as written when the run is not brokered', () => {
    const {content} = build({opencodeConfig: JSON.stringify({mcp: {authed: CREDENTIALED}})})

    expect(content.mcp).toEqual({authed: CREDENTIALED})
  })

  it('fails the build, quoting nothing, when a credentialed entry is not in the plan', () => {
    const result = buildCIConfigV2(
      {
        ...BASE_INPUTS,
        opencodeConfig: JSON.stringify({mcp: {authed: CREDENTIALED}}),
        brokeredMcp: {servers: []},
      },
      createMockLogger(),
    )

    const message = unwrapErr(result)
    expect(message).toContain('"authed"')
    expect(message).not.toContain(HEADER)
  })

  it('fails the build when a planned entry is missing from the config', () => {
    const result = buildCIConfigV2(
      {
        ...BASE_INPUTS,
        opencodeConfig: JSON.stringify({mcp: {other: CREDENTIALED}}),
        brokeredMcp: {servers: [route('authed')]},
      },
      createMockLogger(),
    )

    expect(unwrapErr(result)).toContain('"authed"')
  })

  it('drops a credentialed remote on a withheld run with no error, and a plan with no servers is satisfied', () => {
    const result = buildCIConfigV2(
      {
        ...BASE_INPUTS,
        credential: 'withhold',
        opencodeConfig: JSON.stringify({mcp: {authed: CREDENTIALED}}),
        brokeredMcp: {servers: []},
      },
      createMockLogger(),
    )

    expect(result.success).toBe(true)
    expect(result.success && result.data.content).not.toHaveProperty('mcp')
  })

  it('fails on a withheld run whose kept static local server carries headers', () => {
    const result = buildCIConfigV2(
      {
        ...BASE_INPUTS,
        credential: 'withhold',
        opencodeConfig: JSON.stringify({mcp: {docs: {type: 'local', command: ['node'], headers: {A: HEADER}}}}),
        brokeredMcp: {servers: []},
      },
      createMockLogger(),
    )

    const message = unwrapErr(result)
    expect(message).toContain('isolate-agent')
    expect(message).not.toContain(HEADER)
  })
})
