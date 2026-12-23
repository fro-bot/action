import type {
  ExecuteRecoveryFailureReason,
  ExecuteRecoveryResult,
  JournalInProgressPhase,
  PreviewRecoveryResult,
} from '../workspace-api/types.js'
import type {AutoRecoverRequest, CheckoutRecoveryOutcome} from './checkout-recovery.js'

import {err, ok} from '@fro-bot/runtime'
import {describe, expect, it, vi} from 'vitest'
import {INSTALLATION_TOKEN_MINT_TIMEOUT_MS} from '../github/app-client.js'
import {totalRecoveryCeilingMs} from '../workspace-api/client.js'
import {settleAmbiguousRecovery, totalRecoveryBudgetMs, tryAutoRecoverDirtyCheckout} from './checkout-recovery.js'
import {REPO_QUIESCENCE_TIMEOUT_MS} from './recovery-budget.js'
import {
  DEFAULT_BACKUP_ID,
  DEFAULT_PREVIEW_FINGERPRINT,
  makeQuiescenceFn,
  makeRecoveryPreviewData,
} from './test-helpers.js'

const REQUEST: AutoRecoverRequest = {
  owner: 'acme',
  repo: 'widget',
  repoSlug: 'acme/widget',
  runId: 'run-1',
  remainingBudgetMs: 600_000,
  requiredBudgetMs: totalRecoveryBudgetMs(),
}

const USAGE = {generationCount: 5, hasUnknownSize: false, totalBytes: 1000, maxGenerations: 5, maxBytes: 4096}

function makeLogger() {
  return {debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn()}
}

function recoverOk(): ExecuteRecoveryResult {
  return {kind: 'ok', recoveryId: DEFAULT_BACKUP_ID, sha: 'b'.repeat(40), branch: 'main'}
}

function makeDeps(
  overrides: {
    readonly quiescence?: ReturnType<typeof makeQuiescenceFn>
    readonly preview?: ReturnType<typeof vi.fn>
    readonly recover?: ReturnType<typeof vi.fn>
    readonly listBackups?: ReturnType<typeof vi.fn>
  } = {},
) {
  const checkRepoQuiescence = overrides.quiescence ?? makeQuiescenceFn('clear')
  const previewRecovery = overrides.preview ?? vi.fn().mockResolvedValue(ok(makeRecoveryPreviewData()))
  const recover = overrides.recover ?? vi.fn().mockResolvedValue(ok(recoverOk()))
  const listBackups = overrides.listBackups ?? vi.fn().mockResolvedValue(ok({kind: 'ok', backups: [], totalBytes: 0}))
  const logger = makeLogger()
  return {
    deps: {
      checkRepoQuiescence: checkRepoQuiescence as never,
      previewRecovery: previewRecovery as never,
      recover: recover as never,
      listBackups: listBackups as never,
      logger,
    },
    checkRepoQuiescence,
    previewRecovery,
    recover,
    listBackups,
    logger,
  }
}

async function run(
  overrides: Parameters<typeof makeDeps>[0] = {},
  request: AutoRecoverRequest = REQUEST,
): Promise<{
  readonly outcome: CheckoutRecoveryOutcome
  readonly h: ReturnType<typeof makeDeps>
}> {
  const h = makeDeps(overrides)
  const outcome = await tryAutoRecoverDirtyCheckout(h.deps, request)
  return {outcome, h}
}

