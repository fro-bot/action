import type {Result} from '@fro-bot/runtime'
import type {GatewayLogger} from '../discord/client.js'
import type {StopOpencodeError, StoppedServer} from '../workspace-api/types.js'

import {err, ok} from '@fro-bot/runtime'
import {describe, expect, it, vi} from 'vitest'
import {createRepoQuiescenceChecker, resolveRepoDirectory} from './repo-quiescence.js'

function makeLogger(): GatewayLogger {
  return {debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn()}
}

function makeChecker(
  answer: Result<StoppedServer, StopOpencodeError> | Promise<never> = ok('none'),
  owned: readonly string[] = [],
) {
  const stopServer = vi.fn(async (_runId: string) => answer)
  const check = createRepoQuiescenceChecker({
    stopServer,
    isRunOwned: runId => owned.includes(runId),
    logger: makeLogger(),
    now: () => new Date('2026-01-01T00:00:00.000Z'),
  })
  return {check, stopServer}
}

const context = (runId: string, repo = 'acme/widget') => ({
  repo,
  holder: {run_id: runId},
  signal: new AbortController().signal,
})

describe('createRepoQuiescenceChecker', () => {
  it.each(['stopped', 'exited', 'none'] as const)('is clear once the recorded run’s server is %s', async server => {
    // #given
    const {check, stopServer} = makeChecker(ok(server))

    // #when
    const result = await check(context('run-old'))

    // #then it stopped exactly the run the record names
    expect(stopServer).toHaveBeenCalledExactlyOnceWith('run-old')
    expect(result).toEqual({
      kind: 'clear',
      source: 'workspace-server-stop',
      directory: '/workspace/repos/acme/widget',
      checkedAt: '2026-01-01T00:00:00.000Z',
    })
  })

  it('never stops a run this process still owns: it is busy', async () => {
    // #given
    const {check, stopServer} = makeChecker(ok('stopped'), ['run-live'])

    // #when
    const result = await check(context('run-live'))

    // #then
    expect(stopServer).not.toHaveBeenCalled()
    expect(result).toMatchObject({kind: 'busy', sessionIds: []})
  })

  it.each([
    ['exit-unconfirmed', {kind: 'exit-unconfirmed'}],
    ['stop-request-failed', {kind: 'network-error'}],
    ['stop-request-failed', {kind: 'timeout'}],
    ['stop-request-failed', {kind: 'http-error', status: 404}],
  ] as const)('is unknown (%s), never clear, when the stop is not confirmed', async (reason, error) => {
    // #given
    const {check} = makeChecker(err(error))

    // #when
    const result = await check(context('run-old'))

    // #then
    expect(result).toMatchObject({kind: 'unknown', reason})
  })

  it('is unknown when the caller gives up before the stop answers', async () => {
    // #given
    const {check} = makeChecker(new Promise<never>(() => undefined))
    const controller = new AbortController()

    // #when
    const pending = check({repo: 'acme/widget', holder: {run_id: 'run-old'}, signal: controller.signal})
    controller.abort()

    // #then
    await expect(pending).resolves.toMatchObject({kind: 'unknown', reason: 'stop-request-aborted'})
  })

  it('stops nothing for a repo slug that names no workspace directory', async () => {
    // #given
    const {check, stopServer} = makeChecker()

    // #when
    const result = await check(context('run-old', 'not-a-slug'))

    // #then
    expect(result).toMatchObject({kind: 'unknown', reason: 'invalid-repo'})
    expect(stopServer).not.toHaveBeenCalled()
  })
})

describe('resolveRepoDirectory', () => {
  it('resolves to the canonical lowercased workspace directory', () => {
    // #given / #when / #then
    expect(resolveRepoDirectory('Acme/Widget')).toBe('/workspace/repos/acme/widget')
  })

  it('resolves a padded repo through the slug contract to the same directory', () => {
    // #given the slug parser trims, as it does everywhere else
    // #when / #then
    expect(resolveRepoDirectory('  Acme/Widget ')).toBe('/workspace/repos/acme/widget')
  })

  it.each([['not-a-slug'], ['acme/'], ['/widget'], ['a/b/c'], ['acme/wid get'], ['\u212Aacme/widget']])(
    'is null for %j, which names no workspace directory',
    repo => {
      // #given / #when / #then
      expect(resolveRepoDirectory(repo)).toBeNull()
    },
  )
})
