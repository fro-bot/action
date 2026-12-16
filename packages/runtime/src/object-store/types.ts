import type {Result} from '../shared/types.js'

export type {ObjectStoreConfig} from '../shared/types.js'

export type ContentType = 'artifacts' | 'bindings' | 'locks' | 'metadata' | 'runs' | 'sessions-v2'

/** The precondition a file upload must meet to land: `ifMatch` an ETag the stored object still has, or `ifNoneMatch: '*'` that no object exists. */
export interface UploadCondition {
  readonly ifMatch?: string
  readonly ifNoneMatch?: '*'
}

export interface ObjectStoreAdapter {
  /** With a `condition`, a failed precondition resolves to an `err` that `isPreconditionFailedError` recognizes, and the stored object is untouched. */
  readonly upload: (key: string, localPath: string, condition?: UploadCondition) => Promise<Result<void, Error>>
  /** Resolves to the ETag of the downloaded object; `undefined` from a backend that does not report one. */
  readonly download: (key: string, localPath: string) => Promise<Result<{readonly etag?: string} | undefined, Error>>
  /** `requireComplete` turns a listing that had to be cut short (page cap, or a truncated page with no continuation token) into `err`. */
  readonly list: (prefix: string, options?: {requireComplete?: boolean}) => Promise<Result<string[], Error>>
  /**
   * `signal` aborts the in-flight request; an aborted call resolves to `err`. Aborting narrows the window but cannot
   * close it: a PUT already on the wire can still commit server-side and surface here as an error.
   */
  readonly conditionalPut?: (
    key: string,
    data: string,
    options: {
      ifNoneMatch?: string
      ifMatch?: string
      /** URL-encoded `key=value` query string passed to S3 PutObject Tagging. */
      tagging?: string
      signal?: AbortSignal
    },
  ) => Promise<Result<{etag: string}, Error>>
  /** `signal` aborts the in-flight request; an aborted call resolves to `err`. */
  readonly conditionalDelete?: (
    key: string,
    options: {ifMatch: string; signal?: AbortSignal},
  ) => Promise<Result<void, Error>>
  /** `signal` aborts the request and the body read; an aborted call resolves to `err`. */
  readonly getObject?: (
    key: string,
    options?: {signal?: AbortSignal},
  ) => Promise<Result<{data: string; etag: string}, Error>>
  /** Returns keys with their S3 LastModified timestamps for recency-bounded scans. */
  readonly listWithMetadata?: (
    prefix: string,
  ) => Promise<Result<readonly {readonly key: string; readonly lastModified: Date}[], Error>>
}

export interface ValidationError extends Error {
  readonly code: 'OBJECT_STORE_VALIDATION_ERROR'
}

export interface PathTraversalError extends Error {
  readonly code: 'OBJECT_STORE_PATH_TRAVERSAL_ERROR'
}

export interface ObjectStoreOperationError extends Error {
  readonly code: 'OBJECT_STORE_OPERATION_ERROR'
  readonly errorCode?: string
  // errorName is the AWS SDK v3 field (error.name) — present when errorCode (error.Code) is absent.
  // Both are threaded through logS3Error in s3-adapter.ts so isNotFound can use either.
  readonly errorName?: string
  readonly httpStatusCode?: number
}

/**
 * Whether a conditional write was refused because the stored object no longer matches: S3 answers 412 `PreconditionFailed`,
 * or 409 `ConditionalRequestConflict` when another write to the key was in flight. Either way nothing was written.
 */
export function isPreconditionFailedError(error: Error): boolean {
  const {httpStatusCode, errorCode, errorName} = error as Partial<ObjectStoreOperationError>
  const code = errorCode ?? errorName
  return httpStatusCode === 412 || code === 'PreconditionFailed' || code === 'ConditionalRequestConflict'
}

export function createValidationError(message: string): ValidationError {
  return Object.assign(new Error(message), {code: 'OBJECT_STORE_VALIDATION_ERROR' as const})
}

export function createPathTraversalError(message: string): PathTraversalError {
  return Object.assign(new Error(message), {code: 'OBJECT_STORE_PATH_TRAVERSAL_ERROR' as const})
}

export function createObjectStoreOperationError(
  message: string,
  details?: {readonly errorCode?: string; readonly errorName?: string; readonly httpStatusCode?: number},
): ObjectStoreOperationError {
  // Attach each structured key only when defined so that 'errorCode' in error === false
  // for single-arg callers (e.g. internal sanity checks without S3 context).
  return Object.assign(new Error(message), {
    code: 'OBJECT_STORE_OPERATION_ERROR' as const,
    ...(details?.errorCode !== undefined && {errorCode: details.errorCode}),
    ...(details?.errorName !== undefined && {errorName: details.errorName}),
    ...(details?.httpStatusCode !== undefined && {httpStatusCode: details.httpStatusCode}),
  })
}
