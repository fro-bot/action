import type {SpanExporter, SpanExporterOptions} from '@fro-bot/runtime/tracing/exporter'

import {afterEach, describe, expect, it, vi} from 'vitest'

import {startOtlpSink, type OtlpSink} from '../../../runtime/src/tracing/otlp-sink.testing.js'
import {scrubbedBrand} from './content.js'
import {acquireSpanExporter} from './transport.js'

type Span = Parameters<SpanExporter['export']>[0]
const span = {} as Span

interface Fake extends SpanExporter {
  readonly exported: Span[]
  readonly close: ReturnType<typeof vi.fn<SpanExporter['close']>>
}

function fakeExporter(close?: SpanExporter['close']): Fake {
  const exported: Span[] = []
  return {
    exported,
    export: s => {
      exported.push(s)
    },
    counts: () => ({exported: exported.length, dropped: 0}),
    drop: () => {},
    close: vi.fn<SpanExporter['close']>(close ?? (async () => ({exported: exported.length, dropped: 0}))),
  }
}

let nextEndpoint = 0
const options = (overrides: Partial<SpanExporterOptions> = {}): SpanExporterOptions => ({
  url: `http://127.0.0.1:${4000 + nextEndpoint}/v1/traces`,
  serviceName: 'test',
  headers: {},
  reportCounts: false,
  ...overrides,
})

