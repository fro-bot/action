/**
 * Names a run's thread after the title of its session.
 */

import type {GatewayLogger} from './client.js'
import type {RenameCapable} from './io.js'

import {renameThread} from './io.js'

/** Discord's thread name limit. */
const THREAD_NAME_MAX_LENGTH = 100

/** A title as a thread name: one line, trimmed, at most 100 code points. `null` when nothing is left. */
export function toThreadName(title: string): string | null {
  const name = title.replaceAll(/[\s\p{Cc}]+/gu, ' ').trim()
  if (name.length === 0) return null
  const points = [...name]
  if (points.length <= THREAD_NAME_MAX_LENGTH) return name
  return `${points.slice(0, THREAD_NAME_MAX_LENGTH - 1).join('')}…`
}

/**
 * The title sink of one thread. The first usable title renames it, unless someone else already has. Returns at once: a
 * rename can sit in Discord's rate-limit queue, and nothing about the run depends on it.
 */
export function createThreadTitler(options: {
  readonly thread: RenameCapable
  readonly createdName: string
  readonly logger: GatewayLogger
}): (title: string) => void {
  const {thread, createdName, logger} = options
  let used = false

  return title => {
    const name = toThreadName(title)
    if (used || name === null) return
    used = true
    // eslint-disable-next-line no-void
    void renameThread(thread, {from: createdName, to: name}, logger)
  }
}
