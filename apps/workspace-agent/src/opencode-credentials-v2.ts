/**
 * Provider credentials for an OpenCode V2 spawn (fro-bot/agent#1992).
 *
 * V2 reads `auth.json` in exactly one place, the legacy-import migration, and a fresh database bootstraps by marking
 * that migration applied without running it. So the service supplies the credentials itself, and never through the
 * database:
 *
 * 1. `parseAuthBlob` turns the root-only secret (the `{"<provider>":{"type":"api","key":"…"}}` blob the entrypoint
 *    reads) into typed entries, once, at boot.
 * 2. `prepareKeyFiles` writes one file per provider for each server start, and the spawn config references it as
 *    `{file:/abs/path}`. The service removes the files when that server is gone.
 * 3. `verifyCredentialGate` refuses unless the model's provider has a key file, an inline setting or a connection.
 *
 * SECURITY INVARIANTS:
 * - Each file is mode 0400 and owned by the agent uid, in a root-owned 0711 directory below a root-owned 0711 base, so
 *   the server can read it and no agent process can list, add, remove or replace one.
 * - The key is never in argv, the child environment, `OPENCODE_CONFIG_CONTENT`, a log line, an error message or
 *   `/readyz`. Errors carry an errno code, never a key or a path.
 * - `JSON.parse` errors quote the input, so they are never forwarded.
 */

import type {CredentialRequestOptions, CredentialResult, ProviderKeyEntryV2} from '@fro-bot/runtime/workspace-v2'
import type {Logger} from './types.js'
import {chmod, mkdir, mkdtemp, chown as nodeChown, rm} from 'node:fs/promises'
import path from 'node:path'
import {
  credentialFailure,
  modelProviderId,
  spawnConfigFromMergedConfig,
  verifyCredentialGate as verifySharedCredentialGate,
  writeProviderKeyFilesV2,
} from '@fro-bot/runtime/workspace-v2'
import {AGENT_GID, AGENT_UID} from './identity.js'

// The gate half (what counts as configured auth, the integration read-back) is shared with the Action and lives in
// the runtime. These names stay importable from here.
export {modelProviderId, spawnConfigFromMergedConfig}
export type {
  CredentialError,
  CredentialErrorKind,
  CredentialRequestOptions,
  CredentialResult,
  SpawnConfig,
} from '@fro-bot/runtime/workspace-v2'

/** One provider's API key, parsed from the credential blob. */
export type ProviderKeyEntry = ProviderKeyEntryV2

const fail = credentialFailure

/** Same alphabet `deploy/scripts/validate-auth.mjs` enforces on provider ids. No separator, so an id can name a file. */
const PROVIDER_ID_PATTERN = /^[\w.-]+$/

/**
 * Where the runs' key files live: beside the database directory, never inside it. The service creates it, so no path
 * component is agent-writable.
 */
export const WORKSPACE_OPENCODE_V2_KEY_DIR = '/var/lib/workspace-agent/opencode-v2-keys'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Parses the credential blob. The entrypoint has already run `validate-auth.mjs` on it, so a failure here means the
 * secret changed under the supervisor or the two validators drifted; either way it must be loud.
 *
 * The blob holds API keys only. Any other `type` (oauth, wellknown, …) is refused by naming the provider id, because
 * silently dropping it would leave that provider without a credential.
 */
export function parseAuthBlob(raw: string): CredentialResult<readonly ProviderKeyEntry[]> {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return fail('credential-blob-invalid', 'The provider credential blob is not valid JSON')
  }
  if (!isRecord(parsed)) {
    return fail('credential-blob-invalid', 'The provider credential blob must be a JSON object keyed by provider id')
  }
  const entries: ProviderKeyEntry[] = []
  for (const [providerId, value] of Object.entries(parsed)) {
    if (!PROVIDER_ID_PATTERN.test(providerId)) {
      return fail('credential-blob-invalid', 'The provider credential blob has a provider id with invalid characters')
    }
    if (!isRecord(value) || value.type !== 'api') {
      return fail('credential-blob-invalid', `Provider "${providerId}": only API-key credentials are supported`, [
        providerId,
      ])
    }
    if (typeof value.key !== 'string' || value.key.trim() === '') {
      return fail('credential-blob-invalid', `Provider "${providerId}": the API key is missing or empty`, [providerId])
    }
    entries.push({providerId, key: value.key})
  }
  if (entries.length === 0) {
    return fail('credential-blob-invalid', 'The provider credential blob has no provider entries')
  }
  return {success: true, data: entries}
}

