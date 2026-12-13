import type {EventType, TriggerContext, TriggerTarget} from '../agent/types.js'
import {describe, expect, it} from 'vitest'
import {buildLogicalKey, buildSessionTitle} from './logical-key.js'

/** Minimal raw context matching what TriggerContext.raw expects (typed as unknown). */
function createRawContext(eventType: EventType) {
  return {
    eventName: eventType,
    eventType,
    repo: {owner: 'fro-bot', repo: 'agent'},
    ref: 'refs/heads/main',
    sha: 'abc123',
    runId: 123,
    actor: 'mrbrown',
    payload: {},
    event: {type: 'unsupported'},
  }
}

function createTarget(kind: TriggerTarget['kind'], number: number): TriggerTarget {
  return {
    kind,
    number,
    title: 'title',
    body: null,
    locked: false,
  }
}

function createTriggerContext(options?: {
  readonly eventType?: EventType
  readonly target?: TriggerTarget | null
  readonly runId?: number
  readonly action?: string | null
}): TriggerContext {
  const eventType = options?.eventType ?? 'pull_request'
  const target = options?.target === undefined ? createTarget('pr', 42) : options.target

  return {
    eventType,
    eventName: eventType,
    repo: {owner: 'fro-bot', repo: 'agent'},
    ref: 'refs/heads/main',
    sha: 'sha123',
    runId: options?.runId ?? 1001,
    actor: 'mrbrown',
    action: options?.action ?? 'opened',
    author: null,
    target,
    commentBody: null,
    commentId: null,
    hasMention: false,
    command: null,
    isBotReviewRequested: false,
    raw: createRawContext(eventType),
  }
}