describe('acquireSpanExporter', () => {
  // Each test uses its own endpoint, and releases what it took, so the process-global registry starts empty.
  const base = (): SpanExporterOptions => options()
  afterEach(() => {
    nextEndpoint += 1
  })

  it('gives two acquires with the same key one exporter, and closes it once, on the last release', async () => {
    // #given two activations with the same transport
    const key = base()
    const made: Fake[] = []
    const create = (): SpanExporter => {
      const fake = fakeExporter()
      made.push(fake)
      return fake
    }

    // #when both acquire, both export, and they release one after the other
    const [first, second] = await Promise.all([acquireSpanExporter(key, create), acquireSpanExporter(key, create)])
    first.export(span)
    second.export(span)
    expect(await first.close(100)).toMatchObject({final: false})

    // #then one exporter served both, and it stayed open for the second
    expect(made).toHaveLength(1)
    expect(made[0]?.exported).toHaveLength(2)
    expect(made[0]?.close).not.toHaveBeenCalled()
    second.export(span)
    expect(made[0]?.exported).toHaveLength(3)

    // #and the last release closes it, once, with that release's bound
    expect(await second.close(250)).toMatchObject({final: true})
    expect(made[0]?.close).toHaveBeenCalledTimes(1)
    expect(made[0]?.close).toHaveBeenCalledWith(250)
  })

  it('does not share between different endpoints, credentials, count reporting (Action versus local) or resource attributes', async () => {
    // #given transports that differ in one thing each
    const key = base()
    const variants = [
      key,
      {...key, url: `${key.url}/other`},
      {...key, headers: {authorization: 'Bearer one'}},
      {...key, headers: {authorization: 'Bearer two'}},
      {...key, reportCounts: true},
      {...key, resourceAttributes: {'service.version': '1.0.0'}},
      {...key, serviceName: 'other'},
    ]
    const made: Fake[] = []
    const create = (): SpanExporter => {
      const fake = fakeExporter()
      made.push(fake)
      return fake
    }

    // #when each is acquired
    const leases = await Promise.all(variants.map(async variant => acquireSpanExporter(variant, create)))

    // #then every one has its own exporter
    expect(made).toHaveLength(variants.length)

    // #and releasing one closes only its own
    await leases[0]?.close(100)
    expect(made.filter(fake => fake.close.mock.calls.length > 0)).toHaveLength(1)
    await Promise.all(leases.slice(1).map(async lease => lease.close(100)))
    expect(made.every(fake => fake.close.mock.calls.length === 1)).toBe(true)
  })

  it('keeps the credential out of the registry', async () => {
    // #given a transport with a credential
    const secret = 'Bearer s3cret-credential-value'
    const lease = await acquireSpanExporter(options({headers: {authorization: secret}}), () => fakeExporter())

    // #when the process-global registry is inspected
    const entries = (globalThis as Record<symbol, unknown>)[Symbol.for('@fro.bot/opencode-plugin/transport')]

    // #then no key carries it
    expect(entries).toBeInstanceOf(Map)
    for (const key of (entries as Map<string, unknown>).keys()) expect(key).not.toContain('s3cret')
    await lease.close(100)
  })

  it('does not remember a failed init, so the next acquire retries', async () => {
    // #given a first attempt that fails (once synchronously, once asynchronously) and then works
    const key = base()
    const working = fakeExporter()
    const create = vi
      .fn<(o: SpanExporterOptions) => SpanExporter | Promise<SpanExporter>>()
      .mockImplementationOnce(() => {
        throw new Error('boom')
      })
      .mockImplementationOnce(async () => Promise.reject(new Error('later')))
      .mockImplementation(() => working)

    // #when acquiring
    await expect(acquireSpanExporter(key, create)).rejects.toThrow('boom')
    await expect(acquireSpanExporter(key, create)).rejects.toThrow('later')
    const lease = await acquireSpanExporter(key, create)

    // #then the third attempt created a working one, not a cached failure
    expect(create).toHaveBeenCalledTimes(3)
    lease.export(span)
    expect(working.exported).toHaveLength(1)
    await lease.close(100)
    expect(working.close).toHaveBeenCalledTimes(1)
  })

  it('shares one in-flight init between concurrent acquires, and fails both when it fails', async () => {
    // #given an init that is still pending when the second acquire arrives
    const key = base()
    let fail: (error: Error) => void = () => {}
    const create = vi.fn<(o: SpanExporterOptions) => Promise<SpanExporter>>(
      async () =>
        new Promise<SpanExporter>((_resolve, reject) => {
          fail = reject
        }),
    )
    const first = acquireSpanExporter(key, create)
    const second = acquireSpanExporter(key, create)
    const outcomes = Promise.allSettled([first, second])
    await vi.waitFor(() => {
      expect(create).toHaveBeenCalledTimes(1)
    })

    // #when it fails
    fail(new Error('init failed'))

    // #then both see the failure from the one attempt, and a later acquire starts a new one
    expect((await outcomes).map(outcome => outcome.status)).toEqual(['rejected', 'rejected'])
    expect(create).toHaveBeenCalledTimes(1)
    const retry = await acquireSpanExporter(key, () => fakeExporter())
    await retry.close(100)
  })

  it('gives an acquire that races the final release a live exporter, not the closing one', async () => {
    // #given a lease whose exporter takes a while to close
    const key = base()
    let finishClose: () => void = () => {}
    const closing = fakeExporter(
      async () =>
        new Promise(resolve => {
          finishClose = () => {
            resolve({exported: 0, dropped: 0})
          }
        }),
    )
    const replacement = fakeExporter()
    const exporters = [closing, replacement]
    const create = vi.fn(() => exporters.shift() ?? fakeExporter())
    const lease = await acquireSpanExporter(key, create)

    // #when the final release starts and a new acquire arrives before the close has finished
    const release = lease.close(100)
    let acquired: SpanExporter | undefined
    const racing = acquireSpanExporter(key, create).then(exporter => {
      acquired = exporter
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(acquired).toBeUndefined()
    finishClose()
    await release
    await racing

    // #then it got a fresh exporter, which the finished close did not touch
    expect(create).toHaveBeenCalledTimes(2)
    acquired?.export(span)
    expect(replacement.exported).toHaveLength(1)
    expect(closing.exported).toHaveLength(0)
    expect(replacement.close).not.toHaveBeenCalled()
    await acquired?.close(100)
    expect(replacement.close).toHaveBeenCalledTimes(1)
    expect(closing.close).toHaveBeenCalledTimes(1)
  })

  it('makes a double release harmless: it never closes a sibling’s exporter and a released lease exports nothing', async () => {
    // #given two leases
    const key = base()
    const fake = fakeExporter()
    const first = await acquireSpanExporter(key, () => fake)
    const second = await acquireSpanExporter(key, () => fake)

    // #when the first releases twice
    await first.close(100)
    await first.close(100)

    // #then the second still holds a live exporter
    expect(fake.close).not.toHaveBeenCalled()
    second.export(span)
    expect(fake.exported).toHaveLength(1)

    // #and a released lease no longer feeds it
    first.export(span)
    first.drop(3)
    expect(fake.exported).toHaveLength(1)

    // #and the second release closes it once, however often it is repeated
    await second.close(100)
    await second.close(100)
    expect(fake.close).toHaveBeenCalledTimes(1)
  })
})

describe('acquireSpanExporter with the real exporter and a loopback collector', () => {
  const sinks: OtlpSink[] = []
  afterEach(async () => {
    await Promise.all(sinks.splice(0).map(async sink => sink.stop()))
  })

  let counter = 0
  /** A span the way `scrubSpan` makes one: the brand is the runtime module's own, forged here as its tests do. */
  const span = (): Span => {
    counter += 1
    return {
      [scrubbedBrand]: true,
      traceId: 'a'.repeat(32),
      spanId: counter.toString(16).padStart(16, '0'),
      parentSpanId: undefined,
      name: 'execute_tool read',
      kind: 'internal',
      startMs: 1_700_000_000_000,
      endMs: 1_700_000_000_250,
      attributes: {},
      status: {code: 'unset'},
      events: [],
    }
  }

  it('hands a new activation the paused exporter, so one queue and one pause cover them all', async () => {
    // #given a collector that is down, and an exporter that pauses after one failed batch
    let status = 503
    const sink = await startOtlpSink({respond: () => ({status})})
    sinks.push(sink)
    const onPaused = vi.fn()
    const onResumed = vi.fn()
    const transport: SpanExporterOptions = {
      url: sink.url,
      serviceName: 'test',
      headers: {},
      reportCounts: false,
      limits: {
        batchIntervalMs: 15,
        requestTimeoutMs: 400,
        maxConsecutiveFailures: 1,
        retryPauseMs: 300,
        maxRetryPauseMs: 300,
      },
      onPaused,
      onResumed,
    }
    const original = await acquireSpanExporter(transport)
    original.export(span())
    await vi.waitFor(() => {
      expect(onPaused).toHaveBeenCalledTimes(1)
    })

    // #when another activation acquires during the pause, the first one leaves, and the collector recovers
    const second = await acquireSpanExporter(transport)
    second.export(span())
    expect(await original.close(1_000)).toMatchObject({final: false})
    expect(sink.requests).toHaveLength(1)
    status = 200

    // #then both spans arrive through the one exporter once the pause ends
    await vi.waitFor(
      () => {
        expect(second.counts()).toEqual({exported: 2, dropped: 0})
      },
      {timeout: 3_000},
    )
    expect(onPaused).toHaveBeenCalledTimes(1)
    expect(onResumed).toHaveBeenCalledTimes(1)
    expect(await second.close(1_000)).toMatchObject({final: true, exported: 2})
  })

  it.each([
    ['a collector that is down (503)', {status: 503}],
    ['a collector that refuses (401)', {status: 401}],
    ['a request that cannot be cancelled', {status: 200, trickle: true}],
  ])(
    'delivers for all four original leases after three failed batches: %s',
    async (label, failure) => {
      // #given four activations on one transport
      let failing = true
      const sink = await startOtlpSink({respond: () => (failing ? failure : {status: 200})})
      sinks.push(sink)
      const onPaused = vi.fn()
      const transport: SpanExporterOptions = {
        url: sink.url,
        serviceName: label,
        headers: {},
        reportCounts: false,
        limits: {
          batchIntervalMs: 15,
          requestTimeoutMs: 400,
          maxConsecutiveFailures: 3,
          retryPauseMs: 200,
          maxRetryPauseMs: 200,
          maxBatchSpans: 1,
        },
        onPaused,
        ...('trickle' in failure ? {testing: {ignoreAgentDestroy: true}} : {}),
      }
      const leases = await Promise.all([1, 2, 3, 4].map(async () => acquireSpanExporter(transport)))

      // #when three batches fail, and then the collector recovers
      for (let index = 0; index < 3; index += 1) leases[0]?.export(span())
      await vi.waitFor(() => expect(onPaused).toHaveBeenCalledTimes(1), {timeout: 15_000, interval: 25})
      failing = false
      const before = sink.requests.length
      const sent = leases.map(lease => {
        const item = span()
        lease.export(item)
        return item.spanId
      })

      // #then each of the four original leases delivers, with no new acquire
      const delivered = (): string =>
        sink.requests
          .slice(before)
          .map(request => request.text)
          .join('')
      await vi.waitFor(() => expect(sent.filter(id => !delivered().includes(id))).toEqual([]), {
        timeout: 5_000,
        interval: 25,
      })
      for (const lease of leases) await lease.close(1_000)
    },
    30_000,
  )
})