/** The key files of one server start. */
export interface PreparedKeyFiles {
  /** Provider id to the absolute path of its key file. Empty when there is no blob. */
  readonly keyFiles: Readonly<Record<string, string>>
  /** Deletes the files. Idempotent; a failure is logged, not thrown. */
  readonly remove: () => Promise<void>
}

export interface PrepareKeyFilesOptions {
  readonly entries: readonly ProviderKeyEntry[]
  readonly logger: Logger
  /** Defaults to `WORKSPACE_OPENCODE_V2_KEY_DIR`. */
  readonly baseDir?: string
  /** Defaults to the agent uid (identity.ts). */
  readonly uid?: number
  /** Defaults to the agent gid (identity.ts). */
  readonly gid?: number
  /** Test seam: the real `chown` needs privilege the test process does not have for uid 10001. */
  readonly chown?: (target: string, uid: number, gid: number) => Promise<void>
}

function errorCode(error: unknown): string {
  return typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : 'unknown'
}

/**
 * Writes the key files of one server start into a directory of their own, so removing them touches no other server's.
 * With no entries nothing is created. The files are handed to the agent while their directory is still closed to
 * everyone but root, so no path the `chown` acts on can be swapped for a symlink.
 */
export async function prepareKeyFiles(options: PrepareKeyFilesOptions): Promise<CredentialResult<PreparedKeyFiles>> {
  const {
    entries,
    logger,
    baseDir = WORKSPACE_OPENCODE_V2_KEY_DIR,
    uid = AGENT_UID,
    gid = AGENT_GID,
    chown = nodeChown,
  } = options
  const writeFailed = (code: string): CredentialResult<never> =>
    fail('credential-provision-failed', `Could not write the provider key files (${code})`)
  let runDirectory: string | undefined
  const discard = async (): Promise<void> => {
    if (runDirectory === undefined) return
    try {
      await rm(runDirectory, {recursive: true, force: true})
    } catch (error) {
      logger.warn('opencode-server-v2: could not remove the provider key files', {code: errorCode(error)})
    }
  }

  try {
    if (entries.length === 0) return {success: true, data: {keyFiles: {}, remove: discard}}
    await mkdir(baseDir, {recursive: true, mode: 0o711})
    // `mkdir` applies the umask; the mode the agent needs is exact.
    await chmod(baseDir, 0o711)
    runDirectory = await mkdtemp(path.join(baseDir, 'run-'))
    await chmod(runDirectory, 0o711)
    const written = await writeProviderKeyFilesV2({entries, baseDir: runDirectory, prefix: 'spawn-'})
    if (!written.success) {
      await discard()
      return writeFailed(written.error.kind === 'write-failed' ? written.error.code : written.error.kind)
    }
    const {directory, keyFiles} = written.data
    for (const file of Object.values(keyFiles)) {
      await chmod(file, 0o400)
      await chown(file, uid, gid)
    }
    await chmod(directory, 0o711)
    return {success: true, data: {keyFiles, remove: discard}}
  } catch (error) {
    await discard()
    return writeFailed(errorCode(error))
  }
}

/**
 * The fail-loud gate. Each required provider must either carry an inline credential setting in the merged config
 * (`configuredAuth`; the integration listing omits those) or have `GET /api/integration/<provider>` list a `credential`
 * (or `env`) connection, or the server never goes ready. That route returns connection ids, labels and methods only.
 */
export async function verifyCredentialGate(
  options: CredentialRequestOptions & {
    readonly providers: readonly string[]
    /** Providers whose merged config carries an inline credential setting: usable without a stored connection. */
    readonly configuredAuth?: readonly string[]
  },
): Promise<CredentialResult<readonly string[]>> {
  return verifySharedCredentialGate({...options, remedy: 'Provision the workspace-opencode-auth secret.'})
}