describe('tryAutoRecoverDirtyCheckout: the happy sequence', () => {
  it('checks quiescence, previews, then recovers with the preview fingerprint and the run id', async () => {
    // #given / #when
    const {outcome, h} = await run()

    // #then
    expect(outcome).toEqual({kind: 'recovered', backupId: DEFAULT_BACKUP_ID})
    expect(h.checkRepoQuiescence).toHaveBeenCalledOnce()
    expect(h.checkRepoQuiescence.mock.calls[0]?.[0]).toMatchObject({repo: 'acme/widget'})
    expect(h.previewRecovery).toHaveBeenCalledWith('acme', 'widget')
    expect(h.recover).toHaveBeenCalledExactlyOnceWith('acme', 'widget', {
      fingerprint: DEFAULT_PREVIEW_FINGERPRINT,
      runId: 'run-1',
    })
    const order = [
      h.checkRepoQuiescence.mock.invocationCallOrder[0],
      h.previewRecovery.mock.invocationCallOrder[0],
      h.recover.mock.invocationCallOrder[0],
    ]
    expect(order).toEqual([...order].sort((a, b) => (a ?? 0) - (b ?? 0)))
  })

  it('proceeds on an opaque (not safely inspectable) preview, as the manual flow does', async () => {
    // #given
    const opaque = {
      kind: 'ok' as const,
      preview: {
        inspectionSafe: false as const,
        estimatedSizeBytes: 10,
        entryCount: 2,
        sizeMeasurementComplete: true,
        retention: USAGE,
        fingerprint: 'fp-opaque',
      },
    }

    // #when
    const {outcome, h} = await run({preview: vi.fn().mockResolvedValue(ok(opaque))})

    // #then
    expect(outcome.kind).toBe('recovered')
    expect(h.recover).toHaveBeenCalledWith('acme', 'widget', {fingerprint: 'fp-opaque', runId: 'run-1'})
  })
})

describe('tryAutoRecoverDirtyCheckout: budget gate', () => {
  it('declines, calling nothing, when the remaining budget is one below the required sum', async () => {
    // #given
    const required = totalRecoveryBudgetMs()

    // #when
    const {outcome, h} = await run({}, {...REQUEST, requiredBudgetMs: required, remainingBudgetMs: required - 1})

    // #then
    expect(outcome).toEqual({kind: 'declined', reason: 'budget-insufficient'})
    expect(h.checkRepoQuiescence).not.toHaveBeenCalled()
    expect(h.previewRecovery).not.toHaveBeenCalled()
    expect(h.recover).not.toHaveBeenCalled()
    expect(h.listBackups).not.toHaveBeenCalled()
  })

  it('starts when the remaining budget exactly equals the required sum', async () => {
    // #given
    const required = totalRecoveryBudgetMs()

    // #when
    const {outcome} = await run({}, {...REQUEST, requiredBudgetMs: required, remainingBudgetMs: required})

    // #then
    expect(outcome.kind).toBe('recovered')
  })
})

describe('totalRecoveryBudgetMs', () => {
  it('is the quiescence check, TWO token mints and every workspace call (default sum 569s)', () => {
    // #given the default ceilings: 4s quiescence + 30s mint for /recover + 30s mint for the follow-up
    // /update + 45s preview + 300s recover + 60s backup lookup + 100s update
    // #when / #then
    expect(totalRecoveryBudgetMs()).toBe(4_000 + 30_000 + 30_000 + 45_000 + 300_000 + 60_000 + 100_000)
    expect(totalRecoveryBudgetMs()).toBe(569_000)
  })

  it('counts the mint twice: recovery mints for /recover and again for the follow-up /update', () => {
    // #given a budget with every other term removed
    const zero = {
      previewRecoveryTimeoutMs: 0,
      recoverTimeoutMs: 0,
      updateTimeoutMs: 0,
      listBackupsTimeoutMs: 0,
    }

    // #when / #then what is left is the quiescence check and exactly two mints
    expect(totalRecoveryBudgetMs(zero)).toBe(REPO_QUIESCENCE_TIMEOUT_MS + 2 * INSTALLATION_TOKEN_MINT_TIMEOUT_MS)
    expect(totalRecoveryBudgetMs()).toBeGreaterThan(
      REPO_QUIESCENCE_TIMEOUT_MS + INSTALLATION_TOKEN_MINT_TIMEOUT_MS + totalRecoveryCeilingMs(),
    )
  })

  it('derives the quiescence and mint terms from their exported constants, not literals', () => {
    expect(totalRecoveryBudgetMs()).toBe(
      REPO_QUIESCENCE_TIMEOUT_MS + 2 * INSTALLATION_TOKEN_MINT_TIMEOUT_MS + totalRecoveryCeilingMs(),
    )
  })

  it('follows the ceilings the client was configured with, keeping the mint terms fixed', () => {
    // #given
    const options = {
      previewRecoveryTimeoutMs: 1_000,
      recoverTimeoutMs: 2_000,
      updateTimeoutMs: 3_000,
      listBackupsTimeoutMs: 4_000,
    }

    // #when / #then
    expect(totalRecoveryBudgetMs(options)).toBe(
      REPO_QUIESCENCE_TIMEOUT_MS + 2 * INSTALLATION_TOKEN_MINT_TIMEOUT_MS + 10_000,
    )
  })
})

