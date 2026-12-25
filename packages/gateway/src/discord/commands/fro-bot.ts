/**
 * `/fro-bot` parent slash command factory.
 *
 * Owns the SlashCommandBuilder with all subcommands and dispatches to the
 * appropriate subcommand handler based on `interaction.options.getSubcommand()`.
 *
 * Subcommands:
 * - `ping` — smoke-test; responds with ephemeral "pong"
 * - `add-project` — bind a GitHub repo to a Discord channel
 * - `clear-queue` — drop pending queued tasks for the invoking channel
 * - `cancel` — request cancellation of the executing run for this channel or run thread
 * - `force-release-lock` — corroborated force-release of an expired per-repo lock
 * - `dispatch` — ask GitHub Actions to run the fixed repository workflow
 */

import type {CoordinationConfig, ForceReleaseStaleLockResult} from '@fro-bot/runtime'
import type {ChatInputCommandInteraction} from 'discord.js'
import type {CancelRunDeps} from '../../execute/cancel.js'
import type {LiveRun} from '../../execute/live-run-registry.js'
import type {ChannelQueue} from '../../execute/queue.js'
import type {RepoQuiescenceChecker} from '../../execute/repo-quiescence.js'
import type {RunIndex} from '../../execute/run-index.js'
import type {RunTask} from '../../execute/run.js'
import type {DispatchWorkflow} from '../../github/dispatch.js'
import type {DenylistCache} from '../../redaction/denylist.js'
import type {ConfirmExpiredHolder, LockCoordinationLogger} from '../../runtime-effect.js'
import type {GatewayLogger} from '../client.js'
import type {AddProjectDeps} from './add-project.js'
import type {SlashCommand} from './index.js'

import {toErrorMessage} from '@fro-bot/runtime'
import {PermissionFlagsBits, SlashCommandBuilder} from 'discord.js'
import {Effect} from 'effect'

import {editInteraction} from '../io.js'
import {userIsAuthorized} from '../mentions.js'
import {executeAddProject} from './add-project.js'
import {createCancelCommand} from './cancel.js'
import {createCheckoutBackupCommand} from './checkout-backup.js'
import {buildDispatchSpec} from './dispatch.js'
import {INTERNAL_ERROR_COPY, makeGuildCommand} from './guild-command.js'
import {executePing} from './ping.js'
import {createRecoverCheckoutCommand} from './recover-checkout.js'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Dependencies for the `/fro-bot` parent command.
 *
 * Extends `AddProjectDeps` with the per-channel queue so the `clear-queue`
 * subcommand can drop pending tasks for the invoking channel, and with
 * coordination deps so the `force-release-lock` subcommand can call the
 * corroborated force-release primitive.
 */
