/**
 * Provider API keys as private files that the OpenCode V2 config references with `{file:/abs/path}`, so a session
 * database never holds a key. Shared by the Action and the workspace agent; each parses its own credential input.
 *
 * SECURITY: nothing here logs, and an error carries a kind, an errno code or a provider id, never a key or a path.
 */

import type {Result} from '@bfra.me/es/result'

import {mkdir, mkdtemp, writeFile} from 'node:fs/promises'
import path from 'node:path'
import {err, ok} from '@bfra.me/es/result'

export interface ProviderKeyEntryV2 {
  readonly providerId: string
  readonly key: string
}

export interface ProviderKeyFilesV2 {
  /** The fresh directory holding the key files. */
  readonly directory: string
  /** Provider id to the absolute path of its key file. */
  readonly keyFiles: Readonly<Record<string, string>>
}

export type ProviderKeyFilesError =
  {readonly kind: 'unsafe-directory'} | {readonly kind: 'write-failed'; readonly code: string}

/**
 * The directory path ends up inside a `{file:<path>}` reference in JSON text, and the server's substitution ends the
 * reference at the first `}`. Keep to a conservative alphabet so nothing needs escaping in either layer.
 */
const SAFE_DIRECTORY_PATTERN = /^\/[\w./ -]+$/

/** The server's `{file:...}` substitution ends a reference at the first `}`. */
const KEY_FILE_PATH_PATTERN = /^\/[^}\n\r"\\]+$/

/**
 * Writes one 0600 file per entry into a fresh 0700 directory `<baseDir>/<prefix><random>`, so a planted or restored
 * path is never reused. A provider id names its file, so the caller must have refused separators in it.
 */
export async function writeProviderKeyFilesV2(options: {
  readonly entries: readonly ProviderKeyEntryV2[]
  readonly baseDir: string
  readonly prefix: string
}): Promise<Result<ProviderKeyFilesV2, ProviderKeyFilesError>> {
  const {entries, baseDir, prefix} = options
  const resolvedBase = path.resolve(baseDir)
  if (!path.isAbsolute(baseDir) || !SAFE_DIRECTORY_PATTERN.test(resolvedBase)) return err({kind: 'unsafe-directory'})

  const keyFiles: Record<string, string> = {}
  try {
    await mkdir(resolvedBase, {recursive: true})
    // `mkdtemp` creates the directory 0700, whatever the umask.
    const directory = await mkdtemp(path.join(resolvedBase, prefix))
    for (const {providerId, key} of entries) {
      const file = path.join(directory, `${providerId}.key`)
      // `wx`: never follow or overwrite anything already there. The mode is applied at creation, so the key is
      // never readable by another user, not even for an instant.
      await writeFile(file, key, {mode: 0o600, flag: 'wx'})
      keyFiles[providerId] = file
    }
    return ok({directory, keyFiles})
  } catch (error) {
    // The error text of a failed write names a path; only the code is reported.
    const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : 'unknown'
    return err({kind: 'write-failed', code})
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * `provider.<id>.options.apiKey` references for each key file, merged into the given `provider` block. The V1-shaped
 * `options` is what the server migrates into V2 `settings`, including its V1-to-V2 provider id mapping. The key file
 * wins over an inline key for the same provider; every other setting of the block is kept.
 */
export function withProviderKeyFiles(
  operatorProvider: unknown,
  keyFiles: Readonly<Record<string, string>>,
): Result<Record<string, unknown>, string> {
  const provider: Record<string, unknown> = isRecord(operatorProvider) ? {...operatorProvider} : {}
  for (const [providerId, keyFile] of Object.entries(keyFiles)) {
    if (!KEY_FILE_PATH_PATTERN.test(keyFile)) {
      return err(`The key file for provider "${providerId}" is not an absolute path that a {file:} reference can hold`)
    }
    const existing = isRecord(provider[providerId]) ? provider[providerId] : {}
    const existingOptions = isRecord(existing.options) ? existing.options : {}
    provider[providerId] = {...existing, options: {...existingOptions, apiKey: `{file:${keyFile}}`}}
  }
  return ok(provider)
}