describe('tryAutoRecoverDirtyCheckout: quiescence gate', () => {
  it.each([
    ['busy', 'workspace-busy'],
    ['unknown', 'workspace-unknown'],
  ] as const)('%s quiescence declines as %s and never previews or recovers', async (kind, reason) => {
    // #given / #when
    const {outcome, h} = await run({quiescence: makeQuiescenceFn(kind)})

    // #then
    expect(outcome).toEqual({kind: 'declined', reason})
    expect(h.previewRecovery).not.toHaveBeenCalled()
    expect(h.recover).not.toHaveBeenCalled()
  })

  it('a throwing quiescence check declines as unknown (fail closed)', async () => {
    // #given
    const quiescence = vi.fn().mockRejectedValue(new Error('opencode unreachable'))

    // #when
    const {outcome, h} = await run({quiescence: quiescence as never})

    // #then
    expect(outcome).toEqual({kind: 'declined', reason: 'workspace-unknown'})
    expect(h.previewRecovery).not.toHaveBeenCalled()
  })
})

const PREVIEW_DECLINES: readonly (readonly [string, unknown, string])[] = [
  ['no-checkout', ok<PreviewRecoveryResult>({kind: 'no-checkout'}), 'preview-not-ok'],
  [
    'refused checkout-substituted',
    ok<PreviewRecoveryResult>({kind: 'refused', reason: 'checkout-substituted'}),
    'preview-not-ok',
  ],
  [
    'refused maintenance-hold',
    ok<PreviewRecoveryResult>({kind: 'refused', reason: 'maintenance-hold'}),
    'preview-not-ok',
  ],
  [
    'refused journal-in-progress',
    ok<PreviewRecoveryResult>({kind: 'refused', reason: 'journal-in-progress', phase: 'building'}),
    'preview-not-ok',
  ],
  [
    'failed inspection-failed',
    ok<PreviewRecoveryResult>({kind: 'failed', reason: 'inspection-failed'}),
    'preview-not-ok',
  ],
  [
    'failed termination-unconfirmed',
    ok<PreviewRecoveryResult>({kind: 'failed', reason: 'termination-unconfirmed'}),
    'preview-not-ok',
  ],
  [
    'recoverable-update',
    ok<PreviewRecoveryResult>({
      kind: 'recoverable-update',
      update: {
        phase: 'applying',
        fromSha: 'a'.repeat(40),
        toSha: 'b'.repeat(40),
        startedAt: '2026-01-01T00:00:00.000Z',
        estimatedSizeBytes: 1,
        entryCount: 1,
        sizeMeasurementComplete: true,
        fingerprint: 'fp-ru',
      },
    }),
    'preview-not-ok',
  ],
  [
    'ok but size measurement incomplete',
    ok(makeRecoveryPreviewData({sizeMeasurementComplete: false})),
    'size-incomplete',
  ],
  ['transport timeout', err({kind: 'timeout'}), 'preview-unavailable'],
  ['transport network-error', err({kind: 'network-error'}), 'preview-unavailable'],
  ['transport http-error', err({kind: 'http-error', status: 401}), 'preview-unavailable'],
  ['transport parse-error', err({kind: 'parse-error'}), 'preview-unavailable'],
]

describe('tryAutoRecoverDirtyCheckout: preview outcomes', () => {
  it.each(PREVIEW_DECLINES)('preview %s declines (%#), nothing is recovered', async (_label, result, reason) => {
    // #given / #when
    const {outcome, h} = await run({preview: vi.fn().mockResolvedValue(result)})

    // #then — a preview is read-only, so nothing could have moved
    expect(outcome).toEqual({kind: 'declined', reason})
    expect(h.recover).not.toHaveBeenCalled()
  })

  it('a throwing preview declines as unavailable', async () => {
    // #given / #when
    const {outcome, h} = await run({preview: vi.fn().mockRejectedValue(new Error('boom'))})

    // #then
    expect(outcome).toEqual({kind: 'declined', reason: 'preview-unavailable'})
    expect(h.recover).not.toHaveBeenCalled()
  })
})

