import {mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {afterEach, beforeEach, describe, expect, it} from 'vitest'

import {withProviderKeyFiles, writeProviderKeyFilesV2} from './provider-key-files-v2.js'

const KEY = 'sk-SUPERSECRETKEY-1234'

describe('writeProviderKeyFilesV2', () => {
  let base: string

  beforeEach(() => {
    base = mkdtempSync(path.join(os.tmpdir(), 'provider-keys-'))
  })

  afterEach(() => {
    rmSync(base, {recursive: true, force: true})
  })

  it('writes each key to its own 0600 file in a fresh 0700 directory named with the prefix', async () => {
    // #when
    const result = await writeProviderKeyFilesV2({
      entries: [
        {providerId: 'anthropic', key: KEY},
        {providerId: 'openai', key: `${KEY}-2`},
      ],
      baseDir: base,
      prefix: 'spawn-',
    })

    // #then
    expect(result.success).toBe(true)
    if (!result.success) return
    const {directory, keyFiles} = result.data
    expect(path.dirname(directory)).toBe(base)
    expect(path.basename(directory)).toMatch(/^spawn-/)
    expect(statSync(directory).mode & 0o777).toBe(0o700)
    expect(keyFiles).toEqual({
      anthropic: path.join(directory, 'anthropic.key'),
      openai: path.join(directory, 'openai.key'),
    })
    expect(readFileSync(keyFiles.anthropic as string, 'utf8')).toBe(KEY)
    expect(statSync(keyFiles.openai as string).mode & 0o777).toBe(0o600)
  })

  it.each(['relative/dir', '/tmp/a}b', '/tmp/quo"te'])(
    'refuses a base directory that could break a {file:} reference: %s',
    async baseDir => {
      const result = await writeProviderKeyFilesV2({
        entries: [{providerId: 'anthropic', key: KEY}],
        baseDir,
        prefix: 'spawn-',
      })

      expect(result).toEqual({success: false, error: {kind: 'unsafe-directory'}})
    },
  )

  it('reports a failed write by its code only', async () => {
    // #given a base directory below a regular file
    const blocker = path.join(base, 'blocker')
    writeFileSync(blocker, 'x')

    // #when
    const result = await writeProviderKeyFilesV2({
      entries: [{providerId: 'anthropic', key: KEY}],
      baseDir: path.join(blocker, 'child'),
      prefix: 'spawn-',
    })

    // #then
    expect(result).toEqual({success: false, error: {kind: 'write-failed', code: 'ENOTDIR'}})
    expect(readdirSync(base)).toEqual(['blocker'])
  })
})

describe('withProviderKeyFiles', () => {
  it('references each key file and keeps every other setting of the provider', () => {
    // #given an operator block with a base URL and an inline key for one provider
    const operator = {
      anthropic: {name: 'A', options: {baseURL: 'https://x/v1', apiKey: 'sk-inline'}},
      other: {options: {apiKey: 'sk-other'}},
    }

    // #when
    const result = withProviderKeyFiles(operator, {anthropic: '/k/anthropic.key', openai: '/k/openai.key'})

    // #then the key file wins for its provider; the rest is untouched
    expect(result).toEqual({
      success: true,
      data: {
        anthropic: {name: 'A', options: {baseURL: 'https://x/v1', apiKey: '{file:/k/anthropic.key}'}},
        openai: {options: {apiKey: '{file:/k/openai.key}'}},
        other: {options: {apiKey: 'sk-other'}},
      },
    })
    expect(operator.anthropic.options.apiKey).toBe('sk-inline')
  })

  it.each(['relative.key', '/k/a}b.key', '/k/a"b.key'])('refuses a path a reference cannot hold: %s', keyFile => {
    expect(withProviderKeyFiles(undefined, {anthropic: keyFile}).success).toBe(false)
  })
})
