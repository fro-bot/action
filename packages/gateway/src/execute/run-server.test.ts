import type {Result} from '@fro-bot/runtime'
import type {GatewayLogger} from '../discord/client.js'
import type {StartOpencodeError, StopOpencodeError, StoppedServer} from '../workspace-api/types.js'

import {err, ok} from '@fro-bot/runtime'
import {describe, expect, it, vi} from 'vitest'

import {createRunServer} from './run-server.js'

type StartAnswer = Result<void, StartOpencodeError>
type StopAnswer = Result<StoppedServer, StopOpencodeError>

function makeLogger(): GatewayLogger {
  return {debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn()}
}

function makeServer(
  options: {
    readonly starts?: readonly StartAnswer[]
    readonly stops?: Readonly<Record<string, StopAnswer>>
    readonly owned?: readonly string[]
  } = {},
) {
  const starts = [...(options.starts ?? [])]
  const calls: string[] = []
  const start = vi.fn(async ({runId}: {readonly runId: string}): Promise<StartAnswer> => {
    calls.push(`start ${runId}`)
    return starts.shift() ?? ok(undefined)
  })
  const stop = vi.fn(async (runId: string): Promise<StopAnswer> => {
    calls.push(`stop ${runId}`)
    return options.stops?.[runId] ?? ok('stopped')
  })
  const server = createRunServer({
    calls: {start, stop},
    owner: 'acme',
    repo: 'widget',
    runId: 'run-1',
    isRunOwned: runId => (options.owned ?? []).includes(runId),
    logger: makeLogger(),
  })
  return {server, start, stop, calls}
}

const signal = (): AbortSignal => new AbortController().signal

const busy = (runId: string): StartAnswer => err({kind: 'repository-busy', runId})

/** A server whose start answers only when the test says so, and whose stop can be held open. */
function makePending(stopAnswer: StopAnswer = ok('none')) {
  const start = Promise.withResolvers<StartAnswer>()
  const stopped = Promise.withResolvers<undefined>()
  const stop = vi.fn(async (): Promise<StopAnswer> => {
    await stopped.promise
    return stopAnswer
  })
  const server = createRunServer({
    calls: {start: async () => start.promise, stop},
    owner: 'acme',
    repo: 'widget',
    runId: 'run-1',
    isRunOwned: () => false,
    logger: makeLogger(),
  })
  const controller = new AbortController()
  let answer: unknown
  const starting = server.start(controller.signal).then(result => {
    answer = result
    return result
  })
  return {
    server,
    stop,
    start,
    controller,
    starting,
    answered: () => answer,
    settleStop: () => stopped.resolve(undefined),
  }
}