// Every variant of ExecuteRecoveryResult, classified. `satisfies` over the failure-reason keys and the
// exhaustive switch in the module make a new union member a type error in both places.
const RECOVER_FAILURE_CLASS = {
  'inspection-failed': 'declined',
  'fetch-failed': 'declined',
  'build-failed': 'declined',
  'rollback-failed': 'ambiguous',
  'quarantine-failed': 'ambiguous',
  'install-failed': 'ambiguous',
  'verification-failed': 'ambiguous',
  'termination-unconfirmed': 'ambiguous',
} as const satisfies Record<ExecuteRecoveryFailureReason, 'declined' | 'ambiguous'>

const JOURNAL_PHASE: JournalInProgressPhase = 'quarantining'

describe('tryAutoRecoverDirtyCheckout: recover outcomes that moved nothing (declined)', () => {
  it.each([
    ['refused maintenance-hold', {kind: 'refused', reason: 'maintenance-hold'}, 'maintenance-hold'],
    [
      'refused journal-in-progress',
      {kind: 'refused', reason: 'journal-in-progress', phase: JOURNAL_PHASE},
      'journal-in-progress',
    ],
    ['refused checkout-changed', {kind: 'refused', reason: 'checkout-changed'}, 'checkout-changed'],
    [
      'refused insufficient-disk-space',
      {kind: 'refused', reason: 'insufficient-disk-space'},
      'insufficient-disk-space',
    ],
    ['failed inspection-failed', {kind: 'failed', reason: 'inspection-failed'}, 'inspection-failed'],
    ['failed fetch-failed (before any journal or staging)', {kind: 'failed', reason: 'fetch-failed'}, 'fetch-failed'],
    ['failed build-failed (staging rolled back)', {kind: 'failed', reason: 'build-failed'}, 'build-failed'],
  ] as const)('%s', async (_label, result, reason) => {
    // #given / #when
    const {outcome, h} = await run({recover: vi.fn().mockResolvedValue(ok(result))})

    // #then
    expect(outcome).toEqual({kind: 'declined', reason})
    expect(h.recover).toHaveBeenCalledOnce()
  })

  it('refused quota-exceeded declines and carries the usage the reply names', async () => {
    // #given / #when
    const {outcome} = await run({
      recover: vi.fn().mockResolvedValue(ok({kind: 'refused', reason: 'quota-exceeded', usage: USAGE})),
    })

    // #then
    expect(outcome).toEqual({kind: 'declined', reason: 'quota-exceeded', usage: USAGE})
  })
})

describe('tryAutoRecoverDirtyCheckout: a recover that never sent a request (token unavailable)', () => {
  it('declines, because the mint failed or timed out before /recover was sent and nothing moved', async () => {
    // #given
    const recover = vi.fn().mockResolvedValue(err({kind: 'token-unavailable', cause: 'timeout'}))

    // #when
    const {outcome, h} = await run({recover})

    // #then it is a decline - NOT ambiguous - so the original dirty refusal stands and no lookup runs
    expect(outcome).toEqual({kind: 'declined', reason: 'token-unavailable', cause: 'timeout'})
    expect(h.recover).toHaveBeenCalledOnce()
    expect(h.listBackups).not.toHaveBeenCalled()
  })

  it('logs one declined warning carrying the reason and the cause of the mint failure', async () => {
    const recover = vi.fn().mockResolvedValue(err({kind: 'token-unavailable', cause: 'AuthTimeoutError'}))
    const {h} = await run({recover})
    expect(h.logger.warn).toHaveBeenCalledOnce()
    expect(h.logger.warn.mock.calls[0]?.[0]).toEqual({
      repo: 'acme/widget',
      runId: 'run-1',
      outcome: 'declined',
      reason: 'token-unavailable',
      cause: 'AuthTimeoutError',
    })
  })

  it('logs no cause on any other decline', async () => {
    const {h} = await run({quiescence: makeQuiescenceFn('busy')})
    expect(h.logger.warn.mock.calls[0]?.[0]).not.toHaveProperty('cause')
  })
})

