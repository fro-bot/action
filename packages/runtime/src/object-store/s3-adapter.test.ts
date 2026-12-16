import type {Logger} from '../shared/logger.js'
import type {ObjectStoreConfig} from './types.js'
import {Buffer} from 'node:buffer'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import {Readable} from 'node:stream'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'

import {createS3Adapter} from './s3-adapter.js'
import {isPreconditionFailedError} from './types.js'

const clientConfigs: unknown[] = []
const sentCommands: unknown[] = []
const sentOptions: unknown[] = []
const sendMock = vi.fn()

vi.mock('@aws-sdk/client-s3', () => {
  class MockS3Client {
    constructor(config: unknown) {
      clientConfigs.push(config)
    }

    async send(command: unknown, options?: unknown): Promise<unknown> {
      sentCommands.push(command)
      sentOptions.push(options)
      return sendMock(command)
    }
  }

  class MockPutObjectCommand {
    readonly input: unknown

    constructor(input: unknown) {
      this.input = input
    }
  }

  class MockGetObjectCommand {
    readonly input: unknown

    constructor(input: unknown) {
      this.input = input
    }
  }

  class MockDeleteObjectCommand {
    readonly input: unknown

    constructor(input: unknown) {
      this.input = input
    }
  }

  class MockListObjectsV2Command {
    readonly input: unknown

    constructor(input: unknown) {
      this.input = input
    }
  }

  return {
    S3Client: MockS3Client,
    PutObjectCommand: MockPutObjectCommand,
    GetObjectCommand: MockGetObjectCommand,
    DeleteObjectCommand: MockDeleteObjectCommand,
    ListObjectsV2Command: MockListObjectsV2Command,
  }
})

function createLogger(): Logger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
  }
}

// Yields a real chunk before the stream itself errors, so pipeline() has already opened
// the destination via createWriteStream and written that chunk by the time this rejects --
// mirroring a real network failure partway through an S3 GetObject transfer rather than a
// failure before any byte was ever written.
async function* partialThenFail(): AsyncGenerator<Buffer> {
  yield Buffer.from('partial-bytes-before-mid-transfer-failure')
  throw new Error('simulated mid-transfer network failure')
}

function getCommandInput(callIndex: number): Record<string, unknown> {
  const command = sentCommands[callIndex]

  if (typeof command !== 'object' || command == null || 'input' in command === false) {
    throw new Error('Expected mocked AWS command with input payload')
  }

  const {input} = command

  if (typeof input !== 'object' || input == null) {
    throw new Error('Expected mocked AWS command input object')
  }

  return input as Record<string, unknown>
}

const baseConfig: ObjectStoreConfig = {
  enabled: true,
  bucket: 'test-bucket',
  region: 'us-east-1',
  prefix: 'fro-bot-state',
}