describe('buildLogicalKey', () => {
  it('builds issue key for issue_comment on issue', () => {
    // #given
    const context = createTriggerContext({
      eventType: 'issue_comment',
      target: createTarget('issue', 12),
    })

    // #when
    const result = buildLogicalKey(context, null)

    // #then
    expect(result).toEqual({key: 'issue-12', entityType: 'issue', entityId: '12'})
  })

  it('builds pr key for issue_comment on pr', () => {
    // #given
    const context = createTriggerContext({
      eventType: 'issue_comment',
      target: createTarget('pr', 347),
    })

    // #when
    const result = buildLogicalKey(context, null)

    // #then
    expect(result).toEqual({key: 'pr-347', entityType: 'pr', entityId: '347'})
  })

  it('builds discussion key for discussion_comment', () => {
    // #given
    const context = createTriggerContext({
      eventType: 'discussion_comment',
      target: createTarget('discussion', 5),
    })

    // #when
    const result = buildLogicalKey(context, null)

    // #then
    expect(result).toEqual({key: 'discussion-5', entityType: 'discussion', entityId: '5'})
  })

  it('builds issue key for issues event', () => {
    // #given
    const context = createTriggerContext({
      eventType: 'issues',
      target: createTarget('issue', 42),
    })

    // #when
    const result = buildLogicalKey(context, null)

    // #then
    expect(result).toEqual({key: 'issue-42', entityType: 'issue', entityId: '42'})
  })

  it('builds pr key for pull_request event', () => {
    // #given
    const context = createTriggerContext({
      eventType: 'pull_request',
      target: createTarget('pr', 88),
    })

    // #when
    const result = buildLogicalKey(context, null)

    // #then
    expect(result).toEqual({key: 'pr-88', entityType: 'pr', entityId: '88'})
  })

  it('builds pr key for pull_request_review_comment event', () => {
    // #given
    const context = createTriggerContext({
      eventType: 'pull_request_review_comment',
      target: createTarget('pr', 99),
    })

    // #when
    const result = buildLogicalKey(context, null)

    // #then
    expect(result).toEqual({key: 'pr-99', entityType: 'pr', entityId: '99'})
  })

  it('builds schedule key from stable hash', () => {
    // #given
    const context = createTriggerContext({
      eventType: 'schedule',
      action: '0 0 * * *',
      target: null,
    })

    // #when
    const result = buildLogicalKey(context, null)

    // #then
    expect(result).toEqual({
      key: 'schedule-898cd73a-1001',
      entityType: 'schedule',
      entityId: '898cd73a-1001',
    })
  })

  it('schedule key includes both cron hash and runId', () => {
    // #given
    const context = createTriggerContext({
      eventType: 'schedule',
      action: '0 0 * * *',
      target: null,
      runId: 9999,
    })

    // #when
    const result = buildLogicalKey(context, null)

    // #then — format is schedule-<8hex>-<runId>
    expect(result?.key).toMatch(/^schedule-[0-9a-f]{8}-9999$/)
    expect(result?.entityId).toMatch(/^[0-9a-f]{8}-9999$/)
  })

  it('same cron + same runId produces the same schedule key (rerun resumes)', () => {
    // #given
    const context1 = createTriggerContext({eventType: 'schedule', action: '0 6 * * *', target: null, runId: 42})
    const context2 = createTriggerContext({eventType: 'schedule', action: '0 6 * * *', target: null, runId: 42})

    // #when
    const key1 = buildLogicalKey(context1, null)
    const key2 = buildLogicalKey(context2, null)

    // #then
    expect(key1).toEqual(key2)
  })

  it('same cron + different runId produces different schedule keys (new run = fresh session)', () => {
    // #given
    const context1 = createTriggerContext({eventType: 'schedule', action: '0 6 * * *', target: null, runId: 100})
    const context2 = createTriggerContext({eventType: 'schedule', action: '0 6 * * *', target: null, runId: 200})

    // #when
    const key1 = buildLogicalKey(context1, null)
    const key2 = buildLogicalKey(context2, null)

    // #then
    expect(key1?.key).not.toEqual(key2?.key)
    expect(key1?.entityId).not.toEqual(key2?.entityId)
  })

  it('missing schedule expression falls back to context.action for hash, still appends runId', () => {
    // #given — raw event has no schedule expression, action is used as hash seed
    const context = createTriggerContext({
      eventType: 'schedule',
      action: 'fallback-action',
      target: null,
      runId: 77,
    })

    // #when
    const result = buildLogicalKey(context, null)

    // #then — key still has runId appended
    expect(result?.key).toMatch(/^schedule-[0-9a-f]{8}-77$/)
    expect(result?.entityType).toBe('schedule')
  })

  it('builds workflow dispatch key from runId', () => {
    // #given
    const context = createTriggerContext({
      eventType: 'workflow_dispatch',
      runId: 90210,
      target: null,
    })

    // #when
    const result = buildLogicalKey(context, null)

    // #then
    expect(result).toEqual({key: 'dispatch-90210', entityType: 'dispatch', entityId: '90210'})
  })

  it('qualifies the schedule key with the invocation identity so two jobs in one run get distinct keys', () => {
    // #given two jobs of the same scheduled run (same cron, same runId), e.g. needs:-chained
    // "Remediate" then "Observe"
    const context = createTriggerContext({eventType: 'schedule', action: '0 6 * * *', target: null, runId: 38026680860})

    // #when each job builds its logical key
    const remediate = buildLogicalKey(context, 'fro-bot-remediate')
    const observe = buildLogicalKey(context, 'fro-bot-observe')

    // #then the keys differ (Observe must not continue Remediate's root session) and carry the job
    expect(remediate?.key).not.toBe(observe?.key)
    expect(remediate?.key).toMatch(/^schedule-[0-9a-f]{8}-38026680860-fro-bot-remediate$/)
    expect(observe?.key).toMatch(/^schedule-[0-9a-f]{8}-38026680860-fro-bot-observe$/)
    expect(observe?.entityId).toMatch(/^[0-9a-f]{8}-38026680860-fro-bot-observe$/)
  })

  it('keeps the schedule key stable for the same job and run (a re-run of the job resumes its session)', () => {
    // #given the same job resolving its key twice for the same run -- a re-run attempt changes
    // GITHUB_RUN_ATTEMPT only, which is deliberately not an input to the logical key
    const context = createTriggerContext({eventType: 'schedule', action: '0 6 * * *', target: null, runId: 4242})

    // #when
    const attempt1 = buildLogicalKey(context, 'fro-bot-observe')
    const attempt2 = buildLogicalKey(context, 'fro-bot-observe')

    // #then
    expect(attempt1).toEqual(attempt2)
  })

  it('qualifies the dispatch key with the invocation identity (run-scoped, like schedule)', () => {
    // #given two jobs of one workflow_dispatch run
    const context = createTriggerContext({eventType: 'workflow_dispatch', runId: 90210, target: null})

    // #when
    const first = buildLogicalKey(context, 'job-a')
    const second = buildLogicalKey(context, 'job-b')

    // #then
    expect(first).toEqual({key: 'dispatch-90210-job-a', entityType: 'dispatch', entityId: '90210-job-a'})
    expect(second?.key).toBe('dispatch-90210-job-b')
  })

  it('does not qualify entity-bound keys (issue, pr, discussion): jobs on one object intentionally share a thread', () => {
    // #given an issue comment and a PR review handled by different jobs
    const issue = createTriggerContext({eventType: 'issue_comment', target: createTarget('issue', 12)})
    const pr = createTriggerContext({eventType: 'pull_request', target: createTarget('pr', 347)})
    const discussion = createTriggerContext({eventType: 'discussion_comment', target: createTarget('discussion', 17)})

    // #when keys are built with an identity
    // #then the identity is not part of the key
    expect(buildLogicalKey(issue, 'job-a')?.key).toBe('issue-12')
    expect(buildLogicalKey(pr, 'job-a')?.key).toBe('pr-347')
    expect(buildLogicalKey(discussion, 'job-b')?.key).toBe('discussion-17')
  })

  it('returns null for unsupported events', () => {
    // #given
    const context = createTriggerContext({
      eventType: 'unsupported',
      target: null,
    })

    // #when
    const result = buildLogicalKey(context, null)

    // #then
    expect(result).toBeNull()
  })

  it('returns null when target is null for target-required events', () => {
    // #given
    const context = createTriggerContext({
      eventType: 'pull_request',
      target: null,
    })

    // #when
    const result = buildLogicalKey(context, null)

    // #then
    expect(result).toBeNull()
  })

  it('returns deterministic key for same event context', () => {
    // #given
    const context = createTriggerContext({
      eventType: 'discussion_comment',
      target: createTarget('discussion', 17),
    })

    // #when
    const first = buildLogicalKey(context, null)
    const second = buildLogicalKey(context, null)

    // #then
    expect(first).toEqual(second)
  })
})

describe('buildSessionTitle', () => {
  it('prefixes logical key with fro-bot namespace', () => {
    // #given
    const key = {key: 'pr-347', entityType: 'pr' as const, entityId: '347'}

    // #when
    const title = buildSessionTitle(key)

    // #then
    expect(title).toBe('fro-bot: pr-347')
  })
})