describe('tryAutoRecoverDirtyCheckout: recover outcomes where something may have moved (ambiguous)', () => {
  it.each([
    ['no-checkout (unexpected from /recover)', ok({kind: 'no-checkout'}), 'unexpected-result'],
    ['failed rollback-failed', ok({kind: 'failed', reason: 'rollback-failed'}), 'rollback-failed'],
    ['failed quarantine-failed', ok({kind: 'failed', reason: 'quarantine-failed'}), 'quarantine-failed'],
    ['failed install-failed', ok({kind: 'failed', reason: 'install-failed'}), 'install-failed'],
    ['failed verification-failed', ok({kind: 'failed', reason: 'verification-failed'}), 'verification-failed'],
    [
      'failed termination-unconfirmed',
      ok({kind: 'failed', reason: 'termination-unconfirmed'}),
      'termination-unconfirmed',
    ],
    ['transport timeout', err({kind: 'timeout'}), 'timeout'],
    ['transport network-error', err({kind: 'network-error'}), 'transport-error'],
    ['transport http-error', err({kind: 'http-error', status: 500}), 'transport-error'],
    ['transport parse-error', err({kind: 'parse-error'}), 'transport-error'],
  ] as const)('%s', async (_label, result, reason) => {
    // #given / #when
    const {outcome, h} = await run({recover: vi.fn().mockResolvedValue(result)})

    // #then
    // the backup lookup happens later, after the follow-up update (see settleAmbiguousRecovery)
    expect(outcome).toEqual({kind: 'ambiguous', reason})
    expect(h.recover).toHaveBeenCalledOnce()
    expect(h.listBackups).not.toHaveBeenCalled()
  })

  it('a throwing recover is ambiguous: the request may have reached the workspace', async () => {
    // #given / #when
    const {outcome} = await run({recover: vi.fn().mockRejectedValue(new Error('socket hang up'))})

    // #then
    expect(outcome).toEqual({kind: 'ambiguous', reason: 'transport-error'})
  })

  it('classifies every ExecuteRecoveryFailureReason exactly as the table says', async () => {
    // #given every real failure reason
    for (const [reason, expected] of Object.entries(RECOVER_FAILURE_CLASS)) {
      const {outcome} = await run({
        recover: vi.fn().mockResolvedValue(ok({kind: 'failed', reason: reason as ExecuteRecoveryFailureReason})),
      })
      // #then
      expect({reason, kind: outcome.kind}).toEqual({reason, kind: expected})
    }
  })
})

describe('tryAutoRecoverDirtyCheckout: logging', () => {
  it('logs a recovered outcome at warn with run id, repo, outcome and backup id', async () => {
    // #given / #when
    const {h} = await run()

    // #then
    expect(h.logger.warn).toHaveBeenCalledOnce()
    expect(h.logger.warn.mock.calls[0]?.[0]).toEqual({
      repo: 'acme/widget',
      runId: 'run-1',
      outcome: 'recovered',
      backupId: DEFAULT_BACKUP_ID,
    })
  })

  it.each([['declined', {quiescence: makeQuiescenceFn('busy')}, 'workspace-busy']] as const)(
    'logs a %s outcome at warn with the reason and nothing path-like',
    async (outcomeKind, overrides, reason) => {
      // #given / #when
      const {h} = await run(overrides)

      // #then
      expect(h.logger.warn).toHaveBeenCalledOnce()
      expect(h.logger.warn.mock.calls[0]?.[0]).toEqual({
        repo: 'acme/widget',
        runId: 'run-1',
        outcome: outcomeKind,
        reason,
      })
    },
  )
})

