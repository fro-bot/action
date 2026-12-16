import type {Logger} from '../shared/logger.js'
import {Buffer} from 'node:buffer'
import * as fs from 'node:fs'
import * as fsp from 'node:fs/promises'
import * as path from 'node:path'
import {Readable} from 'node:stream'
import {pipeline} from 'node:stream/promises'
import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import {toErrorMessage} from '../shared/errors.js'
import {openVerifiedReadStream} from '../shared/safe-read.js'
import {err, ok} from '../shared/types.js'
import {getEffectiveEncryption} from './encryption.js'
import {sanitizeS3ErrorMessage} from './sanitize-s3-error.js'
import {
  createObjectStoreOperationError,
  isPreconditionFailedError,
  type ObjectStoreAdapter,
  type ObjectStoreConfig,
} from './types.js'

/** `conditional` marks a write whose precondition failing is an expected outcome the caller reports, so it is not logged as a failure. */
function logS3Error(logger: Logger, operation: string, error: unknown, conditional = false): Error {
  const errorCode = typeof error === 'object' && error != null && 'Code' in error ? String(error.Code) : undefined
  const errorName = error instanceof Error ? error.name : 'UnknownError'
  const httpStatusCode =
    typeof error === 'object' &&
    error != null &&
    '$metadata' in error &&
    typeof error.$metadata === 'object' &&
    error.$metadata != null &&
    'httpStatusCode' in error.$metadata
      ? Number(error.$metadata.httpStatusCode)
      : undefined
  const message = sanitizeS3ErrorMessage(toErrorMessage(error))

  const operationError = createObjectStoreOperationError(`Object store ${operation} failed: ${message}`, {
    errorCode,
    errorName,
    httpStatusCode,
  })

  if (conditional && isPreconditionFailedError(operationError)) {
    logger.info(`Object store ${operation} precondition not met`, {errorCode, errorName, httpStatusCode})
  } else {
    logger.warning(`Object store ${operation} failed`, {
      errorCode,
      errorName,
      httpStatusCode,
      message,
    })
  }

  return operationError
}

/** Extra `client.send` arguments carrying the abort signal; empty without one so unrelated calls are unchanged. */
function abortOptions(signal: AbortSignal | undefined): [{abortSignal: AbortSignal}] | [] {
  return signal === undefined ? [] : [{abortSignal: signal}]
}

/** Destroys the body stream when `signal` aborts, which makes an in-progress read reject instead of hanging. */
function destroyOnAbort(body: Readable, signal: AbortSignal | undefined): () => void {
  if (signal === undefined) return () => {}
  const onAbort = (): void => {
    body.destroy(new Error('Object store read aborted'))
  }
  if (signal.aborted) {
    onAbort()
    return () => {}
  }
  signal.addEventListener('abort', onAbort, {once: true})
  return () => signal.removeEventListener('abort', onAbort)
}

async function readResponseBody(body: unknown, signal?: AbortSignal): Promise<string> {
  if (body instanceof Readable) {
    const chunks: Buffer[] = []
    const stopWatching = destroyOnAbort(body, signal)
    try {
      for await (const chunk of body) {
        if (typeof chunk === 'string') {
          chunks.push(Buffer.from(chunk))
          continue
        }

        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array))
      }
    } finally {
      stopWatching()
    }

    return Buffer.concat(chunks).toString('utf8')
  }

  if (typeof body === 'object' && body != null && 'transformToString' in body) {
    const transformToString = body.transformToString
    if (typeof transformToString === 'function') {
      return String(await transformToString.call(body))
    }
  }

  throw createObjectStoreOperationError('Object store getObject failed: response body was not readable')
}

function normalizeEtag(etag: string | undefined, operation: string): string {
  if (etag == null || etag.length === 0) {
    throw createObjectStoreOperationError(`Object store ${operation} failed: missing ETag in response`)
  }

  return etag
}

const S3_MAX_ATTEMPTS = 3
const S3_LIST_MAX_ITERATIONS = 100

function toRegion(config: ObjectStoreConfig): string | undefined {
  return config.region.length > 0 ? config.region : undefined
}

function createClient(config: ObjectStoreConfig): S3Client {
  const maxAttempts = S3_MAX_ATTEMPTS
  const region = toRegion(config)

  if (config.endpoint != null) {
    return new S3Client({
      endpoint: config.endpoint,
      forcePathStyle: true,
      maxAttempts,
      region,
      ...(config.credentials == null ? {} : {credentials: config.credentials}),
    })
  }

  return new S3Client({
    maxAttempts,
    region,
    ...(config.credentials == null ? {} : {credentials: config.credentials}),
  })
}

