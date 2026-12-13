import type {TriggerContext} from '../agent/types.js'
import {createHash} from 'node:crypto'

export interface LogicalSessionKey {
  readonly key: string
  readonly entityType: 'discussion' | 'dispatch' | 'issue' | 'pr' | 'schedule'
  readonly entityId: string
}

function buildEntityKey(entityType: LogicalSessionKey['entityType'], entityId: string): LogicalSessionKey {
  return {
    key: `${entityType}-${entityId}`,
    entityType,
    entityId,
  }
}

function buildScheduleHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 8)
}

function withIdentity(entityId: string, invocationIdentity: string | null): string {
  return invocationIdentity == null ? entityId : `${entityId}-${invocationIdentity}`
}

/**
 * Builds the logical session key for a trigger.
 *
 * Entity-bound keys (issue, PR, discussion) name a GitHub object and are intentionally shared
 * across runs AND across jobs: two jobs working the same issue/PR continue one thread.
 *
 * Run-scoped keys (schedule, workflow_dispatch) name the *run*, so the job that is executing
 * is part of the entity: two jobs of one run (e.g. a `needs:`-chained "Remediate" then
 * "Observe") are different tasks, and without `invocationIdentity` the second would continue
 * the first's root session. These keys are `...-{runId}-{invocationIdentity}`. The key is
 * deliberately NOT attempt-scoped: re-running the same job (new `GITHUB_RUN_ATTEMPT`, same
 * run ID and job) resolves to the same key and continues the same session. `invocationIdentity`
 * is `getInvocationIdentity()`; `null` (outside a runner) omits the segment.
 */
export function buildLogicalKey(context: TriggerContext, invocationIdentity: string | null): LogicalSessionKey | null {
  if (context.eventType === 'unsupported') {
    return null
  }

  if (context.eventType === 'schedule') {
    const rawEvent =
      typeof context.raw === 'object' && context.raw != null && 'event' in context.raw ? context.raw.event : undefined
    const scheduleExpression =
      typeof rawEvent === 'object' &&
      rawEvent != null &&
      'type' in rawEvent &&
      rawEvent.type === 'schedule' &&
      'schedule' in rawEvent
        ? typeof rawEvent.schedule === 'string'
          ? rawEvent.schedule
          : undefined
        : undefined
    const hashSeed =
      scheduleExpression != null && scheduleExpression.trim().length > 0 ? scheduleExpression : context.action
    const hash = buildScheduleHash(hashSeed ?? 'default')
    return buildEntityKey('schedule', withIdentity(`${hash}-${context.runId}`, invocationIdentity))
  }

  if (context.eventType === 'workflow_dispatch') {
    const runId = String(context.runId)
    return buildEntityKey('dispatch', withIdentity(runId, invocationIdentity))
  }

  if (context.target == null) {
    return null
  }

  if (context.eventType === 'issue_comment') {
    if (context.target.kind === 'issue') {
      return buildEntityKey('issue', String(context.target.number))
    }

    if (context.target.kind === 'pr') {
      return buildEntityKey('pr', String(context.target.number))
    }

    return null
  }

  if (context.eventType === 'discussion_comment') {
    if (context.target.kind !== 'discussion') {
      return null
    }

    return buildEntityKey('discussion', String(context.target.number))
  }

  if (context.eventType === 'issues') {
    if (context.target.kind !== 'issue') {
      return null
    }

    return buildEntityKey('issue', String(context.target.number))
  }

  if (context.eventType === 'pull_request' || context.eventType === 'pull_request_review_comment') {
    if (context.target.kind !== 'pr') {
      return null
    }

    return buildEntityKey('pr', String(context.target.number))
  }

  return null
}

export function buildSessionTitle(key: LogicalSessionKey): string {
  return `fro-bot: ${key.key}`
}
