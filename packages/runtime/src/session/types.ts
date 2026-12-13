/** Session shapes shared by prompt construction and session search. */

export type {Logger} from '../shared/logger.js'

/**
 * Simplified session summary for RFC-004 operations
 */
export interface SessionSummary {
  readonly id: string
  readonly projectID: string
  readonly directory: string
  readonly title: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly messageCount: number
  readonly agents: readonly string[]
  readonly isChild: boolean
}

/**
 * Session search result
 */
export interface SessionSearchResult {
  readonly sessionId: string
  readonly matches: readonly SessionMatch[]
}

/**
 * Individual match within a session
 */
export interface SessionMatch {
  readonly messageId: string
  readonly partId: string
  readonly excerpt: string
  readonly role: 'user' | 'assistant'
  readonly agent?: string
}