export function createS3Adapter(config: ObjectStoreConfig, logger: Logger): ObjectStoreAdapter {
  const client = createClient(config)
  const effectiveEncryption = getEffectiveEncryption(config)

  return {
    upload: async (key, localPath, condition) => {
      logger.debug('Uploading object store file', {key, localPath})

      let stream: Readable | undefined
      try {
        // Streamed from a verified handle: a symlink or special file planted where a session file belongs (by a sandbox
        // user, for example) is refused rather than uploaded, and the handle that was checked is the one that is read. The
        // length comes from that same handle, so the SDK need not re-stat a path.
        const verified = await openVerifiedReadStream(localPath)
        stream = verified.stream
        const commandInput: {
          Body: Readable
          Bucket: string
          ContentLength: number
          ExpectedBucketOwner?: string
          IfMatch?: string
          IfNoneMatch?: string
          Key: string
          ServerSideEncryption: 'AES256' | 'aws:kms'
          SSEKMSKeyId?: string
        } = {
          Body: verified.stream,
          Bucket: config.bucket,
          ContentLength: verified.size,
          ExpectedBucketOwner: config.expectedBucketOwner,
          IfMatch: condition?.ifMatch,
          IfNoneMatch: condition?.ifNoneMatch,
          Key: key,
          ServerSideEncryption: effectiveEncryption,
        }

        if (effectiveEncryption === 'aws:kms' && config.sseKmsKeyId != null) {
          commandInput.SSEKMSKeyId = config.sseKmsKeyId
        }

        const command = new PutObjectCommand({
          ...commandInput,
        })

        await client.send(command)
        logger.info('Uploaded object store file', {key})
        return ok(undefined)
      } catch (error) {
        return err(logS3Error(logger, 'upload', error, condition !== undefined))
      } finally {
        // Closes the handle when the request never consumed the stream (and is a no-op after it ended).
        stream?.destroy()
      }
    },
    download: async (key, localPath) => {
      logger.debug('Downloading object store file', {key, localPath})

      try {
        await fsp.mkdir(path.dirname(localPath), {recursive: true})
        const response = await client.send(
          new GetObjectCommand({
            Bucket: config.bucket,
            ExpectedBucketOwner: config.expectedBucketOwner,
            Key: key,
          }),
        )

        if (response.Body instanceof Readable === false) {
          return err(createObjectStoreOperationError('Object store download failed: response body was not readable'))
        }

        try {
          await pipeline(response.Body, fs.createWriteStream(localPath))
        } catch (pipelineError) {
          // A mid-transfer failure here leaves a partial -- and, for a path that already
          // held a file, now-corrupted -- file on disk rather than no file at all. That
          // matters specifically for the main session database: an unprobed partial
          // opencode.db reaching bootstrap is worse than a clean miss. Best-effort unlink.
          // Guaranteed scope: a GetObjectCommand rejection ABOVE this line (network, auth,
          // a missing object) never reaches this catch, so a pre-existing local file is
          // never at risk when the failure happens before any write was attempted. NOT
          // guaranteed: if createWriteStream itself cannot open localPath -- e.g. it names
          // an existing directory, or an existing file this process lacks permission to
          // write -- pipeline() rejects before truncating anything, and this unlink still
          // fires against a file this attempt never wrote a byte to. unlink() only needs
          // write permission on the containing directory, not the target file, so that
          // call can still succeed. Accepted: the failure mode is a clean subsequent miss,
          // not silent corruption, and this is believed rare in practice.
          await fsp.unlink(localPath).catch(() => {})
          throw pipelineError
        }

        logger.info('Downloaded object store file', {key, localPath})
        return ok({etag: response.ETag})
      } catch (error) {
        return err(logS3Error(logger, 'download', error))
      }
    },
    list: async (prefix, options) => {
      logger.debug('Listing object store keys', {prefix})

      try {
        const keys: string[] = []
        let continuationToken: string | undefined
        let iterations = 0
        let incomplete = false

        do {
          if (iterations >= S3_LIST_MAX_ITERATIONS) {
            incomplete = true
            logger.warning('Object store list hit iteration cap, truncating result', {
              prefix,
              maxIterations: S3_LIST_MAX_ITERATIONS,
              keysReturned: keys.length,
            })
            break
          }
          iterations++

          const response = await client.send(
            new ListObjectsV2Command({
              Bucket: config.bucket,
              ContinuationToken: continuationToken,
              ExpectedBucketOwner: config.expectedBucketOwner,
              Prefix: prefix,
            }),
          )

          for (const object of response.Contents ?? []) {
            if (object.Key != null) {
              keys.push(object.Key)
            }
          }

          continuationToken = response.IsTruncated === true ? response.NextContinuationToken : undefined
          if (response.IsTruncated === true && continuationToken == null) incomplete = true
        } while (continuationToken != null)

        if (incomplete && options?.requireComplete === true) {
          return err(createObjectStoreOperationError('Object store list failed: the listing was incomplete'))
        }

        logger.info('Listed object store keys', {count: keys.length, prefix})
        return ok(keys)
      } catch (error) {
        return err(logS3Error(logger, 'list', error))
      }
    },
    conditionalPut: async (key, data, options) => {
      // The signal is not loggable data; log the conditions only.
      logger.debug('Conditionally uploading object store data', {
        key,
        options: {ifMatch: options.ifMatch, ifNoneMatch: options.ifNoneMatch, tagging: options.tagging},
      })

      try {
        const response = await client.send(
          new PutObjectCommand({
            Body: data,
            Bucket: config.bucket,
            ExpectedBucketOwner: config.expectedBucketOwner,
            IfMatch: options.ifMatch,
            IfNoneMatch: options.ifNoneMatch,
            Key: key,
            ServerSideEncryption: effectiveEncryption,
            ...(effectiveEncryption === 'aws:kms' && config.sseKmsKeyId != null
              ? {SSEKMSKeyId: config.sseKmsKeyId}
              : {}),
            ...(config.endpoint == null && options.tagging != null && options.tagging.length > 0
              ? {Tagging: options.tagging}
              : {}),
          }),
          ...abortOptions(options.signal),
        )

        const etag = normalizeEtag(response.ETag, 'conditionalPut')
        logger.info('Conditionally uploaded object store data', {key, etag})
        return ok({etag})
      } catch (error) {
        return err(logS3Error(logger, 'conditionalPut', error))
      }
    },
    conditionalDelete: async (key, options) => {
      logger.debug('Conditionally deleting object store data', {key})

      try {
        await client.send(
          new DeleteObjectCommand({
            Bucket: config.bucket,
            ExpectedBucketOwner: config.expectedBucketOwner,
            IfMatch: options.ifMatch,
            Key: key,
          }),
          ...abortOptions(options.signal),
        )

        logger.info('Conditionally deleted object store data', {key})
        return ok(undefined)
      } catch (error) {
        return err(logS3Error(logger, 'conditionalDelete', error))
      }
    },
    getObject: async (key, options) => {
      logger.debug('Reading object store data', {key})

      try {
        const response = await client.send(
          new GetObjectCommand({
            Bucket: config.bucket,
            ExpectedBucketOwner: config.expectedBucketOwner,
            Key: key,
          }),
          ...abortOptions(options?.signal),
        )

        const data = await readResponseBody(response.Body, options?.signal)
        const etag = normalizeEtag(response.ETag, 'getObject')
        logger.info('Read object store data', {key, etag})
        return ok({data, etag})
      } catch (error) {
        return err(logS3Error(logger, 'getObject', error))
      }
    },
    listWithMetadata: async prefix => {
      logger.debug('Listing object store keys with metadata', {prefix})

      try {
        const entries: {readonly key: string; readonly lastModified: Date}[] = []
        let continuationToken: string | undefined
        let iterations = 0

        do {
          if (iterations >= S3_LIST_MAX_ITERATIONS) {
            logger.warning('Object store listWithMetadata hit iteration cap, truncating result', {
              prefix,
              maxIterations: S3_LIST_MAX_ITERATIONS,
              entriesReturned: entries.length,
            })
            break
          }
          iterations++

          const response = await client.send(
            new ListObjectsV2Command({
              Bucket: config.bucket,
              ContinuationToken: continuationToken,
              ExpectedBucketOwner: config.expectedBucketOwner,
              Prefix: prefix,
            }),
          )

          for (const object of response.Contents ?? []) {
            if (object.Key != null && object.LastModified != null) {
              entries.push({key: object.Key, lastModified: object.LastModified})
            }
          }

          continuationToken = response.IsTruncated === true ? response.NextContinuationToken : undefined
        } while (continuationToken != null)

        logger.info('Listed object store keys with metadata', {count: entries.length, prefix})
        return ok(entries)
      } catch (error) {
        return err(logS3Error(logger, 'listWithMetadata', error))
      }
    },
  }
}
