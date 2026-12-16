/**
 * Terminal outcome of a `saveCache` attempt, mirroring the shape of `CheckpointOutcome`
 * (`src/services/cache/checkpoint.ts`): a structural axis (here, two independent
 * persistence axes) plus a named terminal condition, rather than a single boolean that
 * collapses "deliberately skipped", "denied", and "succeeded" into the same two poles.
 *
 * - `skipped-by-configuration`: `skip-cache` is `true` or `SKIP_CACHE=true`. Neither backend was attempted.
 * - `skipped-empty`: no cacheable content existed. Neither backend was attempted.
 * - `checkpoint-declined`: the SQLite write-ahead log could not be checkpointed before
 *   the save could proceed. Neither backend was attempted.
 * - `ownership-declined`: the save was never attempted because persistence safety could
 *   not be confirmed -- background subagent work this run owns was still unresolved
 *   (unknown ledger entries), the OpenCode server's shutdown quiescence poll could not
 *   confirm the writer had stopped, or the coordination lease could not be renewed.
 *   Neither backend was attempted. See `runCleanup` (`src/harness/phases/cleanup.ts`)
 *   for which of the three conditions produced it.
 * - `cache-rejected`: the Actions cache write did not persist: either it returned the `-1`
 *   failure sentinel, or it threw an "already exists" reservation collision (a held reservation
 *   on this invocation's identity-qualified key -- never treated as this invocation's success,
 *   because it proves nothing about whether this invocation's state landed under that key).
 *   `@actions/cache@6.2.0` distinguishes a policy denial (`CacheWriteDeniedError`) from a reservation collision
 *   (`ReserveCacheError`) internally, but neither survives the `saveCache()` call
 *   boundary — both return `-1` with no further detail, as does a `FinalizeCacheError`, a
 *   5xx server error, or an upload/archive failure (verified in `@actions/cache`'s
 *   `saveCacheV2`: `cacheId` is only ever assigned on the success path, so every one of
 *   these throws falls through to the same `-1` return). **This is an inference, not an
 *   observation**: `cache-rejected` covers all of these causes because the boundary cannot
 *   distinguish them, not because one was determined over the others. Do not infer which
 *   one occurred from the trigger type, runner configuration, or any other signal outside
 *   this call — a self-hosted runner or customized environment can hold a writable token
 *   even on a comment trigger, and a transient service failure can happen regardless of
 *   token permissions.
 * - `cache-error`: the save threw an error other than an "already exists" collision
 *   (which maps to `cache-rejected`, above). Distinct from `cache-rejected`: this is a thrown
 *   exception, not a rejected write.
 * - `persisted`: the save reached a durable state through at least one backend. An "already
 *   exists" throw from `cacheAdapter.saveCache` is NOT folded in here any more: it used to be,
 *   on the theory that some concurrent save had committed the key, but with job-agnostic keys
 *   that "someone" was a different job and this invocation's state was silently lost.
 */
export type CacheSaveOutcome =
  | 'skipped-by-configuration'
  | 'skipped-empty'
  | 'checkpoint-declined'
  | 'ownership-declined'
  | 'cache-rejected'
  | 'cache-error'
  | 'persisted'

/**
 * Structured result of a `saveCache` attempt. `cachePersisted` and `storePersisted` are
 * independent axes — either, both, or neither backend may have durably persisted state
 * in a single save — while `outcome` names the terminal condition that produced them.
 * Durability overall is `cachePersisted || storePersisted`, never either axis alone.
 */
export interface CacheSaveResult {
  readonly cachePersisted: boolean
  /** True only when the object-store sync fully landed: at least one file uploaded and none failed. */
  readonly storePersisted: boolean
  /** Present (`true`) when the publish was skipped because the stored session database changed after this run restored it. */
  readonly storePublishConflicted?: boolean
  readonly outcome: CacheSaveOutcome
}