describe('createRunServer', () => {
  it('starts the run’s server and confirms it stopped', async () => {
    // #given
    const {server, start, calls} = makeServer()

    // #when
    const started = await server.start(signal())
    const stopped = await server.stop()

    // #then
    expect(started.success).toBe(true)
    expect(start).toHaveBeenCalledWith({owner: 'acme', repo: 'widget', runId: 'run-1'})
    expect(stopped).toEqual({confirmed: true, exited: false, restarting: false})
    expect(calls).toEqual(['start run-1', 'stop run-1'])
  })

  it('needs no stop when no start was sent', async () => {
    // #given
    const {server, calls} = makeServer()

    // #when
    const stopped = await server.stop()

    // #then
    expect(stopped).toEqual({confirmed: true, exited: false, restarting: false})
    expect(calls).toEqual([])
  })

  it('reports that the run’s own server had died', async () => {
    // #given
    const {server} = makeServer({stops: {'run-1': ok('exited')}})
    await server.start(signal())

    // #when / #then
    await expect(server.stop()).resolves.toEqual({confirmed: true, exited: true, restarting: false})
  })

  it.each([
    ['exit-unconfirmed', {kind: 'exit-unconfirmed'}],
    ['unreachable', {kind: 'network-error'}],
  ] as const)('stays unconfirmed (%s) until a later stop confirms', async (_name, error) => {
    // #given
    const stops: Record<string, StopAnswer> = {'run-1': err(error)}
    const {server} = makeServer({stops})
    await server.start(signal())

    // #when / #then
    await expect(server.stop()).resolves.toMatchObject({confirmed: false})
    stops['run-1'] = ok('none')
    await expect(server.stop()).resolves.toMatchObject({confirmed: true})
  })

  it.each([{kind: 'start-refused', code: 'credential-missing'}, {kind: 'timeout'}, {kind: 'network-error'}] as const)(
    'sends a stop after a failed start (%o)',
    async failure => {
      // #given
      const {server, calls} = makeServer({starts: [err(failure)]})

      // #when
      const started = await server.start(signal())
      await server.stop()

      // #then
      expect(started).toEqual(err(failure))
      expect(calls).toEqual(['start run-1', 'stop run-1'])
    },
  )

  it('stops a leftover server that holds the repository, then starts once more', async () => {
    // #given
    const {server, calls} = makeServer({starts: [busy('run-0')]})

    // #when
    const started = await server.start(signal())
    await server.stop()

    // #then the leftover is stopped before the second start
    expect(started.success).toBe(true)
    expect(calls).toEqual(['start run-1', 'stop run-0', 'start run-1', 'stop run-1'])
  })

  it('never stops a leftover this process owns', async () => {
    // #given
    const {server, calls} = makeServer({starts: [busy('run-live'), busy('run-live')], owned: ['run-live']})

    // #when
    const started = await server.start(signal())
    await server.stop()

    // #then
    expect(started).toEqual(busy('run-live'))
    expect(calls).not.toContain('stop run-live')
  })

  it('fails on a second refusal and stops the server it named', async () => {
    // #given
    const {server, calls} = makeServer({starts: [busy('run-0'), busy('run-9')]})

    // #when
    const started = await server.start(signal())
    const stopped = await server.stop()

    // #then
    expect(started).toEqual(busy('run-9'))
    expect(calls).toContain('stop run-9')
    expect(stopped.confirmed).toBe(true)
  })

  it('stays unconfirmed while a leftover server cannot be stopped', async () => {
    // #given
    const {server} = makeServer({
      starts: [busy('run-0'), busy('run-0')],
      stops: {'run-0': err({kind: 'exit-unconfirmed'})},
    })

    // #when
    await server.start(signal())

    // #then the lock must not be released over a server that may still run
    await expect(server.stop()).resolves.toMatchObject({confirmed: false})
  })

  it('reports an unconfirmed exit when the leftover server cannot be stopped', async () => {
    // #given the workspace keeps answering busy for a repository whose old server will not die
    const {server} = makeServer({
      starts: [busy('run-0'), busy('run-0')],
      stops: {'run-0': err({kind: 'exit-unconfirmed'})},
    })

    // #when / #then only a container restart helps, so that is what the run is told
    await expect(server.start(signal())).resolves.toEqual(err({kind: 'start-refused', code: 'exit-unconfirmed'}))
  })

  it.each([400, 401, 413])('needs no stop after a %i: the workspace processed nothing', async status => {
    // #given
    const {server, calls} = makeServer({starts: [err({kind: 'http-error', status})]})

    // #when
    await server.start(signal())

    // #then
    await expect(server.stop()).resolves.toMatchObject({confirmed: true})
    expect(calls).toEqual(['start run-1'])
  })

  it('never reads a stop call that throws as confirmed', async () => {
    // #given
    const server = createRunServer({
      calls: {
        start: async () => ok(undefined),
        stop: async () => {
          throw new Error('boom')
        },
      },
      owner: 'acme',
      repo: 'widget',
      runId: 'run-1',
      isRunOwned: () => false,
      logger: makeLogger(),
    })
    await server.start(signal())

    // #when / #then
    await expect(server.stop()).resolves.toMatchObject({confirmed: false})
  })

  it('sends nothing for a run that is already cancelled', async () => {
    // #given
    const {server, calls} = makeServer()

    // #when
    const started = await server.start(AbortSignal.abort())

    // #then
    expect(started).toEqual(err({kind: 'cancelled'}))
    expect(calls).toEqual([])
  })

  describe('a workspace that is shutting down', () => {
    it('takes a shutting-down start refusal as no server: nothing left to stop', async () => {
      // #given
      const {server, stop} = makeServer({starts: [err({kind: 'start-refused', code: 'shutting-down'})]})
      await server.start(signal())

      // #when
      const stopped = await server.stop()

      // #then
      expect(stopped).toEqual({confirmed: true, exited: false, restarting: true})
      expect(stop).not.toHaveBeenCalled()
    })

    it.each<StopAnswer>([ok('shutting-down'), err({kind: 'exit-unconfirmed', shuttingDown: true})])(
      'reports it from a stop answer (%o)',
      async answer => {
        // #given
        const {server} = makeServer({stops: {'run-1': answer}})
        await server.start(signal())

        // #when / #then
        await expect(server.stop()).resolves.toMatchObject({restarting: true, confirmed: answer.success})
      },
    )

    it('is not reported by an ordinary stop', async () => {
      const {server} = makeServer({stops: {'run-1': ok('exited')}})
      await server.start(signal())

      await expect(server.stop()).resolves.toEqual({confirmed: true, exited: true, restarting: false})
    })
  })

  describe('cancelled while the start is in progress', () => {
    it('returns cancelled once its stop has answered, without waiting for the start', async () => {
      // #given a start that never answers
      const pending = makePending()

      // #when
      pending.controller.abort()
      await new Promise(resolve => setTimeout(resolve, 10))

      // #then not before the stop has answered
      expect(pending.stop).toHaveBeenCalledExactlyOnceWith('run-1')
      expect(pending.answered()).toBeUndefined()

      // #when
      pending.settleStop()

      // #then the confirmed stop is the run's last word: nothing more to stop
      await expect(pending.starting).resolves.toEqual(err({kind: 'cancelled'}))
      await expect(pending.server.stop()).resolves.toMatchObject({confirmed: true})
      expect(pending.stop).toHaveBeenCalledOnce()
    })

    it('stays unconfirmed when that stop is not confirmed', async () => {
      // #given
      const pending = makePending(err({kind: 'exit-unconfirmed'}))
      pending.settleStop()

      // #when
      pending.controller.abort()

      // #then
      await expect(pending.starting).resolves.toEqual(err({kind: 'cancelled'}))
      await expect(pending.server.stop()).resolves.toMatchObject({confirmed: false})
    })

    it('ignores whatever the abandoned start answers later, a rejection included', async () => {
      // #given a run cancelled during its start
      const pending = makePending()
      pending.settleStop()
      pending.controller.abort()
      await pending.starting

      // #when the call fails afterwards (vitest fails the run on an unhandled rejection)
      pending.start.reject(new Error('socket closed'))
      await new Promise(resolve => setTimeout(resolve, 10))

      // #then
      await expect(pending.server.stop()).resolves.toMatchObject({confirmed: true})
    })
  })
})
