import type {Octokit} from '../github/types.js'
import type {ExecAdapter, GhAuthResult, Logger} from './types.js'
import {Buffer} from 'node:buffer'
import {chmod, mkdtemp} from 'node:fs/promises'
import {join} from 'node:path'
import process from 'node:process'
import {toErrorMessage} from '../../shared/errors.js'
import {getUserByUsername} from '../github/api.js'
import {getBotLogin as getAuthenticatedUser} from '../github/client.js'
import {GH_CONFIG_DIR_PREFIX, ghConfigBaseDir, removeGhConfigDir} from './gh-config-dir.js'

const GH_LOGIN_TIMEOUT_MS = 30_000
const GH_LOGIN_REASON_MAX_CHARS = 300
// gh's login stderr is a line or two. Past this many bytes the listener path stops collecting and reports no stderr.
const GH_LOGIN_STDERR_MAX_BYTES = 16 * 1024

interface GhLoginOutcome {
  readonly exitCode: number | 'timed-out'
  /** gh's whole stderr, or `null` when it was cut off at the byte cap (a cut could split an echoed token). */
  readonly stderr: string | null
}

/**
 * `@actions/exec` writes stdin with no `'error'` listener, so a `gh` that exits before reading the token raises an
 * unhandled EPIPE that kills the Action. `execWithTimeout` handles stdin errors and reports a non-zero exit instead.
 * It returns only an exit code, so gh's stderr is collected through the `stderr` listener it forwards output to.
 */
async function runGhLogin(
  execAdapter: ExecAdapter,
  options: NonNullable<Parameters<ExecAdapter['exec']>[2]>,
): Promise<GhLoginOutcome> {
  const args = ['auth', 'login', '--with-token']
  if (execAdapter.execWithTimeout != null) {
    // Raw chunks, decoded once at the end: decoding each chunk alone corrupts a multibyte character split across two.
    const chunks: Buffer[] = []
    let collectedBytes = 0
    let truncated = false
    const exitCode = await execAdapter.execWithTimeout('gh', args, GH_LOGIN_TIMEOUT_MS, {
      ...options,
      listeners: {
        stderr: data => {
          if (truncated) return
          if (collectedBytes + data.length > GH_LOGIN_STDERR_MAX_BYTES) {
            truncated = true
            return
          }
          chunks.push(data)
          collectedBytes += data.length
        },
      },
    })
    return {exitCode, stderr: truncated ? null : Buffer.concat(chunks).toString('utf8')}
  }
  const result = await execAdapter.getExecOutput('gh', args, options)
  return {exitCode: result.exitCode, stderr: result.stderr}
}

/**
 * Reduces gh's stderr to one trimmed line (last {@link GH_LOGIN_REASON_MAX_CHARS} chars) for the failure warning. The
 * logger redacts by field name only, so the token is scrubbed from the text here; gh does not echo it, but it must never
 * reach a log. Returns `null` when gh said nothing, or when its stderr was cut off (`null`): redaction needs the whole
 * text, because a token cut in half no longer matches.
 */
function summarizeGhLoginReason(stderr: string | null, token: string): string | null {
  if (stderr === null) return null
  const scrubbed = token.length > 0 ? stderr.split(token).join('[REDACTED]') : stderr
  const reason = scrubbed.replaceAll(/\s+/g, ' ').trim().slice(-GH_LOGIN_REASON_MAX_CHARS).trim()
  return reason.length > 0 ? reason : null
}

/**
 * Removes a `gh` config directory this run created and never published, with the same no-follow remover the end of the run
 * uses. The record is cleared only once it is gone; a failed removal warns and leaves the record, so the end-of-run cleanup
 * and the post hook retry it. Never throws.
 */
async function discardUnpublishedGhConfigDir(
  dir: string,
  logger: Logger,
  recordGhConfigDir: ((dir: string | null) => void) | undefined,
): Promise<void> {
  const outcome = await removeGhConfigDir(dir, process.env, logger)
  if (outcome === 'removed' || outcome === 'absent') {
    recordGhConfigDir?.(null)
    return
  }
  logger.warning('The gh config directory of a failed gh auth login could not be removed; the end of the run retries', {
    outcome,
  })
}

