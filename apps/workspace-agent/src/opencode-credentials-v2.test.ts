import type {Logger} from './types.js'

import {chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'

import {
  modelProviderId,
  parseAuthBlob,
  prepareKeyFiles,
  spawnConfigFromMergedConfig,
  verifyCredentialGate,
  WORKSPACE_OPENCODE_V2_KEY_DIR,
} from './opencode-credentials-v2.js'
import {WORKSPACE_OPENCODE_V2_DB_DIR} from './opencode-server-v2.js'

const KEY = 'sk-ant-SUPERSECRETKEY-1234'

function capturingLogger(): {logger: Logger; serialized: () => string} {
  const calls: unknown[] = []
  const record =
    (level: string) =>
    (message: string, meta?: Record<string, unknown>): void => {
      calls.push({level, message, meta})
    }
  return {
    logger: {info: record('info'), warn: record('warn'), error: record('error')},
    serialized: () => JSON.stringify(calls),
  }
}

function handleWith(respond: (pathname: string, init?: RequestInit) => Response | Promise<Response>): {
  fetch: (pathname: string, init?: RequestInit) => Promise<Response>
  calls: {pathname: string; init?: RequestInit}[]
} {
  const calls: {pathname: string; init?: RequestInit}[] = []
  return {
    calls,
    fetch: async (pathname, init) => {
      calls.push({pathname, init})
      return respond(pathname, init)
    },
  }
}

describe('parseAuthBlob', () => {
  it('parses API-key entries for every provider', () => {
    // #given the blob shape the V1 path writes to auth.json
    const raw = JSON.stringify({anthropic: {type: 'api', key: KEY}, openai: {type: 'api', key: 'sk-2'}})

    // #when
    const result = parseAuthBlob(raw)

    // #then
    expect(result).toEqual({
      success: true,
      data: [
        {providerId: 'anthropic', key: KEY},
        {providerId: 'openai', key: 'sk-2'},
      ],
    })
  })

  it('accepts a pretty-printed blob, as the entrypoint does', () => {
    expect(parseAuthBlob(`{\n  "anthropic": {\n    "type": "api",\n    "key": "k"\n  }\n}\n`).success).toBe(true)
  })

  it.each([
    ['oauth', {anthropic: {type: 'oauth', access: 'SUPERSECRETACCESS', refresh: 'r', expires: 1}}],
    ['wellknown', {anthropic: {type: 'wellknown', key: 'SUPERSECRETKEY', token: 't'}}],
    ['no type', {anthropic: {key: 'SUPERSECRETKEY'}}],
    ['non-object entry', {anthropic: 'SUPERSECRETKEY'}],
  ])('refuses a %s entry, naming the provider id and nothing else', (_label, blob) => {
    // #when
    const result = parseAuthBlob(JSON.stringify(blob))

    // #then
    expect(result.success).toBe(false)
    if (result.success) return
    expect(result.error.kind).toBe('credential-blob-invalid')
    expect(result.error.providers).toEqual(['anthropic'])
    expect(JSON.stringify(result.error)).not.toContain('SUPERSECRET')
  })

  it.each([
    ['an empty key', {anthropic: {type: 'api', key: '   '}}],
    ['a non-string key', {anthropic: {type: 'api', key: 42}}],
  ])('refuses %s', (_label, blob) => {
    const result = parseAuthBlob(JSON.stringify(blob))
    expect(result).toMatchObject({success: false, error: {providers: ['anthropic']}})
  })

  it('refuses an empty object, a non-object and a provider id with a path separator', () => {
    for (const raw of ['{}', '[]', '"x"', '{"a/b":{"type":"api","key":"k"}}']) {
      const result = parseAuthBlob(raw)
      expect(result.success).toBe(false)
    }
  })

  it('does not forward the JSON parse error, which quotes the input', () => {
    // #given malformed JSON that starts like a secret
    const result = parseAuthBlob(`{"anthropic": ${KEY}`)

    // #then
    expect(result.success).toBe(false)
    if (result.success) return
    expect(result.error.message).not.toContain('SUPERSECRET')
    expect(JSON.stringify(result.error)).not.toContain(KEY)
  })
})

describe('modelProviderId', () => {
  it.each([
    ['anthropic/claude-sonnet-4-6', 'anthropic'],
    ['  openai/gpt-5.4-mini ', 'openai'],
    ['openrouter/anthropic/claude', 'openrouter'],
    ['', undefined],
    ['   ', undefined],
    [undefined, undefined],
    ['/model', undefined],
  ])('reads %j as %j', (model, expected) => {
    expect(modelProviderId(model)).toBe(expected)
  })
})

describe('spawnConfigFromMergedConfig', () => {
  it('reads the model the merged config names, wherever it came from (env model or overlay)', () => {
    // #given the file merge-config writes: base + overlay, with the env model winning only when it is non-blank
    const merged = JSON.stringify({
      autoupdate: false,
      provider: {openai: {options: {baseURL: 'https://x/v1'}}},
      model: 'openai/gpt-5.4-mini',
    })

    // #then
    expect(spawnConfigFromMergedConfig(merged)).toEqual({
      success: true,
      data: {model: 'openai/gpt-5.4-mini', authenticatedProviders: []},
    })
  })

  it.each([
    ['no model', {autoupdate: false}],
    ['a blank model', {model: '   '}],
    ['a non-string model', {model: {id: 'x'}}],
  ])('reads %s as no model', (_label, config) => {
    expect(spawnConfigFromMergedConfig(JSON.stringify(config))).toEqual({
      success: true,
      data: {authenticatedProviders: []},
    })
  })

  it('trims the model', () => {
    expect(spawnConfigFromMergedConfig('{"model":"  anthropic/claude-sonnet-4-6 "}')).toMatchObject({
      success: true,
      data: {model: 'anthropic/claude-sonnet-4-6'},
    })
  })

  it.each([
    ['options.apiKey (V1 shape)', {anthropic: {options: {apiKey: 'sk-INLINE'}}}],
    ['settings.apiKey (V2 shape)', {anthropic: {settings: {apiKey: 'sk-INLINE'}}}],
    ['options.authToken', {anthropic: {options: {authToken: 'tok-INLINE'}}}],
    ['settings.accessToken', {anthropic: {settings: {accessToken: 'tok-INLINE'}}}],
  ])(
    'counts a provider with an inline %s as authenticated, naming the provider and never the value',
    (_label, provider) => {
      // #when
      const result = spawnConfigFromMergedConfig(JSON.stringify({provider}))

      // #then
      expect(result).toEqual({success: true, data: {authenticatedProviders: ['anthropic']}})
      expect(JSON.stringify(result)).not.toContain('INLINE')
    },
  )

  it.each([
    ['a file reference', '{file:/home/opencode/provider-key}'],
    ['an env reference', '{env:ANTHROPIC_API_KEY}'],
    ['a file reference with a home-relative path', '{file:~/.config/key}'],
    ['a literal with an empty reference next to it', 'sk-INLINE{env:}'],
  ])('counts %s as configured authentication, without resolving it', (_label, value) => {
    for (const bag of ['options', 'settings']) {
      for (const key of ['apiKey', 'authToken', 'accessToken']) {
        const result = spawnConfigFromMergedConfig(JSON.stringify({provider: {anthropic: {[bag]: {[key]: value}}}}))
        expect(result, `${bag}.${key}`).toEqual({success: true, data: {authenticatedProviders: ['anthropic']}})
      }
    }
  })

  it('never reads the referenced file or variable: presence only', () => {
    // #given a reference to a path that would be an error to open, and a variable that is not set
    const result = spawnConfigFromMergedConfig(
      JSON.stringify({
        provider: {a: {options: {apiKey: '{file:/proc/1/environ}'}}, b: {options: {apiKey: '{env:HOME}'}}},
      }),
    )

    // #then the answer names the providers and nothing from the target
    expect(result).toEqual({success: true, data: {authenticatedProviders: ['a', 'b']}})
  })

  it.each([
    ['an empty key', {anthropic: {options: {apiKey: ''}}}],
    ['a blank key', {anthropic: {options: {apiKey: '   '}}}],
    ['a non-string key', {anthropic: {options: {apiKey: 42}}}],
    ['a baseURL only', {anthropic: {options: {baseURL: 'https://x/v1'}}}],
    ['a file reference with an empty target', {anthropic: {options: {apiKey: '{file:}'}}}],
    ['an env reference with an empty target', {anthropic: {options: {apiKey: '{env:}'}}}],
    ['a reference with a blank target', {anthropic: {settings: {apiKey: '{env:  }'}}}],
    ['only empty references', {anthropic: {options: {apiKey: ' {file:}{env:} '}}}],
    ['a model-level key (not provider auth)', {anthropic: {models: {m: {options: {apiKey: 'sk-INLINE'}}}}}],
    ['a provider that is not an object', {anthropic: 'sk-INLINE'}],
  ])('does not count %s as authentication', (_label, provider) => {
    expect(spawnConfigFromMergedConfig(JSON.stringify({provider}))).toEqual({
      success: true,
      data: {authenticatedProviders: []},
    })
  })

  it('lists only the providers that carry one', () => {
    const result = spawnConfigFromMergedConfig(
      JSON.stringify({provider: {anthropic: {options: {baseURL: 'x'}}, openai: {options: {apiKey: 'k'}}}}),
    )
    expect(result).toEqual({success: true, data: {authenticatedProviders: ['openai']}})
  })

  it('refuses a config that is not a JSON object, without quoting it (it may hold an inline key)', () => {
    for (const raw of ['{"provider": {"x": {"options": {"apiKey": "sk-SUPERSECRET', '[]', '"model"']) {
      const result = spawnConfigFromMergedConfig(raw)
      expect(result.success).toBe(false)
      expect(JSON.stringify(result)).not.toContain('SUPERSECRET')
    }
  })
})

describe('prepareKeyFiles', () => {
  const entries = [
    {providerId: 'anthropic', key: KEY},
    {providerId: 'openai', key: 'sk-openai-SUPERSECRETKEY'},
  ] as const

  let root: string
  let baseDir: string

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'workspace-keys-'))
    baseDir = path.join(root, 'keys')
  })

  afterEach(() => {
    rmSync(root, {recursive: true, force: true})
  })

  const noChown = async (): Promise<void> => undefined

  const prepare = async (overrides: Partial<Parameters<typeof prepareKeyFiles>[0]> = {}) =>
    prepareKeyFiles({entries, baseDir, chown: noChown, logger: capturingLogger().logger, ...overrides})

  it('writes each key to its own agent-owned 0400 file in a directory only the service can write', async () => {
    // #given a chown that records what it was asked to hand over
    const chown = vi.fn(noChown)

    // #when
    const result = await prepare({chown})

    // #then
    expect(result.success).toBe(true)
    if (!result.success) return
    const {keyFiles} = result.data
    expect(Object.keys(keyFiles)).toEqual(['anthropic', 'openai'])
    const directory = path.dirname(keyFiles.anthropic as string)
    // `<base>/run-x/spawn-y`: the run's own directory, so removing it touches no other run.
    expect(path.dirname(path.dirname(directory))).toBe(baseDir)
    for (const {providerId, key} of entries) {
      const file = keyFiles[providerId] as string
      expect(path.dirname(file)).toBe(directory)
      expect(readFileSync(file, 'utf8')).toBe(key)
      expect(statSync(file).mode & 0o777).toBe(0o400)
    }
    // Traverse only, so the agent can open a file it knows but cannot list, add, remove or replace one.
    expect(statSync(baseDir).mode & 0o777).toBe(0o711)
    expect(statSync(path.dirname(directory)).mode & 0o777).toBe(0o711)
    expect(statSync(directory).mode & 0o777).toBe(0o711)
    expect(chown.mock.calls).toEqual([
      [keyFiles.anthropic, 10_001, 10_001],
      [keyFiles.openai, 10_001, 10_001],
    ])
  })

  it('keeps the key directory outside the database directory', () => {
    expect(path.relative(WORKSPACE_OPENCODE_V2_DB_DIR, WORKSPACE_OPENCODE_V2_KEY_DIR).startsWith('..')).toBe(true)
  })

  it('writes nothing and creates nothing when there is nothing to write', async () => {
    // #when
    const result = await prepare({entries: []})

    // #then
    expect(result).toMatchObject({success: true, data: {keyFiles: {}}})
    expect(existsSync(baseDir)).toBe(false)
  })

  it('removes only the files it wrote, and a second call is harmless', async () => {
    // #given two runs with key files at once
    const first = await prepare()
    const second = await prepare()
    if (!first.success || !second.success) throw new Error('expected both to be written')
    const firstFile = first.data.keyFiles.anthropic as string
    const secondFile = second.data.keyFiles.anthropic as string

    // #when
    await first.data.remove()
    await first.data.remove()

    // #then
    expect(existsSync(path.dirname(path.dirname(firstFile)))).toBe(false)
    expect(readFileSync(secondFile, 'utf8')).toBe(KEY)
  })

  it('fails without naming a key or a path, and leaves no file behind, when a file cannot be handed over', async () => {
    // #given the second chown is refused, after both files were written
    let calls = 0
    const chown = async (target: string): Promise<void> => {
      calls += 1
      if (calls === 2) throw Object.assign(new Error(`EPERM: chown '${target}' ${KEY}`), {code: 'EPERM'})
    }
    const capture = capturingLogger()

    // #when
    const result = await prepare({chown, logger: capture.logger})

    // #then
    expect(result).toEqual({
      success: false,
      error: {kind: 'credential-provision-failed', message: 'Could not write the provider key files (EPERM)'},
    })
    expect(readdirSync(baseDir)).toEqual([])
    expect(capture.serialized()).not.toContain('SUPERSECRET')
  })

  // Root ignores the directory mode, and the image runs these tests as root.
  it.skipIf(process.getuid?.() === 0)('fails when the base directory cannot be created', async () => {
    // #given a parent the service cannot write
    chmodSync(root, 0o500)

    // #when
    const result = await prepare()
    chmodSync(root, 0o700)

    // #then
    expect(result).toMatchObject({success: false, error: {kind: 'credential-provision-failed'}})
    expect(JSON.stringify(result)).not.toContain(root)
    expect(readdirSync(root)).toEqual([])
  })
})

