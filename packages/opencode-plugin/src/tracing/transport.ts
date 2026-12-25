/**
 * One span exporter per compatible transport, shared by every tracing activation in the process.
 *
 * A single OpenCode V2 server activates a global plugin once per location, and during a reload two activations overlap. Each
 * one still builds its own pipeline, observers, scrubber and consent decision; only the exporter (the queue, the batch loop
 * and the connection to the collector) is shared. Spans reach the exporter already scrubbed, so redaction stays per
 * activation and is not part of the key.
 *
 * Sharing is a reference-counted lease on a process-global registry, keyed by what makes two exporters interchangeable: the
 * endpoint, the credential (as a hash), the protocol, the resource attributes, the service name and whether the running
 * counts are reported. The last release closes the exporter within the caller's bound; an acquire that arrives while that
 * close is running waits for it and starts a fresh exporter, so a borrower never holds a closed one. There is no leader:
 * every activation gets its own lease and any of them may release first.
 */

import type {SpanCounts, SpanExporter, SpanExporterOptions} from '@fro-bot/runtime/tracing/exporter'

import {createHash} from 'node:crypto'

import {createSpanExporter} from '@fro-bot/runtime/tracing/exporter'

/** Process-global, so two copies of this bundle (a reload, a second plugin entry) lease from the same registry. */
const REGISTRY = Symbol.for('@fro.bot/opencode-plugin/transport')

interface Entry {
  readonly exporter: Promise<SpanExporter>
  refs: number
  /** Set from the moment the last lease is released until the exporter is closed and the entry removed. */
  closing: Promise<void> | undefined
}

/** What a lease's `close` resolves with: the exporter's counts, and whether this release closed it (the last one) or not. */
export type LeaseCounts = SpanCounts & {readonly final: boolean}

/** An activation's view of the shared exporter. */
export interface SpanLease extends SpanExporter {
  readonly close: (boundMs: number) => Promise<LeaseCounts>
}

type Registry = Map<string, Entry>

function registry(): Registry {
  const holder = globalThis as typeof globalThis & {[REGISTRY]?: Registry}
  const existing = holder[REGISTRY]
  if (existing !== undefined) return existing
  const created: Registry = new Map()
  holder[REGISTRY] = created
  return created
}

const sortedEntries = (record: Readonly<Record<string, string>> | undefined): [string, string][] =>
  Object.entries(record ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))

/**
 * The compatibility key. Hashed whole, so the credential never appears in it, in the registry or in a log line. Action mode
 * reports counts and local mode does not, so the two never share; two credentials hash apart.
 */
function transportKey(options: SpanExporterOptions): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        'otlp-http-json',
        options.url,
        options.serviceName,
        options.reportCounts,
        sortedEntries(options.resourceAttributes),
        sortedEntries(options.headers),
        options.limits ?? null,
      ]),
    )
    .digest('hex')
}

/**
 * Leases the exporter for `options`, creating it if no live one is compatible. The returned exporter is this activation's
 * view: `close` releases the lease (once; a second call returns the first result) and only the last release closes the
 * shared exporter. Rejects if creating it fails; the failure is not remembered, so the next acquire tries again.
 *
 * A lease holds its exporter for as long as its activation lives, so the exporter is never replaced under it and never
 * retired for failing: one that is failing pauses and resumes by itself (see the runtime's exporter), for every lease at once.
 */
export async function acquireSpanExporter(
  options: SpanExporterOptions,
  create: (options: SpanExporterOptions) => SpanExporter | Promise<SpanExporter> = createSpanExporter,
): Promise<SpanLease> {
  const id = transportKey(options)
  const entries = registry()

  let entry = entries.get(id)
  // An exporter that is closing is not borrowable: wait for it to be gone, then take whatever is there or make a new one.
  while (entry?.closing !== undefined) {
    await entry.closing
    entry = entries.get(id)
  }
  if (entry === undefined) {
    const exporter = Promise.resolve().then(async () => create(options))
    const created: Entry = {exporter, refs: 0, closing: undefined}
    entries.set(id, created)
    // Registered before any caller awaits `exporter`, so the failed generation is gone by the time a caller sees the error.
    exporter.catch(() => {
      if (entries.get(id) === created) entries.delete(id)
    })
    entry = created
  }
  // No await since the check above: a release cannot slip in between "is it live" and "count me in".
  entry.refs += 1
  const leased = entry
  const shared = await leased.exporter

  let released: Promise<LeaseCounts> | undefined
  return {
    export: span => {
      if (released === undefined) shared.export(span)
    },
    counts: () => shared.counts(),
    drop: spans => {
      if (released === undefined) shared.drop(spans)
    },
    close: async boundMs => {
      released ??= release(entries, id, leased, shared, boundMs)
      return released
    },
  }
}

async function release(
  entries: Registry,
  id: string,
  entry: Entry,
  exporter: SpanExporter,
  boundMs: number,
): Promise<LeaseCounts> {
  entry.refs -= 1
  if (entry.refs > 0) return {...exporter.counts(), final: false}
  const closed = (async () => {
    try {
      return {...(await exporter.close(boundMs)), final: true}
    } finally {
      if (entries.get(id) === entry) entries.delete(id)
    }
  })()
  // Set in the same turn the count reached zero, so an acquire sees it closing, never an entry about to be closed.
  entry.closing = closed.then(
    () => undefined,
    () => undefined,
  )
  return closed
}