// After an ambiguous outcome the recovery may or may not have completed, so once the follow-up `update`
// has returned (it waits behind the workspace's mutex, so any swap has finished) the run looks its own
// backup up by run id. `settleAmbiguousRecovery` does the lookup and writes the one ambiguous warning.
describe('settleAmbiguousRecovery: the backup lookup after an ambiguous outcome', () => {
  function backup(id: string, runId: string | undefined, createdAt = '2026-01-01T00:00:00.000Z') {
    return {
      id,
      metadataOk: true,
      createdAt,
      sizeBytes: 1,
      sizeComplete: true,
      originalHeadSha: undefined,
      originalBranch: undefined,
      ...(runId === undefined ? {} : {runId}),
    }
  }

  function listing(...backups: ReturnType<typeof backup>[]) {
    return vi.fn().mockResolvedValue(ok({kind: 'ok', backups, totalBytes: 1}))
  }

  async function settle(listBackups: ReturnType<typeof vi.fn>, reason: 'timeout' | 'rollback-failed' = 'timeout') {
    const h = makeDeps({listBackups})
    const backupLookup = await settleAmbiguousRecovery(h.deps, REQUEST, reason)
    return {backupLookup, h}
  }

  it('names the backup whose runId is this run, and asks for the canonical owner and repo', async () => {
    // #given
    const listBackups = listing(
      backup('gen-other', 'run-2'),
      backup('gen-mine', 'run-1'),
      backup('gen-manual', undefined),
    )

    // #when
    const {backupLookup, h} = await settle(listBackups)

    // #then
    expect(backupLookup).toEqual({kind: 'found', backupId: 'gen-mine'})
    expect(h.listBackups).toHaveBeenCalledExactlyOnceWith('acme', 'widget')
  })

  it('picks the newest when more than one backup carries this run id', async () => {
    // #given
    const listBackups = listing(
      backup('gen-old', 'run-1', '2026-01-01T00:00:00.000Z'),
      backup('gen-new', 'run-1', '2026-01-02T00:00:00.000Z'),
    )

    // #when / #then
    expect((await settle(listBackups)).backupLookup).toEqual({kind: 'found', backupId: 'gen-new'})
  })

  it.each([
    ['no backups at all', listing()],
    ['only backups of other runs and manual ones', listing(backup('a', 'run-2'), backup('b', undefined))],
  ])('%s is not-found', async (_label, listBackups) => {
    expect((await settle(listBackups)).backupLookup).toEqual({kind: 'not-found'})
  })

  it.each([
    ['a workspace-side failure', vi.fn().mockResolvedValue(ok({kind: 'failed'}))],
    ['a timeout', vi.fn().mockResolvedValue(err({kind: 'timeout'}))],
    ['a network error', vi.fn().mockResolvedValue(err({kind: 'network-error'}))],
    ['a parse error', vi.fn().mockResolvedValue(err({kind: 'parse-error'}))],
    ['a throw', vi.fn().mockRejectedValue(new Error('boom'))],
  ])('%s is a failed lookup, never an error', async (_label, listBackups) => {
    expect((await settle(listBackups)).backupLookup).toEqual({kind: 'failed'})
  })

  it.each([
    ['found', listing(backup('gen-mine', 'run-1')), {lookup: 'found', backupId: 'gen-mine'}],
    ['not-found', listing(), {lookup: 'not-found'}],
    ['failed', vi.fn().mockResolvedValue(err({kind: 'timeout'})), {lookup: 'failed'}],
  ])('logs the %s lookup in the one ambiguous warning, with no path', async (_label, listBackups, fields) => {
    // #given / #when
    const {h} = await settle(listBackups)

    // #then
    expect(h.logger.warn).toHaveBeenCalledOnce()
    expect(h.logger.warn.mock.calls[0]?.[0]).toEqual({
      repo: 'acme/widget',
      runId: 'run-1',
      outcome: 'ambiguous',
      reason: 'timeout',
      ...fields,
    })
    expect(h.logger.warn.mock.calls[0]?.[1]).toBe('run: automatic checkout recovery ambiguous')
  })

  it('looks up a rollback-failed outcome too (the lookup is uniform)', async () => {
    const {backupLookup, h} = await settle(listing(), 'rollback-failed')
    expect(backupLookup).toEqual({kind: 'not-found'})
    expect(h.logger.warn.mock.calls[0]?.[0]).toMatchObject({reason: 'rollback-failed', lookup: 'not-found'})
  })
})

describe('tryAutoRecoverDirtyCheckout: no backup lookup of its own', () => {
  it.each([
    ['recovered', {}, 1],
    ['declined', {quiescence: makeQuiescenceFn('busy')}, 1],
    // an ambiguous outcome is logged later, by settleAmbiguousRecovery, with the lookup result
    ['ambiguous', {recover: vi.fn().mockResolvedValue(err({kind: 'timeout'}))}, 0],
  ])('a %s outcome never looks anything up (warnings written: %#)', async (_label, overrides, warnings) => {
    const {h} = await run(overrides)
    expect(h.listBackups).not.toHaveBeenCalled()
    expect(h.logger.warn).toHaveBeenCalledTimes(warnings)
  })
})
