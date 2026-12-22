import type {GatewayLogger} from './client.js'
import {describe, expect, it, vi} from 'vitest'

import {createThreadTitler, toThreadName} from './thread-title.js'

const CREATED = 'fro-bot: widget'

function makeLogger() {
  return {debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn()} satisfies GatewayLogger
}

function makeThread(currentName: string = CREATED) {
  return {
    fetch: vi.fn(async () => ({name: currentName})),
    setName: vi.fn(async (_name: string) => undefined),
  }
}

async function settle(): Promise<void> {
  await new Promise<void>(resolve => {
    setImmediate(resolve)
  })
}

describe('toThreadName', () => {
  it('collapses whitespace and control characters to single spaces and trims', () => {
    // #given / #when / #then
    expect(toThreadName('  Fix\n\tthe\u0000\u0007 login\u0085bug \r\n')).toBe('Fix the login bug')
  })

  it('returns null when nothing is left', () => {
    expect(toThreadName('')).toBeNull()
    expect(toThreadName(' \n\u0001\t ')).toBeNull()
  })

  it('keeps a title of exactly 100 code points', () => {
    // #given
    const title = '😀'.repeat(100)

    // #when / #then
    expect(toThreadName(title)).toBe(title)
  })

  it('shortens by code point to 100 with an ellipsis at the end, never splitting a surrogate pair', () => {
    // #given
    const title = '😀'.repeat(101)

    // #when
    const name = toThreadName(title)

    // #then
    expect(name).toBe(`${'😀'.repeat(99)}…`)
    expect([...(name ?? '')]).toHaveLength(100)
  })
})

describe('createThreadTitler', () => {
  it('renames a thread that still has the name the bot created it with', async () => {
    // #given
    const thread = makeThread()
    const setTitle = createThreadTitler({thread, createdName: CREATED, logger: makeLogger()})

    // #when
    setTitle('Fix the\nlogin bug')
    await settle()

    // #then
    expect(thread.setName).toHaveBeenCalledExactlyOnceWith('Fix the login bug')
  })

  it('sets the title once: a second title is ignored', async () => {
    // #given
    const thread = makeThread()
    const setTitle = createThreadTitler({thread, createdName: CREATED, logger: makeLogger()})

    // #when
    setTitle('first')
    setTitle('second')
    await settle()

    // #then
    expect(thread.fetch).toHaveBeenCalledOnce()
    expect(thread.setName).toHaveBeenCalledExactlyOnceWith('first')
  })

  it('does not spend its one rename on a title that sanitizes to nothing', async () => {
    // #given
    const thread = makeThread()
    const setTitle = createThreadTitler({thread, createdName: CREATED, logger: makeLogger()})

    // #when
    setTitle(' \n ')
    setTitle('real title')
    await settle()

    // #then
    expect(thread.setName).toHaveBeenCalledExactlyOnceWith('real title')
  })

  it('leaves a thread someone renamed alone, reading its current name', async () => {
    // #given
    const thread = makeThread('my own name')
    const setTitle = createThreadTitler({thread, createdName: CREATED, logger: makeLogger()})

    // #when
    setTitle('generated title')
    await settle()

    // #then
    expect(thread.fetch).toHaveBeenCalledOnce()
    expect(thread.setName).not.toHaveBeenCalled()
  })

  it.each([
    ['the read', {fetch: vi.fn().mockRejectedValue(new Error('Unknown Channel'))}],
    ['the rename', {setName: vi.fn().mockRejectedValue(new Error('Missing Access'))}],
  ])('logs and swallows a failure of %s', async (_label, failing) => {
    // #given
    const thread = {...makeThread(), ...failing}
    const logger = makeLogger()
    const setTitle = createThreadTitler({thread, createdName: CREATED, logger})

    // #when — the call returns at once and nothing rejects
    expect(() => setTitle('generated title')).not.toThrow()
    await settle()

    // #then — the log names the operation, not the title
    expect(logger.warn).toHaveBeenCalledOnce()
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('generated title')
  })

  it('does not wait for a rename that never settles', () => {
    // #given — Discord queues a rate-limited rename for minutes
    const thread = {...makeThread(), setName: vi.fn(async () => new Promise<void>(() => undefined))}
    const setTitle = createThreadTitler({thread, createdName: CREATED, logger: makeLogger()})

    // #when / #then
    expect(setTitle('generated title')).toBeUndefined()
  })
})
