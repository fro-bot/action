import {beforeEach, describe, expect, it, vi} from 'vitest'
import {
  makeBinding,
  makeDeps,
  makeMessage,
  makeStartOpencodeFn,
  makeUpdateFn,
  mockRunOpenCodeCoreV2,
  setupHappyPath,
} from './test-helpers.js'

// ---------------------------------------------------------------------------
// The run's sessions and its server must use the canonical checkout: both derive from `canonicalWorkspaceTarget`,
// never from the stored binding path, which the proxy would refuse.
// ---------------------------------------------------------------------------

describe('session directory', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it.each([
    ['stale stored path', {workspacePath: '/old/stale/path'}],
    ['mixed-case owner/repo and stale path', {owner: 'Acme', repo: 'Widget', workspacePath: '/old/stale/path'}],
  ])('is the canonical checkout the server was started for (%s)', async (_label, overrides) => {
    // #given — a binding whose stored path and/or casing differ from the canonical checkout
    const {runMention} = await import('./run.js')
    setupHappyPath()
    const startOpencode = makeStartOpencodeFn()
    const deps = makeDeps({startOpencode, update: makeUpdateFn('ready')})

    // #when
    await runMention(makeMessage(), {...makeBinding(), ...overrides}, deps)

    // #then — one canonical target for both, never the stored path
    expect(startOpencode).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({owner: 'acme', repo: 'widget'}))
    const sessionDirectory = (mockRunOpenCodeCoreV2.mock.calls[0]?.[0] as {directory: string}).directory
    expect(sessionDirectory).toBe('/workspace/repos/acme/widget')
  })
})