export async function configureGhAuth(
  client: Octokit | null,
  appToken: string | null,
  defaultToken: string,
  logger: Logger,
  execAdapter: ExecAdapter,
  provisionChildCredential = true,
  recordGhConfigDir?: (dir: string | null) => void,
): Promise<GhAuthResult> {
  const token = appToken ?? defaultToken
  const method: GhAuthResult['method'] =
    appToken == null ? (defaultToken.length > 0 ? 'github-token' : 'none') : 'app-token'

  if (token.length === 0) {
    logger.warning('No GitHub token available')
    return {authenticated: false, method: 'none', botLogin: null, childAuthUnavailable: provisionChildCredential}
  }

  // The child (model bash) can read process.env.GH_TOKEN and the hosts.yml
  // written below via the temp GH_CONFIG_DIR. When the credential is being
  // withheld, skip both so nothing same-UID-readable is left for the child —
  // the action's own Octokit `client` (passed in) is unaffected; it never
  // reads process.env.GH_TOKEN or the gh CLI config.
  if (provisionChildCredential) {
    process.env.GH_TOKEN = token
  } else {
    // An ambient GH_CONFIG_DIR left over from an earlier authed workflow
    // step (e.g. actions/checkout with a token, or a prior `gh auth login`)
    // would otherwise pass the env-scrub allowlist and reach the model's
    // child unauthenticated-in-name-only — `gh` would fall back to that
    // config and effectively re-authenticate. Clear it so withholding is
    // actually withholding.
    delete process.env.GH_CONFIG_DIR
  }

  logger.info('Configured authentication', {method})

  let childAuthUnavailable = false
  if (provisionChildCredential && token.length > 0) {
    // Off-environment gh auth (#1147): the model's bash child has GH_TOKEN/GITHUB_TOKEN
    // scrubbed from its env before spawn, so `gh` can no longer authenticate via env var.
    // Persist auth to a temp GH_CONFIG_DIR/hosts.yml instead — GH_CONFIG_DIR is allowlisted
    // through the scrub and reaches the child, so `gh` falls back to it there while the
    // harness process (which still has GH_TOKEN) keeps using the env var (gh prefers env
    // over hosts.yml, so there's no conflict).
    //
    // This whole block is wrapped in try/catch: a disk/permission failure creating the temp
    // dir, or `gh` not being on PATH (ENOENT), must degrade to a warning rather than crash
    // setup — the harness already has GH_TOKEN set above; only the model's child `gh` usage
    // is affected.
    // Declared outside the try so a login that fails, times out or throws can still remove what it created.
    let ghConfigDir: string | null = null
    try {
      ghConfigDir = await mkdtemp(join(ghConfigBaseDir(), GH_CONFIG_DIR_PREFIX))
      // Recorded the moment it exists, before `gh` writes the token into it: a run terminated mid-login (cancellation, a
      // kill) leaves the record the post hook removes it by. The harness keeps this record as the one source of truth for
      // what the end-of-run cleanup removes.
      recordGhConfigDir?.(ghConfigDir)
      await chmod(ghConfigDir, 0o700)

      // `gh auth login --with-token` refuses to persist credentials when GH_TOKEN/GITHUB_TOKEN
      // is present in its environment (it uses the env token instead of writing hosts.yml). Strip
      // both from THIS exec's env only — the harness process keeps process.env.GH_TOKEN for its
      // own gh usage; we only want the child's persisted hosts.yml here.
      const loginEnv: Record<string, string> = {...process.env, GH_CONFIG_DIR: ghConfigDir}
      delete loginEnv.GH_TOKEN
      delete loginEnv.GITHUB_TOKEN
      const {exitCode: loginExit, stderr: loginStderr} = await runGhLogin(execAdapter, {
        env: loginEnv,
        input: Buffer.from(token, 'utf8'),
        silent: true,
        ignoreReturnCode: true,
      })
      if (loginExit === 0) {
        // Only repoint the global env at the temp config dir once we know login succeeded —
        // if login fails, leave GH_CONFIG_DIR unset so gh falls back to any pre-existing
        // default config instead of an empty directory.
        process.env.GH_CONFIG_DIR = ghConfigDir
        // Defense-in-depth: gh normally writes hosts.yml as 0600 already; this is a backstop,
        // not the primary guarantee. Best-effort — ignore if the file doesn't exist.
        try {
          await chmod(join(ghConfigDir, 'hosts.yml'), 0o600)
        } catch {
          // hosts.yml may not exist if gh's write layout differs; ignore.
        }
      } else {
        // Non-fatal: the harness process still has GH_TOKEN for its own needs. A failed
        // `gh auth login` only degrades the model's own `gh` usage in the child, it does not
        // break setup.
        const reason = summarizeGhLoginReason(loginStderr, token)
        logger.warning('gh auth login failed; the supplied GitHub token could not be provisioned for the agent', {
          exitCode: loginExit,
          ...(reason === null ? {} : {reason}),
        })
        // Still not fatal here: whether a run can do without it is the caller's call (see `onGhChildAuthUnavailable`).
        childAuthUnavailable = true
        // A login that fails or times out can already have written hosts.yml, and nothing publishes this directory, so
        // nothing else would ever clean it up.
        await discardUnpublishedGhConfigDir(ghConfigDir, logger, recordGhConfigDir)
      }

      // HONEST RESIDUAL: the token now lives in `${ghConfigDir}/hosts.yml`, readable by the
      // model's same-user bash (`cat "$GH_CONFIG_DIR/hosts.yml"` or `gh auth token`). This
      // closes the #1147 *accidental* `${GH_TOKEN}` shell-expansion vector (no env var to
      // expand) but does NOT close *deliberate* exfiltration — that's the deferred credential
      // broker's job. Tight perms (0700/0600) bound cross-user/cross-process reach only.
      //
      // The directory outlives setup on purpose (the server and the model's `gh` read it) and is removed at the end of
      // the run by the harness (`releaseRunGhConfig`), so a later step in the caller's job cannot read the token from it.
    } catch (error) {
      logger.warning('Failed to configure off-environment gh auth; child gh CLI will be unauthenticated', {
        error: toErrorMessage(error),
      })
      // Whatever was created before the failure is not published either. A directory already published (a throw after a
      // successful login) belongs to the run and stays.
      if (ghConfigDir !== null && process.env.GH_CONFIG_DIR !== ghConfigDir) {
        await discardUnpublishedGhConfigDir(ghConfigDir, logger, recordGhConfigDir)
      }
      // A throw after a login that took leaves the published directory, and the child's `gh` authenticated.
      childAuthUnavailable = ghConfigDir === null || process.env.GH_CONFIG_DIR !== ghConfigDir
    }
  }

  let botLogin: string | null = null
  if (client != null) {
    botLogin = await getAuthenticatedUser(client, logger)
  }

  return {authenticated: true, method, botLogin, childAuthUnavailable}
}