export interface FroBotDeps extends AddProjectDeps {
  /** Per-channel FIFO queue — the same instance used by the run path. */
  readonly queue: ChannelQueue<RunTask>
  /**
   * Discord role ID that confers trigger authorization.
   * Mirrors the same field in `MentionDeps` — used by `clear-queue` and `cancel` to apply
   * the same auth gate as the mention path and approvals (`userIsAuthorized`): when set, only
   * holders of this role are authorized (ManageChannels does not widen it).
   * `null` → fall back to guild-level ManageChannels.
   */
  readonly triggerRoleId: string | null
  /** Gateway-scoped logger (context-first) for auth-gate resolution errors. */
  readonly gatewayLogger: GatewayLogger
  /**
   * Pre-built coordination config for the `force-release-lock` subcommand.
   * Assembled by `makeCoordinationConfig(s3Adapter, config)` in program.ts.
   */
  readonly coordinationConfig: CoordinationConfig
  /**
   * Run-state owner identity (the gateway identity, e.g. `'discord-gateway'`).
   */
  readonly identity: string
  /**
   * Workspace quiescence check shared by every lock-reclaiming path (acquisition, maintenance,
   * recovery, operator release).
   */
  readonly checkRepoQuiescence: RepoQuiescenceChecker
  /**
   * Corroborated force-release primitive (injected for testability).
   * In production this is `forceReleaseStaleLockEffect` from `runtime-effect.ts`.
   * Tests inject a mock returning `Effect.succeed(result)` to avoid real S3 calls.
   */
  readonly forceReleaseStaleLock: (
    config: CoordinationConfig,
    repo: string,
    logger: LockCoordinationLogger,
    confirmExpiredHolder?: ConfirmExpiredHolder,
  ) => Effect.Effect<ForceReleaseStaleLockResult, Error>
  /** GitHub Actions dispatch primitive, constructed once in program.ts. */
  readonly dispatchWorkflow: DispatchWorkflow
  /**
   * The shared denylist cache, so `dispatch` applies the same repo-access predicate as the operator web routes.
   * Required (not optional): a missing cache must not silently skip the gate.
   */
  readonly denylistCache: Pick<DenylistCache, 'getDenylistState' | 'isRepoDenied'>
  /**
   * Shared cancellation engine deps, built once in program.ts for both transports (the same object the operator web
   * cancel route receives), so `/fro-bot cancel` works with the operator web endpoint disabled.
   */
  readonly cancelRunDeps: CancelRunDeps
  /** Run reads used by `cancel`: a live run's state, and the capped scan that only picks a refusal's copy. */
  readonly runIndex: Pick<RunIndex, 'listRunsForRepo' | 'readRun'>
  /** The runs this process still runs: the authority for what `cancel` may target. */
  readonly listLiveRuns: () => readonly LiveRun[]
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Create the `/fro-bot` parent command with injected dependencies.
 *
 * The `deps` parameter is captured in the execute closure and passed directly
 * to `executeAddProject` and the pipeline-built executors. No module-global
 * state is used.
 */
export function createFroBotCommand(deps: FroBotDeps): SlashCommand {
  const data = new SlashCommandBuilder()
    .setName('fro-bot')
    .setDescription('fro-bot commands')
    .addSubcommand(sub => sub.setName('ping').setDescription('Check if fro-bot is alive'))
    .addSubcommand(sub =>
      sub
        .setName('add-project')
        .setDescription('Bind a GitHub repo to a Discord channel')
        .addStringOption(opt =>
          opt.setName('url').setDescription('GitHub repo URL (https://github.com/owner/repo)').setRequired(true),
        )
        .addStringOption(opt =>
          opt
            .setName('channel')
            .setDescription('Optional Discord channel name (auto-derived from repo if omitted)')
            .setRequired(false),
        ),
    )
    .addSubcommand(sub =>
      sub
        .setName('clear-queue')
        .setDescription('Drop pending queued tasks for this channel (in-flight run unaffected)'),
    )
    .addSubcommand(sub =>
      sub
        .setName('cancel')
        .setDescription('Cancel the running task in this channel or run thread (queued tasks are unaffected)'),
    )
    .addSubcommand(sub =>
      sub
        .setName('force-release-lock')
        .setDescription(
          'Force-release an expired per-repo coordination lock (workspace-verified; requires ManageChannels)',
        ),
    )
    .addSubcommand(sub =>
      sub
        .setName('dispatch')
        .setDescription('Ask GitHub Actions to run the repository workflow')
        .addStringOption(opt => opt.setName('task').setDescription('Task to send to the Action').setRequired(true)),
    )
    .addSubcommand(sub =>
      sub
        .setName('recover-checkout')
        .setDescription('Preserve this checkout and install a fresh one (requires ManageChannels)'),
    )
    .addSubcommandGroup(group =>
      group
        .setName('checkout-backup')
        .setDescription('List or delete preserved checkout generations')
        .addSubcommand(sub => sub.setName('list').setDescription('List preserved checkouts for this channel'))
        .addSubcommand(sub =>
          sub
            .setName('delete')
            .setDescription('Delete one preserved checkout by id')
            .addStringOption(opt => opt.setName('id').setDescription('Backup id to delete').setRequired(true)),
        ),
    ) as SlashCommandBuilder

  // Build pipeline executors once per factory call, closing over deps.
  const executeClearQueue = makeGuildCommand(
    {
      name: 'clear-queue',
      // Same auth gate as the mention path and approvals (userIsAuthorized): the trigger role when one is
      // configured, otherwise guild ManageChannels. It is not an OR: a configured role is the only way in.
      // userIsAuthorized is fail-closed (returns false on any resolution error).
      authorize: ctx =>
        Effect.promise(async () => {
          const authorized = await userIsAuthorized(ctx.guild, ctx.interaction.user.id, deps.triggerRoleId, ctx.log)
          if (authorized === true) {
            return {authorized: true as const}
          }
          return {authorized: false as const}
        }),
      // Bespoke denial copy — distinct from the pipeline default.
      denialCopy: 'You do not have permission to clear the queue.',
      work: ctx =>
        Effect.gen(function* () {
          const channelId = ctx.interaction.channelId
          const dropped = deps.queue.clear(channelId)
          yield* editInteraction(
            ctx.interaction,
            {content: `Cleared ${dropped} queued task(s). The running task will finish.`},
            ctx.log,
          )
        }),
    },
    deps,
  )

  const executeCancel = createCancelCommand(deps)

  const executeForceReleaseLock = makeGuildCommand(
    {
      name: 'force-release-lock',
      // Raised auth bar: ManageChannels required, NOT the trigger role.
      // Direct guild.members.fetch() + permissions.has(ManageChannels) check (fail-closed).
      // A trigger-role-only user is denied even when a trigger role is configured
      // — the correct behavior for this destructive command.
      authorize: ctx =>
        Effect.promise(async () => {
          const member = await ctx.guild.members.fetch(ctx.interaction.user.id).catch((error: unknown) => {
            ctx.log.warn(
              {
                channelId: ctx.interaction.channelId,
                err: toErrorMessage(error),
              },
              'force-release-lock: member permission resolution failed — denying',
            )
            return null
          })
          if (member === null || member.permissions.has(PermissionFlagsBits.ManageChannels) === false) {
            return {
              authorized: false as const,
              copy: 'You do not have permission to force-release a lock (ManageChannels required).',
            }
          }
          return {authorized: true as const}
        }),
      work: ctx =>
        Effect.gen(function* () {
          // Resolve the repo binding for this channel.
          const channelId = ctx.interaction.channelId
          const bindingResult = yield* Effect.tryPromise({
            try: async () => deps.bindingsStore.getBindingByChannelId(channelId),
            catch: error => (error instanceof Error ? error : new Error(String(error))),
          })
          if (bindingResult.success === false) {
            ctx.log.error({channelId, err: bindingResult.error.message}, 'force-release-lock: binding store error')
            yield* editInteraction(
              ctx.interaction,
              {content: 'Something went wrong looking up this channel. Please try again.'},
              ctx.log,
            )
            return
          }

          if (bindingResult.data === null) {
            yield* editInteraction(
              ctx.interaction,
              {content: 'No repo is bound to this channel. Use `/fro-bot add-project` first.'},
              ctx.log,
            )
            return
          }

          const {owner, repo} = bindingResult.data
          const repoSlug = `${owner}/${repo}`

          const coordLogger: LockCoordinationLogger = {
            debug: (msg: string, coordCtx?: Record<string, unknown>) => ctx.log.debug(coordCtx ?? {}, msg),
            info: (msg: string, coordCtx?: Record<string, unknown>) => ctx.log.info(coordCtx ?? {}, msg),
          }

          const releaseResult = yield* deps.forceReleaseStaleLock(
            deps.coordinationConfig,
            repoSlug,
            coordLogger,
            deps.checkRepoQuiescence,
          )

          const {outcome, holderId, lockAgeMs, heartbeatAgeMs} = releaseResult

          // Map typed outcome → ephemeral reply.
          // allowedMentions: {parse: []} is always applied by editInteraction (no override needed).
          switch (outcome) {
            case 'released': {
              const ageSeconds = lockAgeMs === null ? null : Math.round(lockAgeMs / 1000)
              const holderInfo = holderId === null ? '' : ` Cleared holder: \`${holderId}\`.`
              const ageInfo = ageSeconds === null ? '' : ` Lock age: ${ageSeconds}s.`
              yield* editInteraction(
                ctx.interaction,
                {content: `✅ Lock released for \`${repoSlug}\`.${holderInfo}${ageInfo}`},
                ctx.log,
              )
              break
            }

            case 'live-holder': {
              const ageSeconds = lockAgeMs === null ? null : Math.round(lockAgeMs / 1000)
              const heartbeatSeconds = heartbeatAgeMs === null ? null : Math.round(heartbeatAgeMs / 1000)
              const holderInfo = holderId === null ? '' : ` Held by: \`${holderId}\`.`
              const ageInfo = ageSeconds === null ? '' : ` Lock age: ${ageSeconds}s.`
              const heartbeatInfo = heartbeatSeconds === null ? '' : ` Last heartbeat: ${heartbeatSeconds}s ago.`
              yield* editInteraction(
                ctx.interaction,
                {
                  content: `🔒 Lock for \`${repoSlug}\` is held by an active run — not released.${holderInfo}${ageInfo}${heartbeatInfo}`,
                },
                ctx.log,
              )
              break
            }

            case 'no-lock': {
              yield* editInteraction(
                ctx.interaction,
                {content: `ℹ️ No lock found for \`${repoSlug}\` — nothing to release.`},
                ctx.log,
              )
              break
            }

            case 'conflict': {
              yield* editInteraction(
                ctx.interaction,
                {
                  content: `⚠️ The lock for \`${repoSlug}\` changed just now (re-acquired between read and delete). Try again.`,
                },
                ctx.log,
              )
              break
            }

            case 'workspace-busy': {
              yield* editInteraction(
                ctx.interaction,
                {
                  content: `🔒 The lock for \`${repoSlug}\` has expired, but its run is still active — not released. Cancel the run or wait for it to finish, then retry.`,
                },
                ctx.log,
              )
              break
            }

            case 'workspace-unknown': {
              yield* editInteraction(
                ctx.interaction,
                {
                  content: `⚠️ The lock for \`${repoSlug}\` has expired, but the workspace could not confirm that the old run’s OpenCode server stopped — not released. Restart the workspace container, then retry once it is back up.`,
                },
                ctx.log,
              )
              break
            }

            case 'error': {
              yield* editInteraction(
                ctx.interaction,
                {content: `❌ An error occurred while checking the lock for \`${repoSlug}\`. Please try again.`},
                ctx.log,
              )
              break
            }

            default: {
              // Exhaustiveness guard — TypeScript will catch unhandled outcomes at compile time.
              const exhaustiveCheck: never = outcome
              ctx.log.error({outcome: exhaustiveCheck, repo: repoSlug}, 'force-release-lock: unhandled outcome')
              yield* editInteraction(ctx.interaction, {content: INTERNAL_ERROR_COPY}, ctx.log)
            }
          }
        }),
    },
    deps,
  )

  const executeDispatchCommand = makeGuildCommand(
    {
      name: 'dispatch',
      ...buildDispatchSpec(deps),
      denialCopy: 'You are not authorized to dispatch tasks here.',
      serverOnlyCopy: 'This command can only be used in a server.',
    },
    deps,
  )

  const executeRecoverCheckout = createRecoverCheckoutCommand(deps)
  const executeCheckoutBackup = createCheckoutBackupCommand(deps)

  const execute = (interaction: ChatInputCommandInteraction): Effect.Effect<void, Error> => {
    // checkout-backup lives under a subcommand GROUP; check it before getSubcommand(true), which
    // would still resolve to 'list'/'delete' but loses the group discriminant we need here.
    if (interaction.options.getSubcommandGroup(false) === 'checkout-backup') {
      return executeCheckoutBackup(interaction)
    }

    const subcommand = interaction.options.getSubcommand(true)

    if (subcommand === 'recover-checkout') {
      return executeRecoverCheckout(interaction)
    }

    if (subcommand === 'ping') {
      return executePing(interaction)
    }

    if (subcommand === 'add-project') {
      return executeAddProject(interaction, deps)
    }

    if (subcommand === 'clear-queue') {
      return executeClearQueue(interaction)
    }

    if (subcommand === 'cancel') {
      return executeCancel(interaction)
    }

    if (subcommand === 'force-release-lock') {
      return executeForceReleaseLock(interaction)
    }

    if (subcommand === 'dispatch') {
      return executeDispatchCommand(interaction)
    }

    return Effect.fail(new Error(`Unknown subcommand: ${subcommand}`))
  }

  return {data, execute}
}