describe('createS3Adapter', () => {
  let tempDir: string

  beforeEach(async () => {
    clientConfigs.length = 0
    sentCommands.length = 0
    sentOptions.length = 0
    sendMock.mockReset()
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'object-store-'))
  })

  afterEach(async () => {
    await fs.rm(tempDir, {recursive: true, force: true})
  })

  it('configures a custom HTTPS endpoint with path-style access', async () => {
    const logger = createLogger()

    createS3Adapter({...baseConfig, endpoint: 'https://example.r2.cloudflarestorage.com'}, logger)

    expect(clientConfigs).toHaveLength(1)
    expect(clientConfigs[0]).toMatchObject({
      endpoint: 'https://example.r2.cloudflarestorage.com',
      forcePathStyle: true,
      region: 'us-east-1',
    })
  })

  it('uses default AWS endpoint settings when no custom endpoint is provided', async () => {
    const logger = createLogger()

    createS3Adapter(baseConfig, logger)

    expect(clientConfigs).toHaveLength(1)
    expect(clientConfigs[0]).toMatchObject({region: 'us-east-1'})
    expect(clientConfigs[0]).not.toMatchObject({forcePathStyle: true})
  })

  it('defaults to aws:kms when no custom endpoint is set', async () => {
    sendMock.mockResolvedValue({})
    const logger = createLogger()
    const adapter = createS3Adapter(baseConfig, logger)
    const localPath = path.join(tempDir, 'opencode.db')
    await fs.writeFile(localPath, 'db-bytes')

    const result = await adapter.upload('fro-bot-state/github/owner/repo/sessions/opencode.db', localPath)

    expect(result.success).toBe(true)
    expect(sendMock).toHaveBeenCalledTimes(1)
    expect(getCommandInput(0)).toMatchObject({
      Bucket: 'test-bucket',
      Key: 'fro-bot-state/github/owner/repo/sessions/opencode.db',
      ServerSideEncryption: 'aws:kms',
    })
  })

  it('streams the upload from the verified file handle with an exact ContentLength, not a buffered copy', async () => {
    // #given a session database and a send that reads the body as the SDK would
    const received: Buffer[] = []
    sendMock.mockImplementation(async (command: {input: {Body: Readable}}) => {
      for await (const chunk of command.input.Body) received.push(Buffer.from(chunk as Uint8Array))
      return {}
    })
    const adapter = createS3Adapter(baseConfig, createLogger())
    const localPath = path.join(tempDir, 'opencode.db')
    await fs.writeFile(localPath, 'db-bytes-0123456789')

    // #when uploaded
    const result = await adapter.upload('fro-bot-state/github/owner/repo/sessions/opencode.db', localPath)

    // #then the body was a readable stream that yielded the file, and the length is declared from the open handle
    expect(result.success).toBe(true)
    const input = getCommandInput(0)
    expect(input.Body).toBeInstanceOf(Readable)
    expect(input.ContentLength).toBe(Buffer.byteLength('db-bytes-0123456789'))
    expect(Buffer.concat(received).toString('utf8')).toBe('db-bytes-0123456789')
  })

  it('sends IfMatch / IfNoneMatch on a conditional upload, and neither on a plain one', async () => {
    // #given
    sendMock.mockResolvedValue({})
    const adapter = createS3Adapter(baseConfig, createLogger())
    const localPath = path.join(tempDir, 'opencode.db')
    await fs.writeFile(localPath, 'db')

    // #when uploaded plainly, with a match, and create-only
    await adapter.upload('k', localPath)
    await adapter.upload('k', localPath, {ifMatch: '"etag-1"'})
    await adapter.upload('k', localPath, {ifNoneMatch: '*'})

    // #then each command carries only its own condition
    expect(getCommandInput(0)).toMatchObject({IfMatch: undefined, IfNoneMatch: undefined})
    expect(getCommandInput(1)).toMatchObject({IfMatch: '"etag-1"', IfNoneMatch: undefined})
    expect(getCommandInput(2)).toMatchObject({IfMatch: undefined, IfNoneMatch: '*'})
  })

  it.each([
    ['412 PreconditionFailed', {Code: 'PreconditionFailed', httpStatusCode: 412}],
    ['409 ConditionalRequestConflict', {Code: 'ConditionalRequestConflict', httpStatusCode: 409}],
  ])('maps a %s on a conditional upload to a distinguishable error without a warning', async (_label, failure) => {
    // #given S3 refuses the write
    sendMock.mockRejectedValue(
      Object.assign(new Error('The condition did not hold'), {
        Code: failure.Code,
        $metadata: {httpStatusCode: failure.httpStatusCode},
        name: failure.Code,
      }),
    )
    const logger = createLogger()
    const adapter = createS3Adapter(baseConfig, logger)
    const localPath = path.join(tempDir, 'opencode.db')
    await fs.writeFile(localPath, 'db')

    // #when
    const result = await adapter.upload('k', localPath, {ifMatch: '"etag-1"'})

    // #then the caller can tell it from a transport failure, and the adapter did not log it as one
    expect(result.success).toBe(false)
    expect(result.success === false && isPreconditionFailedError(result.error)).toBe(true)
    expect(logger.warning).not.toHaveBeenCalled()
  })

  it('does not treat other failures of a conditional upload as a precondition failure, and still warns', async () => {
    // #given
    sendMock.mockRejectedValue(
      Object.assign(new Error('slow down'), {Code: 'SlowDown', $metadata: {httpStatusCode: 503}, name: 'SlowDown'}),
    )
    const logger = createLogger()
    const adapter = createS3Adapter(baseConfig, logger)
    const localPath = path.join(tempDir, 'opencode.db')
    await fs.writeFile(localPath, 'db')

    // #when
    const result = await adapter.upload('k', localPath, {ifMatch: '"etag-1"'})

    // #then
    expect(result.success === false && isPreconditionFailedError(result.error)).toBe(false)
    expect(logger.warning).toHaveBeenCalledTimes(1)
  })

  it('has no size cap: a file larger than 1 GiB (sparse) is streamed, not refused', async () => {
    // #given a sparse 1.5 GiB file, which a buffered read with a 1 GiB cap would have refused
    sendMock.mockResolvedValue({})
    const adapter = createS3Adapter(baseConfig, createLogger())
    const localPath = path.join(tempDir, 'opencode.db')
    await fs.writeFile(localPath, '')
    await fs.truncate(localPath, 1.5 * 1024 * 1024 * 1024)

    // #when uploaded
    const result = await adapter.upload('fro-bot-state/github/owner/repo/sessions/opencode.db', localPath)

    // #then it is sent as a stream of the full length, with nothing read into memory
    expect(result.success).toBe(true)
    const input = getCommandInput(0)
    expect(input.ContentLength).toBe(1.5 * 1024 * 1024 * 1024)
    expect(input.Body).toBeInstanceOf(Readable)
  })

  it('refuses to upload a symlink and sends nothing', async () => {
    // #given a session file that is a symlink to a runner-owned secret (planted where a database belongs)
    sendMock.mockResolvedValue({})
    const adapter = createS3Adapter(baseConfig, createLogger())
    const secret = path.join(tempDir, 'secret.txt')
    await fs.writeFile(secret, 'runner secret')
    const localPath = path.join(tempDir, 'opencode.db')
    await fs.symlink(secret, localPath)

    // #when uploaded
    const result = await adapter.upload('fro-bot-state/github/owner/repo/sessions/opencode.db', localPath)

    // #then it fails and no request was made
    expect(result.success).toBe(false)
    expect(sendMock).not.toHaveBeenCalled()
  })

  it('defaults to AES256 when custom endpoint is set', async () => {
    sendMock.mockResolvedValue({})
    const logger = createLogger()
    const adapter = createS3Adapter({...baseConfig, endpoint: 'https://example.r2.cloudflarestorage.com'}, logger)
    const localPath = path.join(tempDir, 'opencode.db')
    await fs.writeFile(localPath, 'db-bytes')

    const result = await adapter.upload('fro-bot-state/github/owner/repo/sessions/opencode.db', localPath)

    expect(result.success).toBe(true)
    expect(getCommandInput(0)).toMatchObject({ServerSideEncryption: 'AES256'})
  })

  it('respects explicit sseEncryption equals AES256 override even without custom endpoint', async () => {
    sendMock.mockResolvedValue({})
    const logger = createLogger()
    const adapter = createS3Adapter({...baseConfig, sseEncryption: 'AES256'}, logger)
    const localPath = path.join(tempDir, 'opencode.db')
    await fs.writeFile(localPath, 'db-bytes')

    const result = await adapter.upload('fro-bot-state/github/owner/repo/sessions/opencode.db', localPath)

    expect(result.success).toBe(true)
    expect(getCommandInput(0)).toMatchObject({ServerSideEncryption: 'AES256'})
  })

  it('respects explicit sseEncryption equals aws:kms override even with custom endpoint', async () => {
    sendMock.mockResolvedValue({})
    const logger = createLogger()
    const adapter = createS3Adapter(
      {...baseConfig, endpoint: 'https://example.r2.cloudflarestorage.com', sseEncryption: 'aws:kms'},
      logger,
    )
    const localPath = path.join(tempDir, 'opencode.db')
    await fs.writeFile(localPath, 'db-bytes')

    const result = await adapter.upload('fro-bot-state/github/owner/repo/sessions/opencode.db', localPath)

    expect(result.success).toBe(true)
    expect(getCommandInput(0)).toMatchObject({ServerSideEncryption: 'aws:kms'})
  })

  it('includes SSEKMSKeyId when sseEncryption equals aws:kms and sseKmsKeyId is set', async () => {
    sendMock.mockResolvedValue({})
    const logger = createLogger()
    const adapter = createS3Adapter({...baseConfig, sseEncryption: 'aws:kms', sseKmsKeyId: 'kms-key-123'}, logger)
    const localPath = path.join(tempDir, 'opencode.db')
    await fs.writeFile(localPath, 'db-bytes')

    const result = await adapter.upload('fro-bot-state/github/owner/repo/sessions/opencode.db', localPath)

    expect(result.success).toBe(true)
    expect(getCommandInput(0)).toMatchObject({
      SSEKMSKeyId: 'kms-key-123',
      ServerSideEncryption: 'aws:kms',
    })
  })

  it('omits SSEKMSKeyId when sseEncryption equals AES256 even if sseKmsKeyId is set', async () => {
    sendMock.mockResolvedValue({})
    const logger = createLogger()
    const adapter = createS3Adapter({...baseConfig, sseEncryption: 'AES256', sseKmsKeyId: 'kms-key-123'}, logger)
    const localPath = path.join(tempDir, 'opencode.db')
    await fs.writeFile(localPath, 'db-bytes')

    const result = await adapter.upload('fro-bot-state/github/owner/repo/sessions/opencode.db', localPath)

    expect(result.success).toBe(true)
    expect(getCommandInput(0)).toMatchObject({ServerSideEncryption: 'AES256'})
    expect(getCommandInput(0)).not.toHaveProperty('SSEKMSKeyId')
  })

  it('sets ExpectedBucketOwner when configured', async () => {
    sendMock.mockResolvedValue({})
    const logger = createLogger()
    const adapter = createS3Adapter({...baseConfig, expectedBucketOwner: '123456789012'}, logger)
    const localPath = path.join(tempDir, 'opencode.db')
    await fs.writeFile(localPath, 'db-bytes')

    const result = await adapter.upload('fro-bot-state/github/owner/repo/sessions/opencode.db', localPath)

    expect(result.success).toBe(true)
    expect(getCommandInput(0)).toMatchObject({ExpectedBucketOwner: '123456789012'})
  })

  it('redacts signed S3 errors before logging and returns an error result', async () => {
    const logger = createLogger()
    const localPath = path.join(tempDir, 'opencode.db')
    await fs.writeFile(localPath, 'db-bytes')
    sendMock.mockRejectedValue(
      Object.assign(new Error('request failed X-Amz-Signature=abc123 Authorization=Bearer secret-token'), {
        Code: 'AccessDenied',
        $metadata: {httpStatusCode: 403},
        name: 'S3ServiceException',
      }),
    )
    const adapter = createS3Adapter(baseConfig, logger)

    const result = await adapter.upload('fro-bot-state/github/owner/repo/sessions/opencode.db', localPath)

    expect(result.success).toBe(false)
    expect(logger.warning).toHaveBeenCalledTimes(1)
    const context = vi.mocked(logger.warning).mock.calls[0]?.[1]
    expect(context).toMatchObject({
      errorCode: 'AccessDenied',
      errorName: 'S3ServiceException',
      httpStatusCode: 403,
    })
    expect(String(context?.message)).not.toContain('abc123')
    expect(String(context?.message)).not.toContain('secret-token')
  })

  it('lists all keys under a prefix across paginated responses', async () => {
    sendMock
      .mockResolvedValueOnce({
        Contents: [{Key: 'fro-bot-state/github/owner/repo/sessions/opencode.db'}],
        IsTruncated: true,
        NextContinuationToken: 'page-2',
      })
      .mockResolvedValueOnce({
        Contents: [{Key: 'fro-bot-state/github/owner/repo/sessions/opencode.db-wal'}],
        IsTruncated: false,
      })
    const logger = createLogger()
    const adapter = createS3Adapter(baseConfig, logger)

    const result = await adapter.list('fro-bot-state/github/owner/repo/sessions/')

    expect(result.success).toBe(true)
    expect(result.success && result.data).toEqual([
      'fro-bot-state/github/owner/repo/sessions/opencode.db',
      'fro-bot-state/github/owner/repo/sessions/opencode.db-wal',
    ])
    expect(sendMock).toHaveBeenCalledTimes(2)
    expect(getCommandInput(1)).toMatchObject({ContinuationToken: 'page-2'})
  })

  it('fails a required-complete listing that ends on a truncated page with no continuation token', async () => {
    sendMock.mockResolvedValueOnce({Contents: [{Key: 'p/opencode.db-wal'}], IsTruncated: true})
    const adapter = createS3Adapter(baseConfig, createLogger())

    const result = await adapter.list('p/', {requireComplete: true})

    expect(result.success).toBe(false)
  })

  it('fails a required-complete listing that hits the iteration cap', async () => {
    sendMock.mockResolvedValue({Contents: [{Key: 'p/other'}], IsTruncated: true, NextContinuationToken: 'next'})
    const adapter = createS3Adapter(baseConfig, createLogger())

    const result = await adapter.list('p/', {requireComplete: true})

    expect(result.success).toBe(false)
  })

  it('still returns the partial keys of a cut-short listing when completeness is not required', async () => {
    sendMock.mockResolvedValueOnce({Contents: [{Key: 'p/opencode.db-wal'}], IsTruncated: true})
    const adapter = createS3Adapter(baseConfig, createLogger())

    const result = await adapter.list('p/')

    expect(result.success && result.data).toEqual(['p/opencode.db-wal'])
  })

  it('downloads objects without throwing on S3 errors', async () => {
    sendMock.mockResolvedValue({Body: Readable.from(['downloaded bytes'])})
    const logger = createLogger()
    const adapter = createS3Adapter(baseConfig, logger)
    const localPath = path.join(tempDir, 'download', 'opencode.db')

    const result = await adapter.download('fro-bot-state/github/owner/repo/sessions/opencode.db', localPath)

    expect(result.success).toBe(true)
    await expect(fs.readFile(localPath, 'utf8')).resolves.toBe('downloaded bytes')
  })

  it('returns the ETag of the downloaded object', async () => {
    sendMock.mockResolvedValue({Body: Readable.from(['bytes']), ETag: '"etag-7"'})
    const adapter = createS3Adapter(baseConfig, createLogger())

    const result = await adapter.download('k', path.join(tempDir, 'download', 'opencode.db'))

    expect(result.success && result.data?.etag).toBe('"etag-7"')
  })

  it('removes the partial file left by a mid-transfer download failure, rather than leaving a truncated file on disk', async () => {
    // #given a response body that yields real bytes before the stream itself errors
    sendMock.mockResolvedValue({Body: Readable.from(partialThenFail())})
    const logger = createLogger()
    const adapter = createS3Adapter(baseConfig, logger)
    const localPath = path.join(tempDir, 'download', 'opencode.db')

    // #when downloading
    const result = await adapter.download('fro-bot-state/github/owner/repo/sessions/opencode.db', localPath)

    // #then the download reports failure, and — the property this test exists to pin — no
    // partial file is left behind for a caller to later mistake for a usable database
    expect(result.success).toBe(false)
    await expect(fs.access(localPath)).rejects.toThrow()
  })

  it('leaves a pre-existing local file at the download target path untouched when the GetObjectCommand call itself rejects before any write begins', async () => {
    // #given the S3 call fails before a response (and therefore before createWriteStream)
    // is ever reached -- the counterpart case to the mid-transfer test above, pinning that
    // cleanup is scoped to files this exact pipeline() call opened, not applied broadly
    sendMock.mockRejectedValue(new Error('ECONNREFUSED'))
    const logger = createLogger()
    const adapter = createS3Adapter(baseConfig, logger)
    const localPath = path.join(tempDir, 'download', 'opencode.db')
    await fs.mkdir(path.dirname(localPath), {recursive: true})
    await fs.writeFile(localPath, 'pre-existing-legitimate-local-database')

    // #when downloading
    const result = await adapter.download('fro-bot-state/github/owner/repo/sessions/opencode.db', localPath)

    // #then the download reports failure, and the pre-existing local file this attempt
    // never got far enough to write to is left completely untouched
    expect(result.success).toBe(false)
    await expect(fs.readFile(localPath, 'utf8')).resolves.toBe('pre-existing-legitimate-local-database')
  })

  it('conditionally uploads object data and returns the etag on success', async () => {
    // #given
    sendMock.mockResolvedValue({ETag: 'etag-123'})
    const logger = createLogger()
    const adapter = createS3Adapter(baseConfig, logger)
    const conditionalPut = adapter.conditionalPut

    if (conditionalPut == null) {
      throw new Error('Expected conditionalPut to be defined')
    }

    // #when
    const result = await conditionalPut(
      'fro-bot-state/github/owner/repo/locks/repo.json',
      JSON.stringify({holder_id: 'gateway-1'}),
      {ifNoneMatch: '*'},
    )

    // #then
    expect(result.success).toBe(true)
    expect(result.success === true ? result.data : undefined).toEqual({etag: 'etag-123'})
    expect(getCommandInput(0)).toMatchObject({
      Body: JSON.stringify({holder_id: 'gateway-1'}),
      IfNoneMatch: '*',
      Key: 'fro-bot-state/github/owner/repo/locks/repo.json',
    })
  })

  it('includes requested tagging metadata in the AWS conditional-write command', async () => {
    // #given
    sendMock.mockResolvedValue({ETag: 'etag-123'})
    const logger = createLogger()
    const adapter = createS3Adapter(baseConfig, logger)
    const conditionalPut = adapter.conditionalPut

    if (conditionalPut == null) {
      throw new Error('Expected conditionalPut to be defined')
    }

    // #when
    const result = await conditionalPut(
      'fro-bot-state/github/owner/repo/runs/run-1.json',
      JSON.stringify({status: 'terminal'}),
      {ifNoneMatch: '*', tagging: 'lifecycle=run-state-terminal'},
    )

    // #then
    expect(result.success).toBe(true)
    expect(getCommandInput(0)).toMatchObject({
      Tagging: 'lifecycle=run-state-terminal',
    })
  })

  it('omits tagging metadata from the command when using a custom endpoint', async () => {
    // #given
    sendMock.mockResolvedValue({ETag: 'etag-123'})
    const logger = createLogger()
    const adapter = createS3Adapter({...baseConfig, endpoint: 'https://example.r2.cloudflarestorage.com'}, logger)
    const conditionalPut = adapter.conditionalPut

    if (conditionalPut == null) {
      throw new Error('Expected conditionalPut to be defined')
    }

    // #when
    const result = await conditionalPut(
      'fro-bot-state/github/owner/repo/runs/run-1.json',
      JSON.stringify({status: 'terminal'}),
      {ifNoneMatch: '*', tagging: 'lifecycle=run-state-terminal'},
    )

    // #then
    expect(result.success).toBe(true)
    expect(getCommandInput(0)).not.toHaveProperty('Tagging')
  })

  it('omits tagging metadata when the caller provides none', async () => {
    // #given
    sendMock.mockResolvedValue({ETag: 'etag-123'})
    const logger = createLogger()
    const adapter = createS3Adapter(baseConfig, logger)
    const conditionalPut = adapter.conditionalPut

    if (conditionalPut == null) {
      throw new Error('Expected conditionalPut to be defined')
    }

    // #when
    const result = await conditionalPut('fro-bot-state/github/owner/repo/locks/repo.json', '{}', {
      ifNoneMatch: '*',
    })

    // #then
    expect(result.success).toBe(true)
    expect(getCommandInput(0)).not.toHaveProperty('Tagging')
  })

  it('treats an empty tagging value as absent rather than emitting an invalid header', async () => {
    // #given
    sendMock.mockResolvedValue({ETag: 'etag-123'})
    const logger = createLogger()
    const adapter = createS3Adapter(baseConfig, logger)
    const conditionalPut = adapter.conditionalPut

    if (conditionalPut == null) {
      throw new Error('Expected conditionalPut to be defined')
    }

    // #when
    const result = await conditionalPut('fro-bot-state/github/owner/repo/locks/repo.json', '{}', {
      ifNoneMatch: '*',
      tagging: '',
    })

    // #then
    expect(result.success).toBe(true)
    expect(getCommandInput(0)).not.toHaveProperty('Tagging')
  })

  it('returns an error when conditional upload hits a precondition failure', async () => {
    // #given
    sendMock.mockRejectedValue(
      Object.assign(new Error('precondition failed'), {
        Code: 'PreconditionFailed',
        $metadata: {httpStatusCode: 412},
        name: 'S3ServiceException',
      }),
    )
    const logger = createLogger()
    const adapter = createS3Adapter(baseConfig, logger)
    const conditionalPut = adapter.conditionalPut

    if (conditionalPut == null) {
      throw new Error('Expected conditionalPut to be defined')
    }

    // #when
    const result = await conditionalPut('fro-bot-state/github/owner/repo/locks/repo.json', '{}', {ifNoneMatch: '*'})

    // #then
    expect(result.success).toBe(false)
    expect(result.success === false ? result.error : undefined).toBeInstanceOf(Error)
  })

  it('passes the abort signal to the SDK for conditionalPut, and nothing without one', async () => {
    // #given
    sendMock.mockResolvedValue({ETag: 'etag-123'})
    const adapter = createS3Adapter(baseConfig, createLogger())
    const controller = new AbortController()

    // #when a signal is given, and when none is
    await adapter.conditionalPut?.('k', '{}', {ifMatch: 'etag-1', signal: controller.signal})
    await adapter.conditionalPut?.('k', '{}', {ifMatch: 'etag-1'})

    // #then only the first call carries `abortSignal`, and the signal is never part of the command input
    expect(sentOptions).toEqual([{abortSignal: controller.signal}, undefined])
    expect(getCommandInput(0)).not.toHaveProperty('signal')
    expect(getCommandInput(0)).not.toHaveProperty('abortSignal')
  })

  it('maps an aborted conditionalPut to an error', async () => {
    // #given the SDK rejects the aborted request
    sendMock.mockRejectedValue(Object.assign(new Error('Request aborted'), {name: 'AbortError'}))
    const adapter = createS3Adapter(baseConfig, createLogger())
    const controller = new AbortController()
    controller.abort()

    // #when
    const result = await adapter.conditionalPut?.('k', '{}', {ifMatch: 'etag-1', signal: controller.signal})

    // #then it settles as an error rather than rejecting
    expect(result?.success).toBe(false)
    expect(result?.success === false ? result.error : undefined).toBeInstanceOf(Error)
    expect(sentOptions).toEqual([{abortSignal: controller.signal}])
  })

  it('conditionally deletes an object when the etag matches', async () => {
    // #given
    sendMock.mockResolvedValue({})
    const logger = createLogger()
    const adapter = createS3Adapter(baseConfig, logger)
    const conditionalDelete = adapter.conditionalDelete

    if (conditionalDelete == null) {
      throw new Error('Expected conditionalDelete to be defined')
    }

    // #when
    const result = await conditionalDelete('fro-bot-state/github/owner/repo/locks/repo.json', {ifMatch: 'etag-123'})

    // #then
    expect(result.success).toBe(true)
    expect(getCommandInput(0)).toMatchObject({
      IfMatch: 'etag-123',
      Key: 'fro-bot-state/github/owner/repo/locks/repo.json',
    })
  })

  it('returns an error when conditional delete etag does not match', async () => {
    // #given
    sendMock.mockRejectedValue(
      Object.assign(new Error('precondition failed'), {
        Code: 'PreconditionFailed',
        $metadata: {httpStatusCode: 412},
        name: 'S3ServiceException',
      }),
    )
    const logger = createLogger()
    const adapter = createS3Adapter(baseConfig, logger)
    const conditionalDelete = adapter.conditionalDelete

    if (conditionalDelete == null) {
      throw new Error('Expected conditionalDelete to be defined')
    }

    // #when
    const result = await conditionalDelete('fro-bot-state/github/owner/repo/locks/repo.json', {ifMatch: 'wrong-etag'})

    // #then
    expect(result.success).toBe(false)
    expect(result.success === false ? result.error : undefined).toBeInstanceOf(Error)
  })

  it('reads object data and etag together', async () => {
    // #given
    sendMock.mockResolvedValue({Body: Readable.from(['{"phase":"PENDING"}']), ETag: 'etag-456'})
    const logger = createLogger()
    const adapter = createS3Adapter(baseConfig, logger)
    const getObject = adapter.getObject

    if (getObject == null) {
      throw new Error('Expected getObject to be defined')
    }

    // #when
    const result = await getObject('fro-bot-state/github/owner/repo/runs/run-1.json')

    // #then
    expect(result.success).toBe(true)
    expect(result.success === true ? result.data : undefined).toEqual({
      data: '{"phase":"PENDING"}',
      etag: 'etag-456',
    })
  })

  it('passes the abort signal to the SDK for getObject and conditionalDelete, and nothing without one', async () => {
    // #given
    sendMock.mockResolvedValueOnce({Body: Readable.from(['{}']), ETag: 'etag-1'}).mockResolvedValue({})
    const adapter = createS3Adapter(baseConfig, createLogger())
    const controller = new AbortController()

    // #when
    await adapter.getObject?.('k', {signal: controller.signal})
    await adapter.conditionalDelete?.('k', {ifMatch: 'etag-1', signal: controller.signal})
    await adapter.conditionalDelete?.('k', {ifMatch: 'etag-1'})

    // #then
    expect(sentOptions).toEqual([{abortSignal: controller.signal}, {abortSignal: controller.signal}, undefined])
  })

  it('aborts an in-progress body read instead of hanging', async () => {
    // #given a response whose body never ends
    const body = new Readable({read() {}})
    sendMock.mockResolvedValue({Body: body, ETag: 'etag-1'})
    const adapter = createS3Adapter(baseConfig, createLogger())
    const controller = new AbortController()

    // #when the read starts and the signal then aborts
    const pending = adapter.getObject?.('k', {signal: controller.signal})
    await new Promise(resolve => setTimeout(resolve, 5))
    controller.abort()
    const result = await pending

    // #then the read settles as an error and the stream is torn down
    expect(result?.success).toBe(false)
    expect(body.destroyed).toBe(true)
  })

  it('returns an error when getting a missing object', async () => {
    // #given
    sendMock.mockRejectedValue(
      Object.assign(new Error('not found'), {
        Code: 'NoSuchKey',
        $metadata: {httpStatusCode: 404},
        name: 'S3ServiceException',
      }),
    )
    const logger = createLogger()
    const adapter = createS3Adapter(baseConfig, logger)
    const getObject = adapter.getObject

    if (getObject == null) {
      throw new Error('Expected getObject to be defined')
    }

    // #when
    const result = await getObject('fro-bot-state/github/owner/repo/runs/missing.json')

    // #then
    expect(result.success).toBe(false)
    expect(result.success === false ? result.error : undefined).toBeInstanceOf(Error)
  })

  // P2: verify adapter wiring — NoSuchKey SDK error threads errorCode AND errorName through
  it('getObject on NoSuchKey SDK error returns structured errorCode and errorName', async () => {
    // #given — AWS SDK v3 shape: .Code carries the XML code, .name carries the exception class name
    sendMock.mockRejectedValue(
      Object.assign(new Error('The specified key does not exist.'), {
        Code: 'NoSuchKey',
        name: 'NoSuchKey',
        $metadata: {httpStatusCode: 404},
      }),
    )
    const logger = createLogger()
    const adapter = createS3Adapter(baseConfig, logger)
    const getObject = adapter.getObject

    if (getObject == null) {
      throw new Error('Expected getObject to be defined')
    }

    // #when
    const result = await getObject('fro-bot-state/github/owner/repo/runs/missing.json')

    // #then
    expect(result.success).toBe(false)
    if (result.success === true) return
    const error = result.error as {code?: string; errorCode?: string; errorName?: string; httpStatusCode?: number}
    expect(error.code).toBe('OBJECT_STORE_OPERATION_ERROR')
    expect(error.errorCode).toBe('NoSuchKey')
    expect(error.errorName).toBe('NoSuchKey')
    expect(error.httpStatusCode).toBe(404)
  })

  it('passes credentials to S3Client when credentials are provided in config', () => {
    // #given
    const credentials = {
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    }
    const configWithCredentials: ObjectStoreConfig = {...baseConfig, credentials}
    clientConfigs.length = 0

    // #when
    createS3Adapter(configWithCredentials, createLogger())

    // #then
    expect(clientConfigs).toHaveLength(1)
    expect(clientConfigs[0]).toHaveProperty('credentials', credentials)
  })

  it('does not set credentials on S3Client when credentials are absent in config', () => {
    // #given
    const configWithoutCredentials: ObjectStoreConfig = {...baseConfig}
    clientConfigs.length = 0

    // #when
    createS3Adapter(configWithoutCredentials, createLogger())

    // #then
    expect(clientConfigs).toHaveLength(1)
    expect(clientConfigs[0]).not.toHaveProperty('credentials')
  })

  it('passes credentials to S3Client constructor when endpoint and credentials are both set', () => {
    // #given — custom endpoint (e.g. Cloudflare R2) with explicit credentials
    const config: ObjectStoreConfig = {
      ...baseConfig,
      endpoint: 'https://r2.cloudflarestorage.com',
      credentials: {
        accessKeyId: 'AKIA...',
        secretAccessKey: 'wJal...',
      },
    }
    clientConfigs.length = 0

    // #when
    createS3Adapter(config, createLogger())

    // #then — both endpoint config and credentials must be forwarded together
    expect(clientConfigs).toHaveLength(1)
    expect(clientConfigs[0]).toMatchObject({
      endpoint: 'https://r2.cloudflarestorage.com',
      forcePathStyle: true,
      credentials: {accessKeyId: 'AKIA...', secretAccessKey: 'wJal...'},
    })
  })

  // ── listWithMetadata ──────────────────────────────────────────────────────

  describe('listWithMetadata', () => {
    it('returns key+lastModified pairs from a single-page response', async () => {
      // #given
      const now = new Date('2026-06-25T10:00:00.000Z')
      const later = new Date('2026-06-25T11:00:00.000Z')
      sendMock.mockResolvedValueOnce({
        Contents: [
          {Key: 'prefix/run-a.json', LastModified: now},
          {Key: 'prefix/run-b.json', LastModified: later},
        ],
        IsTruncated: false,
      })
      const logger = createLogger()
      const adapter = createS3Adapter(baseConfig, logger)
      const listWithMetadata = adapter.listWithMetadata

      if (listWithMetadata == null) {
        throw new Error('Expected listWithMetadata to be defined on S3 adapter')
      }

      // #when
      const result = await listWithMetadata('prefix/')

      // #then
      expect(result.success).toBe(true)
      expect(result.success === true ? result.data : undefined).toEqual([
        {key: 'prefix/run-a.json', lastModified: now},
        {key: 'prefix/run-b.json', lastModified: later},
      ])
    })

    it('paginates across continuation tokens like list()', async () => {
      // #given — two pages
      const t1 = new Date('2026-06-25T09:00:00.000Z')
      const t2 = new Date('2026-06-25T10:00:00.000Z')
      sendMock
        .mockResolvedValueOnce({
          Contents: [{Key: 'prefix/run-a.json', LastModified: t1}],
          IsTruncated: true,
          NextContinuationToken: 'page-2',
        })
        .mockResolvedValueOnce({
          Contents: [{Key: 'prefix/run-b.json', LastModified: t2}],
          IsTruncated: false,
        })
      const logger = createLogger()
      const adapter = createS3Adapter(baseConfig, logger)
      const listWithMetadata = adapter.listWithMetadata

      if (listWithMetadata == null) {
        throw new Error('Expected listWithMetadata to be defined on S3 adapter')
      }

      // #when
      const result = await listWithMetadata('prefix/')

      // #then — both pages merged
      expect(result.success).toBe(true)
      expect(result.success === true ? result.data : undefined).toEqual([
        {key: 'prefix/run-a.json', lastModified: t1},
        {key: 'prefix/run-b.json', lastModified: t2},
      ])
      expect(sendMock).toHaveBeenCalledTimes(2)
      expect(getCommandInput(1)).toMatchObject({ContinuationToken: 'page-2'})
    })

    it('skips entries missing Key', async () => {
      // #given — one entry has no Key
      const t = new Date('2026-06-25T10:00:00.000Z')
      sendMock.mockResolvedValueOnce({
        Contents: [
          {LastModified: t}, // no Key
          {Key: 'prefix/run-b.json', LastModified: t},
        ],
        IsTruncated: false,
      })
      const logger = createLogger()
      const adapter = createS3Adapter(baseConfig, logger)
      const listWithMetadata = adapter.listWithMetadata

      if (listWithMetadata == null) {
        throw new Error('Expected listWithMetadata to be defined on S3 adapter')
      }

      // #when
      const result = await listWithMetadata('prefix/')

      // #then — only the entry with both Key and LastModified is returned
      expect(result.success).toBe(true)
      expect(result.success === true ? result.data : undefined).toEqual([{key: 'prefix/run-b.json', lastModified: t}])
    })

    it('skips entries missing LastModified', async () => {
      // #given — one entry has no LastModified
      const t = new Date('2026-06-25T10:00:00.000Z')
      sendMock.mockResolvedValueOnce({
        Contents: [
          {Key: 'prefix/run-a.json'}, // no LastModified
          {Key: 'prefix/run-b.json', LastModified: t},
        ],
        IsTruncated: false,
      })
      const logger = createLogger()
      const adapter = createS3Adapter(baseConfig, logger)
      const listWithMetadata = adapter.listWithMetadata

      if (listWithMetadata == null) {
        throw new Error('Expected listWithMetadata to be defined on S3 adapter')
      }

      // #when
      const result = await listWithMetadata('prefix/')

      // #then — only the entry with both Key and LastModified is returned
      expect(result.success).toBe(true)
      expect(result.success === true ? result.data : undefined).toEqual([{key: 'prefix/run-b.json', lastModified: t}])
    })

    it('returns err when S3 throws', async () => {
      // #given
      sendMock.mockRejectedValue(
        Object.assign(new Error('access denied'), {
          Code: 'AccessDenied',
          $metadata: {httpStatusCode: 403},
          name: 'S3ServiceException',
        }),
      )
      const logger = createLogger()
      const adapter = createS3Adapter(baseConfig, logger)
      const listWithMetadata = adapter.listWithMetadata

      if (listWithMetadata == null) {
        throw new Error('Expected listWithMetadata to be defined on S3 adapter')
      }

      // #when
      const result = await listWithMetadata('prefix/')

      // #then
      expect(result.success).toBe(false)
      expect(result.success === false ? result.error : undefined).toBeInstanceOf(Error)
      expect(logger.warning).toHaveBeenCalledTimes(1)
    })

    it('returns an empty array when Contents is empty', async () => {
      // #given
      sendMock.mockResolvedValueOnce({Contents: [], IsTruncated: false})
      const logger = createLogger()
      const adapter = createS3Adapter(baseConfig, logger)
      const listWithMetadata = adapter.listWithMetadata

      if (listWithMetadata == null) {
        throw new Error('Expected listWithMetadata to be defined on S3 adapter')
      }

      // #when
      const result = await listWithMetadata('prefix/')

      // #then
      expect(result.success).toBe(true)
      expect(result.success === true ? result.data : undefined).toEqual([])
    })
  })
})