describe('verifyCredentialGate', () => {
  const connected = (id: string): Response =>
    new Response(
      JSON.stringify({
        data: {
          id,
          name: id,
          methods: [{type: 'key'}],
          connections: [{type: 'credential', id: 'cred_1', label: 'workspace', method: 'key'}],
        },
      }),
      {status: 200},
    )

  it('passes when the provider lists a credential connection', async () => {
    // #given
    const handle = handleWith(() => connected('anthropic'))

    // #when
    const result = await verifyCredentialGate({handle, providers: ['anthropic'], requestTimeoutMs: 1000})

    // #then
    expect(result).toEqual({success: true, data: ['anthropic']})
    expect(handle.calls[0]?.pathname).toBe('/api/integration/anthropic')
  })

  it('accepts an env connection, which V2 also resolves', async () => {
    const handle = handleWith(
      () =>
        new Response(JSON.stringify({data: {connections: [{type: 'env', name: 'ANTHROPIC_API_KEY'}]}}), {status: 200}),
    )
    const result = await verifyCredentialGate({handle, providers: ['anthropic'], requestTimeoutMs: 1000})
    expect(result.success).toBe(true)
  })

  it.each([
    ['no connections', () => new Response(JSON.stringify({data: {connections: []}}), {status: 200})],
    ['an unknown integration', () => new Response('{}', {status: 404})],
    ['a server error', () => new Response('{}', {status: 500})],
    ['a body without data', () => new Response('{}', {status: 200})],
    ['a body that is not JSON', () => new Response('not json', {status: 200})],
  ])('refuses on %s with credential-missing, naming the provider', async (_label, respond) => {
    // #given
    const handle = handleWith(respond)

    // #when
    const result = await verifyCredentialGate({handle, providers: ['anthropic'], requestTimeoutMs: 1000})

    // #then
    expect(result.success).toBe(false)
    if (result.success) return
    expect(result.error.kind).toBe('credential-missing')
    expect(result.error.providers).toEqual(['anthropic'])
    expect(result.error.message).toContain('anthropic')
  })

  it('refuses when the read cannot complete', async () => {
    const handle = handleWith(() => {
      throw new Error('ECONNREFUSED')
    })
    const result = await verifyCredentialGate({handle, providers: ['anthropic'], requestTimeoutMs: 1000})
    expect(result.success).toBe(false)
  })

  it('lists every missing provider, and encodes the provider id in the path', async () => {
    // #given one provider connected and one not
    const handle = handleWith(pathname =>
      pathname === '/api/integration/anthropic' ? connected('anthropic') : new Response('{}', {status: 404}),
    )

    // #when
    const result = await verifyCredentialGate({
      handle,
      providers: ['anthropic', 'a b/c'],
      requestTimeoutMs: 1000,
    })

    // #then
    expect(result).toMatchObject({success: false, error: {providers: ['a b/c']}})
    expect(handle.calls.map(call => call.pathname)).toContain('/api/integration/a%20b%2Fc')
  })
})