export async function getBotLogin(client: Octokit, logger: Logger): Promise<string | null> {
  try {
    const {data: user} = await client.rest.users.getAuthenticated()
    logger.debug('Authenticated as', {login: user.login})
    return user.login
  } catch {
    logger.debug('Could not determine bot login')
    return null
  }
}

async function getGitConfig(key: string, execAdapter: ExecAdapter): Promise<string | null> {
  const result = await execAdapter.getExecOutput('git', ['config', key], {ignoreReturnCode: true, silent: true})
  if (result.exitCode === 0 && result.stdout.trim().length > 0) {
    return result.stdout.trim()
  }
  return null
}

export async function configureGitIdentity(
  client: Octokit,
  botLogin: string | null,
  logger: Logger,
  execAdapter: ExecAdapter,
): Promise<void> {
  const existingName = await getGitConfig('user.name', execAdapter)
  const existingEmail = await getGitConfig('user.email', execAdapter)

  if (existingName != null && existingEmail != null) {
    logger.info('Git identity already configured', {name: existingName, email: existingEmail})
    return
  }

  if (botLogin == null) {
    throw new Error('Cannot configure Git identity: no authenticated GitHub user')
  }

  let userId: string | null = null
  if (existingEmail == null) {
    const user = await getUserByUsername(client, botLogin, logger)
    if (user == null) {
      throw new Error(`Cannot configure Git identity: failed to look up user ID for '${botLogin}'`)
    }
    userId = String(user.id)
  }

  if (existingName == null) {
    await execAdapter.exec('git', ['config', '--global', 'user.name', botLogin], undefined)
  }

  const email = `${userId}+${botLogin}@users.noreply.github.com`
  if (existingEmail == null) {
    await execAdapter.exec('git', ['config', '--global', 'user.email', email], undefined)
  }

  logger.info('Configured git identity', {
    name: existingName ?? botLogin,
    email: existingEmail ?? email,
  })
}

export async function getBotUserId(client: Octokit, appSlug: string, logger: Logger): Promise<string | null> {
  const user = await getUserByUsername(client, `${appSlug}[bot]`, logger)
  if (user != null) {
    return String(user.id)
  }
  return null
}