/**
 * The `CACHE_SAVED` state-key value the harness layer (`cleanup.ts`, `post.ts`) hands off
 * across the main step/post-hook process boundary. Widened from a boolean to this
 * five-value enum so the post hook can gate its retry on durability actually achieved
 * (`durable`, `store-only`) rather than on cache-write success alone — the boolean
 * conflated a store-only save with total failure and caused a redundant object-store
 * upload (see the cache-save-result-contract plan).
 *
 * - `durable`: the cache write itself persisted (`persisted` outcome). Retry is futile
 *   and unnecessary — skip.
 * - `store-only`: the cache write was rejected or errored, but the object store already
 *   persisted the same state. Skip is justified by **durability already achieved through
 *   the other backend**, not by predicting a cache retry would fail — the post hook's
 *   retry never publishes to the store, so repeating the save would only re-attempt the
 *   cache write the store already makes redundant for the database. See the branch in
 *   `post.ts` for why this is not the futility inference the plan's Key Technical
 *   Decisions reject.
 * - `skipped`: `skip-cache` is `true` or `SKIP_CACHE=true`. A deliberate configuration opt-out; retry would just
 *   repeat the same no-op.
 * - `declined-for-safety`: cleanup's persistence safety gate declined the save
 *   (`ownership-declined`) because it could not confirm no other writer could still be
 *   touching this session's state. The post hook must NOT retry this one: it runs with
 *   strictly less information than cleanup had (no server handle, no ownership ledger, no
 *   lease), so it cannot be more confident that persisting now is safe than the step that
 *   just declined. This is the one case in this enum where the usual "absent/unrecognized
 *   fails toward retry" default would be wrong if it applied here — it does not apply,
 *   because this value is only ever written deliberately by `runCleanup`, never inferred
 *   from an absent or garbled state string (see `parseCacheSaveStateValue` below, which
 *   still maps those to `not-persisted`).
 * - `not-persisted`: nothing durable happened (checkpoint declined, no cacheable content
 *   existed, cache rejected/errored with no store persistence) — or the state value was
 *   absent or unrecognized. The post hook must retry here: an absent/garbled value must
 *   fail toward doing the work, never toward skipping it, because the post hook is the
 *   last chance to persist state. `skipped-empty` is included here (not folded into
 *   `skipped`) because `hasCacheableContent` is a point-in-time filesystem observation,
 *   not a configuration constant — a repeated attempt re-runs the checkpoint before
 *   re-checking content, a small cost against losing a session.
 */
export type CacheSaveStateValue = 'durable' | 'store-only' | 'skipped' | 'declined-for-safety' | 'not-persisted'

/** Every valid `CacheSaveStateValue`, used to validate a state string read back from `core.getState`. */
export const CACHE_SAVE_STATE_VALUES: readonly CacheSaveStateValue[] = [
  'durable',
  'store-only',
  'skipped',
  'declined-for-safety',
  'not-persisted',
]

type CacheSaveStateMapper = (result: CacheSaveResult) => CacheSaveStateValue

/**
 * One mapper per `CacheSaveOutcome`, pinned by `satisfies Record<CacheSaveOutcome, ...>` so
 * adding a new outcome without a case here fails `check-types` instead of silently mapping
 * to nothing.
 */
const OUTCOME_TO_STATE_VALUE = {
  'skipped-by-configuration': () => 'skipped',
  // Not folded into 'skipped': hasCacheableContent is a point-in-time filesystem
  // observation, not a configuration constant, so this must retry rather than skip.
  'skipped-empty': () => 'not-persisted',
  'checkpoint-declined': () => 'not-persisted',
  // Deliberately NOT 'not-persisted': that value tells the post hook to retry, and a
  // retry here would silently override the safety gate runCleanup just applied (the
  // review finding this branch exists to fix -- see the CacheSaveStateValue doc above).
  // The post hook has strictly less information than cleanup did (no server handle, no
  // ownership ledger, no lease), so it must honor the decline rather than second-guess it.
  'ownership-declined': () => 'declined-for-safety',
  // A rejected or errored cache write is not-persisted UNLESS the object store already
  // achieved durability independently — the double-sync bug this plan exists to fix.
  'cache-rejected': result => (result.storePersisted ? 'store-only' : 'not-persisted'),
  'cache-error': result => (result.storePersisted ? 'store-only' : 'not-persisted'),
  // `persisted` always has cachePersisted: true (see the type doc above), so it is always
  // durable regardless of storePersisted.
  persisted: () => 'durable',
} as const satisfies Record<CacheSaveOutcome, CacheSaveStateMapper>

/**
 * Derives the `CACHE_SAVED` state value to hand off to the post hook from a `CacheSaveResult`.
 * The single place this mapping happens, so there is exactly one spot to update if a new
 * outcome or persistence rule is added.
 */
export function toCacheSaveStateValue(result: CacheSaveResult): CacheSaveStateValue {
  return OUTCOME_TO_STATE_VALUE[result.outcome](result)
}

/**
 * Parses a `CACHE_SAVED` state string read back via `core.getState`. Absent (unset key) or
 * unrecognized (e.g. `'true'` from an older action version) values map to `not-persisted` —
 * fail toward retrying, never toward skipping, since the post hook is the last chance.
 */
export function parseCacheSaveStateValue(value: string): CacheSaveStateValue {
  return (CACHE_SAVE_STATE_VALUES as readonly string[]).includes(value)
    ? (value as CacheSaveStateValue)
    : 'not-persisted'
}