describe('verifyCredentialGate with inline authentication', () => {
  it('passes a provider whose merged config carries an inline key, without asking the server', async () => {
    // #given a server that lists no connection at all
    const handle = handleWith(() => new Response(JSON.stringify({data: {connections: []}}), {status: 200}))

    // #when
    const result = await verifyCredentialGate({
      handle,
      providers: ['anthropic'],
      configuredAuth: ['anthropic'],
      requestTimeoutMs: 1000,
    })

    // #then
    expect(result).toEqual({success: true, data: ['anthropic']})
    expect(handle.calls).toHaveLength(0)
  })

  it('still refuses a provider that has neither a connection nor an inline key', async () => {
    const handle = handleWith(() => new Response(JSON.stringify({data: {connections: []}}), {status: 200}))

    const result = await verifyCredentialGate({
      handle,
      providers: ['openai'],
      configuredAuth: ['anthropic'],
      requestTimeoutMs: 1000,
    })

    expect(result).toMatchObject({success: false, error: {kind: 'credential-missing', providers: ['openai']}})
    expect(handle.calls).toHaveLength(1)
  })
})

describe('request bounds after the headers arrive', () => {
  /** Headers now, a body that never produces a byte and never closes. */
  const stalledBody = (): Response =>
    new Response(new ReadableStream<Uint8Array>({start: () => undefined}), {status: 200})

  it('bounds a gate read whose integration JSON body stalls', async () => {
    // #given
    const handle = handleWith(stalledBody)
    const started = Date.now()

    // #when
    const result = await verifyCredentialGate({handle, providers: ['anthropic'], requestTimeoutMs: 40})

    // #then it gave up at the whole-request bound and refused, instead of waiting on the body
    expect(result).toMatchObject({success: false, error: {kind: 'credential-missing'}})
    expect(Date.now() - started).toBeLessThan(2000)
  })
})
