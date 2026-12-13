<div align="center">

<img src="./assets/banner.svg" alt="Fro Bot Agent Banner" width="100%" />

# Fro Bot Agent

> AI-powered GitHub automation with persistent memory

[![Build Status](https://img.shields.io/github/actions/workflow/status/fro-bot/agent/ci.yaml?style=for-the-badge&label=Build&labelColor=0D0216&color=00BCD4)](https://github.com/fro-bot/agent/actions) [![OpenSSF Scorecard](https://api.securityscorecards.dev/projects/github.com/fro-bot/agent/badge?style=for-the-badge&labelColor=0D0216&color=E91E63)](https://securityscorecards.dev/viewer/?uri=github.com/fro-bot/agent) [![License](https://img.shields.io/badge/License-MIT-FFC107?style=for-the-badge&labelColor=0D0216&color=FFC107)](LICENSE)

[Overview](#overview) · [Getting Started](#getting-started) · [Usage](#usage) · [Configuration](#configuration) · [Development](#development)

</div>

---

## Overview

Fro Bot Agent is a Bun monorepo that runs an [OpenCode](https://opencode.ai/) agent across several surfaces: a **GitHub Action** that responds to repository events (issues, pull requests, comments, reviews, and scheduled runs), a **Discord-first Gateway** daemon with an authenticated operator web/API surface for launching and observing runs outside of CI, a **sandboxed workspace executor** that clones and runs the agent in an isolated container, a **patched OpenCode harness** build/publish pipeline, and shared **runtime/session primitives** used across all of the above. The GitHub Action **preserves OpenCode session state across runs** (on triggers that can write the cache, or with `s3-backup` enabled — see below), while the Gateway starts a fresh OpenCode session per run but persists coordination and run state through its S3-backed control plane.

Traditional CI-based AI agents are stateless: each run starts from scratch, repeating investigations and burning tokens. The GitHub Action restores session state across runs from GitHub Actions cache, but cache writes are unavailable for `issue_comment` and `issues` runs: because those triggers are initiable by an actor without repository write access, GitHub supplies a read-only runner-injected `ACTIONS_RUNTIME_TOKEN` for the whole trigger class, so a run started by a maintainer is affected too, and changing `permissions:` cannot change that token. `workflow_dispatch` and `schedule` runs are not affected; pull request triggers were not observed either way, and fork pull requests carry separate cache-scope restrictions. Enable `s3-backup` for mention-driven continuity; S3 sync is best-effort, so continuity depends on a successful upload. When `s3-backup` is enabled, S3-compatible storage is the canonical durable backend, with Actions cache serving as the fallback when the S3 restore is unavailable or unusable.

### Key Features

- **Persistent memory** — session state survives workflow runs via GitHub Actions cache on triggers that can write it; `issue_comment` and `issues` mention flows require `s3-backup` for continuity, regardless of who triggers them.
- **Multiple triggers** — responds to comments, issues, pull requests, review threads, and scheduled or manually dispatched runs.
- **Discord Gateway** — a daemon that runs OpenCode work from authorized `@fro-bot` mentions and exposes slash commands for setup and operator controls (e.g. adding a project, clearing the queue).
- **Operator web surface** — an authenticated HTTP/SSE control surface for launching, observing, and approving gateway agent runs from a browser.
- **Sandboxed workspace executor** — a workspace-agent container that clones repositories and runs the agent behind an egress-allowlisted proxy, deployable via the `deploy/` Compose stack.
- **Auto-setup** — installs OpenCode on first run; no manual toolchain setup.
- **Security-first** — author-association gating, credential hygiene, and fork-PR protection are enforced, not optional.
- **Observability** — every run writes a summary with metrics and error context.
- **Extensible** — the [Systematic](https://github.com/marcusrbrown/systematic) plugin is installed by default; add your own plugins, agents, and providers through `opencode-config`.

## Getting Started

### 1. Configure credentials

Add an `OPENCODE_AUTH_JSON` secret (Settings → Secrets and variables → Actions) mapping your LLM providers to credentials:

```json
{
  "anthropic": {"type": "api", "key": "sk-ant-api-..."},
  "openai": {"type": "api", "key": "sk-..."}
}
```

Each entry is an API key: `{"type": "api", "key": "..."}`. Any provider OpenCode supports works here — see the [OpenCode docs](https://opencode.ai/docs/).

### 2. Add the workflow

Create `.github/workflows/fro-bot.yaml`:

```yaml
name: Fro Bot Agent
on:
  issue_comment:
    types: [created]

jobs:
  agent:
    # Only run when @fro-bot is mentioned
    if: contains(github.event.comment.body, '@fro-bot')
    runs-on: ubuntu-latest
    permissions:
      contents: write
      issues: write
      pull-requests: write
    steps:
      - uses: actions/checkout@v4
      - uses: fro-bot/agent@v0
        with:
          github-token: ${{ secrets.GITHUB_TOKEN }}
          auth-json: ${{ secrets.OPENCODE_AUTH_JSON }}
          model: anthropic/claude-sonnet-4-6
```

`model` picks the provider and model the run uses. The provider needs credentials, from the secret or from `opencode-config`. Leave it out and the run uses `opencode/big-pickle`, a free model that needs no credentials, whatever the secret holds. To try the Action with no provider account, pass `auth-json: '{}'` and no `model`.

### 3. Mention the agent

Comment `@fro-bot` on any issue or pull request. The agent acknowledges with a reaction, restores its memory, runs the task, and posts a single response with a run summary.

> [!TIP]
>
> The snippet above wires a single trigger. For the complete workflow — every supported trigger, conditional token selection, scheduled tasks, and PR reviews — copy [`docs/examples/fro-bot.yaml`](docs/examples/fro-bot.yaml). To have an agent set it up for you, point it at that file with the prompt below.

```txt
Fetch `https://raw.githubusercontent.com/fro-bot/agent/refs/heads/main/docs/examples/fro-bot.yaml` and follow the instructions at the top of the file to set up the Fro Bot agent workflow for this repository.
```

> [!NOTE]
>
> `@fro-bot` mention triggers require a token whose login matches the mention. `GITHUB_TOKEN` posts as `@github-actions`, so responding to `@fro-bot` needs a PAT or GitHub App token.

## How It Works

Each run moves through a multi-phase pipeline: restore cached session state, discover relevant prior sessions, acknowledge the request, execute the OpenCode agent with full history, publish exactly one comment or review, then prune old sessions and persist session state — to S3 if configured, and to the Actions cache when the trigger permits cache writes. Session state is cached under a branch-scoped key so branches stay isolated while continuity is preserved within a feature branch.

For the full execution model, invariants, and the three data flows, see **[ARCHITECTURE.md](ARCHITECTURE.md)** or the [Execution Lifecycle](docs/wiki/Execution%20Lifecycle.md) deep dive.

## Usage

### Triggers

The agent supports seven event types:

- **`issue_comment`** / **`pull_request_review_comment`** / **`discussion_comment`** — respond to `@fro-bot` mentions in comments and review or discussion threads.
- **`issues`** — auto-triage on open; respond to `@fro-bot` on edit.
- **`pull_request`** — AI code review on open, sync, reopen, ready-for-review, and review-requested (an AI review, not CI).
- **`schedule`** / **`workflow_dispatch`** — run a supplied `prompt` on a cron schedule or manual dispatch.

Comment and issue triggers are gated by author association — only `OWNER`, `MEMBER`, and `COLLABORATOR` are processed. On a pull request, an authorized `@fro-bot` mention can deliver a real PR review, including `APPROVE` where existing review guards allow it, when its response includes a verdict; GitHub reviews can satisfy branch protection. When no verdict is included, the mention posts a comment. Bot accounts are ignored to prevent loops, and fork pull requests are skipped. The full guard expressions, per-trigger behavior, and minimum permissions live in [`docs/examples/fro-bot.yaml`](docs/examples/fro-bot.yaml).

Trusted same-repository, non-fork PR mentions on `issue_comment` from `OWNER`, `MEMBER`, or `COLLABORATOR` can broker a fix commit directly to the PR head branch. Brokered pushes are limited to allowlisted product, docs, and test paths; config, scripts, and CI files are excluded. Use `brokered-push-extra-paths` to opt into additional comma-separated relative path prefixes when a consumer repository keeps product code elsewhere. The default is empty. Protected surfaces remain hard-denied at parse and enforcement time; do not include secrets or execution surfaces such as CI, scripts, manifests, lockfiles, Dockerfiles, or `.git/`. Keep checkout `persist-credentials: false` as shown in the example.

**Credential limits.** On every trigger except `schedule`, `workflow_dispatch` and the events you list in `credential-events` the action keeps `github-token` out of the agent's environment and `gh` config. On every trigger except `schedule` and `workflow_dispatch` it posts the agent's reply itself, as a comment or a review depending on the event. Withholding alone isn't an OS boundary: on Linux runners the agent runs as the same user as the action and can read the token from the action's `/proc` environment. Set `isolate-agent: true` on a GitHub-hosted Linux runner, with a published `fro-bot/agent@<ref>`, to run the agent as a separate local user. It stays off by default because a workflow has to meet its requirements first. Then the agent can't read the action's environment, `$GITHUB_ENV`/`$GITHUB_OUTPUT`, private `RUNNER_TEMP` directories or the rest of the runner's home, and has no `sudo` or Docker socket. It can't read the provider key either: the key stays in a key proxy that the Action runs as a separate process, and the agent only holds a per-run placeholder that works on the proxy's loopback port. It still reads the server password, anything the trigger deliberately provisions (such as the `gh` config in provision mode, or a checkout that persisted credentials in `.git/config`), the checkout, and the network. It isn't a VM boundary. The agent runs in a read-only view of the filesystem: it can write only to the checkout, its response, session and `gh` config directories, its own home and a private temp directory, so it can't change `/usr/local/bin`, `/opt`, the tool cache or any other directory the job runs programs from afterwards. The agent's `PATH` is the runner's, so tools that earlier steps installed in the tool cache (`setup-node`, `setup-uv`) work for it; `bun` and `pnpm` work too: their install roots (`~/.bun/bin`, `~/.bun/install/global`, `~/setup-pnpm`) are readable and executable for it, and nothing else in the runner's home is, including bun's download cache (`~/.bun/install/cache`). The checkout stays writable, and the network is shared. The run fails before setup if `actions/checkout` persisted credentials in `.git/config`, so set `persist-credentials: false`. Without it, pass the agent job a token you'd accept it holding, and publish writes from a separate job when that matters. See [Withholding is not an OS boundary](docs/wiki/Setup%20and%20Configuration.md#withholding-is-not-an-os-boundary).

### Comment examples

```markdown
@fro-bot Can you investigate why the CI tests are failing?
```

```markdown
@fro-bot What did we decide about error handling in the last discussion?
```

### Scheduled maintenance

Run the agent on a schedule to publish one report issue per day:

```yaml
name: Daily Maintenance Report
on:
  schedule:
    - cron: "30 15 * * *"

jobs:
  maintenance:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      issues: write
    steps:
      - uses: actions/checkout@v4
      - uses: fro-bot/agent@v0
        with:
          github-token: ${{ secrets.GITHUB_TOKEN }}
          auth-json: ${{ secrets.OPENCODE_AUTH_JSON }}
          prompt: |
            Perform daily repository maintenance and publish one report issue
            per UTC day, titled "Daily Fro Bot Report — YYYY-MM-DD (UTC)". The
            first line of the body is the marker
            `<!-- fro-bot-daily-report-v1 -->`; identify reports by that marker.
            List open issues (`gh api --paginate
            'repos/{owner}/{repo}/issues?state=open&per_page=100'`) and look up
            today's report by exact title in any state. If either lookup fails,
            change nothing and report the failure. Edit today's report if it
            exists, otherwise create it, with summary metrics, stale issues and
            PRs, and recommended actions. Then close every other open report
            with a comment linking today's. Create, edit, and close reports
            only; do not label, assign, reopen, or comment on anything else.
```

## Configuration

Provide inputs via the `with:` block. Only `github-token` and `auth-json` are required; everything else is optional. [`action.yaml`](action.yaml) is the authoritative, always-current source.

A few inputs most workflows touch:

- **`prompt`** — custom prompt; required for `schedule` and `workflow_dispatch`.
- **`system-prompt-append`** — trusted, static guidance added to the root agent's system prompt.
- **`agent`** / **`model`** — choose the agent (a primary agent, not a subagent) or the model (`provider/model`). With no `model`, the run uses `opencode/big-pickle`, a free model that needs no credentials. Supplying credentials in `auth-json` does not change that: set `model` to run on your own provider. The Action leaves every built-in provider enabled unless you restrict them in `opencode-config`; see [Choosing a model and restricting providers](docs/wiki/Setup%20and%20Configuration.md#choosing-a-model-and-restricting-providers).
- **`timeout`** — OpenCode execution timeout in milliseconds; governs the Action's internal execution deadline only, not the whole GitHub Actions job. Default `1800000` (30 minutes); `0` disables the Action-internal execution deadline. Set the job's `timeout-minutes` as the whole-job/process backstop, with headroom beyond this value for setup, fallback response delivery, and cleanup.
- **`response-mode`** — `github` (default) posts exactly one comment or review; `none` suppresses all GitHub writes and uses the run log as the response surface.
- **`credential-events`** — opt in to giving the model the `github-token` on mention events: a comma-separated list of `issue_comment`, `issues`, `pull_request_review_comment` and `discussion_comment`, empty by default. On a fork pull request, or one whose head can't be resolved, the credential is withheld anyway. The agent can otherwise push a branch and open a PR when a mention asks for one, but the Action still posts the reply or review from the response file, with the same guards, and does not push for the agent. You accept that the model reads content the author gate doesn't authenticate while it holds the token. See [Giving mention events the credential](docs/wiki/Setup%20and%20Configuration.md#giving-mention-events-the-credential).
- **`expect-delivery`** — opt in to a delivery check for runs where the agent posts to GitHub itself (`schedule` and `workflow_dispatch` with `response-mode: github`). `comment:<n>` needs a comment on issue or PR `n`, `update:<n>` needs a body edit of issue `n` or a comment on it, and `infer` has the agent list what it delivered in a receipt. After the run, the Action reads each target back and fails the job with `not-delivered`, `wrong-target` or `unverifiable`. It works with PAT credentials only in this release, and `infer` checks that the listed writes are real, not that they are the right ones. See [Checking that a run delivered](docs/wiki/Setup%20and%20Configuration.md#checking-that-a-run-delivered).
- **`brokered-push-extra-paths`** — optional comma-separated relative path prefixes to add to the brokered-push allowlist; defaults to empty. Protected surfaces are hard-denied at the root by prefix screening and within opted-in prefixes by path-segment/basename screening; files admitted by the default allowlist remain governed by the default rules. Do not stage secrets or execution surfaces.

<details>
<summary><strong>All inputs</strong></summary>

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `github-token` | Yes | — | GitHub token (App installation token or PAT) with write permissions |
| `auth-json` | Yes | — | JSON object mapping provider IDs to auth configs. These credentials are used only by a model on those providers: set `model` to choose one. Pass `{}` to run on the free default model with no credentials |
| `trusted-head-sha` | No | — | Trusted same-repository PR head SHA anchor used for brokered pushes; empty when unavailable |
| `prompt` | No | — | Custom prompt for the agent |
| `system-prompt-append` | No | — | Trusted, static guidance appended to the root agent's system prompt (not subagents'). Never build it from event payloads or PR content, and never put secrets in it. See [System Policy](docs/wiki/Prompt%20Architecture.md#system-policy) |
| `output-mode` | No | `auto` | Requested delivery mode for `schedule`/`workflow_dispatch` runs (`auto`, `working-dir`, `branch-pr`) |
| `session-retention` | No | `50` | Number of sessions to retain before pruning |
| `s3-backup` | No | `false` | Enable S3 write-through backup. Also enables Action coordination: a lock acquisition error fails the run (`invocation-outcome=failed`) instead of running unlocked |
| `s3-bucket` | No | — | S3 bucket for backup (required if `s3-backup` is true) |
| `aws-region` | No | — | AWS region for the S3 bucket (`auto` for R2) |
| `s3-endpoint` | No | — | Custom S3-compatible endpoint URL (R2, B2, MinIO) |
| `s3-prefix` | No | `fro-bot-state` | Prefix for all S3 keys |
| `s3-expected-bucket-owner` | No | — | 12-digit AWS account ID of the expected bucket owner |
| `s3-allow-insecure-endpoint` | No | `false` | Allow HTTP endpoints and loopback/private-network addresses (local MinIO dev only); metadata endpoints (169.254.169.254, 169.254.170.2, 100.100.100.200, fd00:ec2::254, `metadata.google.internal`) stay blocked |
| `s3-sse-kms-key-id` | No | — | Customer-managed KMS key ID for SSE-KMS. Requires the effective mode to be `aws:kms`: on a custom endpoint the default is `AES256`, so also set `s3-sse-encryption: aws:kms` |
| `s3-sse-encryption` | No | Endpoint-dependent | `aws:kms` (AWS S3) or `AES256` (custom endpoints) |
| `agent` | No | — | Agent to use (a primary agent, not a subagent). When unset, the host's default agent runs (Systematic's `orchestrator`) |
| `model` | No | `opencode/big-pickle` | Model to run, in `provider/model` format. The default is a free model that needs no credentials; supplying `auth-json` does not change it, so set `model` to run on your own provider |
| `timeout` | No | `1800000` | OpenCode execution timeout in milliseconds; Action-internal only, not the job timeout (`0` = no Action-internal deadline) |
| `opencode-version` | No | Source-pinned (stock OpenCode V2) | OpenCode CLI version to install. Unset, and `latest`, mean the stock OpenCode V2 release pinned in the Action (digest-verified). Only that recorded release is supported: the exact pin, with or without a leading `v`, is accepted, and any other version fails input parsing before anything is downloaded. A V1 value (a stock `1.x` version or a `+harness.`/`-harness.` build) fails the same way, with an error saying the Action no longer runs V1. See [Moving to OpenCode V2](#moving-to-opencode-v2). Setup runs on every invocation (gh auth, git identity and the Systematic config are applied each time), and the Action runs the binary setup provides, not one already on the runner. |
| `systematic-version` | No | Source-pinned | Systematic plugin version to register |
| `skip-cache` | No | `false` | Skip session cache restore and save |
| `repo-skills` | No | `false` | OpenCode V2 only. Load the repository's `.agents/skills` on trusted runs: `schedule` and `workflow_dispatch`, or a same-repository `pull_request`, `issue_comment` or `issues` event from an `OWNER`, `MEMBER` or `COLLABORATOR`. Skills always come from the default branch, freshly fetched from the base repository on every run — never the checkout, a dispatched branch or a PR head. They are copied into a run-scoped directory (symlinks rejected, size bounded, bundled skill names protected) that is removed when the run ends; project config stays disabled |
| `isolate-agent` | No | `false` | Run the OpenCode server and every tool it starts as a separate unprivileged local user. GitHub-hosted Linux runners with passwordless `sudo` only (not self-hosted, container jobs, macOS or Windows); the run fails before setup on anything else. Requires `persist-credentials: false` (and the default `lfs: false`) on checkout and a published `fro-bot/agent@<ref>`: a local `uses: ./` install, or any alias to one, is refused, because the Action's own files must not be writable by the agent. The agent sees a read-only view of the filesystem except the checkout and its own directories; treat the writable checkout as untrusted in later workflow steps. Provisioned credentials stay readable by the model; the provider key and remote MCP `headers` do not (a key proxy holds them; the run fails before setup if `auth-json` or `opencode-config` has a provider the proxy can't serve, such as Bedrock or Vertex, or a setting that would skip the proxy). Don't run two isolated steps in one job. See [Withholding is not an OS boundary](docs/wiki/Setup%20and%20Configuration.md#withholding-is-not-an-os-boundary) |
| `agent-state-home` | No | — | With `isolate-agent: true`, an absolute directory inside the checkout used as the agent's `XDG_STATE_HOME`: created if missing, handed to the agent for the run and taken back after, so state a tool keeps there (a run record, a ledger) stays in the checkout. A relative path, a path outside the checkout or a symlink fails the run; ignored without `isolate-agent` |
| `trace-endpoint` | No | — | Turns on tracing of the run. The full `https` URL of your OpenTelemetry collector's traces route. Traces hold the prompts, tool calls and tool results of the run, so send them only to a collector you control. A value that isn't accepted turns tracing off with a warning and never fails the run. See [Tracing a run](docs/wiki/Setup%20and%20Configuration.md#tracing-a-run) |
| `trace-headers` | No | — | The collector credential for `trace-endpoint`, one `Name: value` header per line. Keep it in a secret and use a key that can only write traces. With `isolate-agent: true` the agent can't read it; without, it can |
| `opencode-config` | No | — | JSON deep-merged into the OpenCode config. Add `enabled_providers` or `disabled_providers` to restrict which providers a run can use; see [Choosing a model and restricting providers](docs/wiki/Setup%20and%20Configuration.md#choosing-a-model-and-restricting-providers) |
| `systematic-config` | No | — | JSON deep-merged into the Systematic plugin config |
| `dedup-window` | No | `600000` | Skip a run if the agent already ran for the same PR/issue within this window (ms); `0` disables |
| `response-mode` | No | `github` | `github` posts one comment/review; `none` suppresses all GitHub writes |
| `credential-events` | No | Empty | Comma-separated mention events (`issue_comment`, `issues`, `pull_request_review_comment`, `discussion_comment`) on which the model holds `github-token` for requested work; the Action still posts the reply. `schedule` and `workflow_dispatch` always hold it. See [Giving mention events the credential](docs/wiki/Setup%20and%20Configuration.md#giving-mention-events-the-credential) |
| `expect-delivery` | No | Empty | Opt-in delivery check for `model-gh` runs: `comment:<n>`, `update:<n>` or `infer`. Fails the job when the declared deliverable isn't found. PAT credentials only; see [Checking that a run delivered](docs/wiki/Setup%20and%20Configuration.md#checking-that-a-run-delivered) |
| `review-skip-label` | No | `skip-agent-review` | PR label that suppresses automatic PR-event reviews (case-insensitive); authorized mentions and review requests naming the bot still run; empty disables |
| `brokered-push-extra-paths` | No | Empty | Comma-separated relative path prefixes added to brokered pushes; protected surfaces are denied at the root by prefix screening and within opted-in prefixes by segment/basename screening; default-allowlisted files remain governed by default rules; do not include secrets or execution surfaces |
| `matrix-context` | No | `${{ toJSON(matrix) }}` | Internal; do not set. Derives a short hash that keeps one matrix leg's cache key, log artifact name, and run-scoped session key distinct from its sibling legs (with `GITHUB_JOB`) |

**Outputs**

| Output | Description |
| --- | --- |
| `session-id` | OpenCode session ID used for this run |
| `resolved-output-mode` | Resolved delivery mode (`working-dir`, `branch-pr`, or empty) |
| `brokered-push-allowlist` | JSON effective brokered-push allowlist |
| `cache-status` | Cache restore status (`hit`, `miss`, `corrupted`) |
| `cache-save-result` | Cache save outcome for the main step (`durable`, `store-only`, `skipped`, `declined-for-safety`, `not-persisted`); `declined-for-safety` means the save was deliberately refused because persistence safety could not be confirmed and will not be retried, distinct from `not-persisted`, which the post-action hook does retry; set from the main step only — the post-action retry reports its outcome to the job summary, never to this output |
| `model` | Root session's `provider/model` as of the run's end (the last model it ran); empty when unknown. Delegated subagents may run other models |
| `tokens-input` | Input tokens used by this invocation, including delegated subagents (which may run other models); empty when unknown |
| `tokens-output` | Output tokens used by this invocation, including delegated subagents; reasoning tokens are not counted. Empty when unknown |
| `tokens-cache-read` | Cache-read tokens used by this invocation, including delegated subagents; empty when unknown |
| `tokens-cache-write` | Cache-write tokens used by this invocation, including delegated subagents; empty when unknown |
| `cost-usd` | USD cost of this invocation as a plain decimal, including delegated subagents. Empty when any contributing cost is unknown, never `0` for a missing one; `0` is what OpenCode reported |
| `duration` | Run duration in milliseconds |

The usage outputs cover this invocation only, not the session's earlier runs, and are read after background work settles. A figure is published only when it is complete: tokens and cost are empty when a subagent's usage, the server's list of this invocation's subagent sessions, the continued session's starting point, or an overflow restart's first attempt cannot be read within a 5 s budget, and `cost-usd` is also empty when any cost is unknown (`model` is kept). A failed run publishes what it can read after its work stopped. The run also logs one plain line, `fro-bot usage: model=… tokens-input=… tokens-output=… tokens-cache-read=… tokens-cache-write=… cost-usd=… scope=invocation` (find it with `gh run view --log | grep 'fro-bot usage:'`). Usage that was not read logs no line.

`brokered-push-allowlist` is empty (`''`) when a run exits before finalize; treat empty or absent as “not resolved,” never as an empty allowlist. In `defaultPaths`, `*` means exactly one path segment (matching enforcement’s `[^/]+`), not unbounded depth for consumer glob libraries.

</details>

### Durable object storage (S3)

GitHub Actions cache is the default backend when S3 is disabled. Set `s3-backup: true` to make S3-compatible storage the canonical durable backend; Actions cache remains the fallback. Restore tries S3 first, then falls back to Actions cache when S3 misses, fails, finds sidecars without the main database, or contains a corrupt database. Saves write S3 before Actions cache; failures in either storage path are non-fatal and logged honestly. This setting is also required for session continuity on `issue_comment` and `issues` runs; see [Session Persistence](docs/wiki/Session%20Persistence.md).

```yaml
- uses: fro-bot/agent@v0
  with:
    github-token: ${{ secrets.GITHUB_TOKEN }}
    auth-json: ${{ secrets.OPENCODE_AUTH_JSON }}
    s3-backup: true
    s3-bucket: my-agent-sessions
    aws-region: us-east-1
    s3-expected-bucket-owner: "123456789012"
  env:
    AWS_ACCESS_KEY_ID: ${{ secrets.AWS_ACCESS_KEY_ID }}
    AWS_SECRET_ACCESS_KEY: ${{ secrets.AWS_SECRET_ACCESS_KEY }}
```

With `s3-backup` enabled, the Action coordinates writers through a lease on the session store, and a run that finds the lease held is declined (`agent: blocked`). If your workflow runs for several issues or pull requests at once, add a job-level `concurrency` block so those runs queue (FIFO, up to 100 pending) instead of being skipped. `cancel-in-progress` must stay `false` or unset when using `queue: max`.

```yaml
jobs:
  fro-bot:
    concurrency:
      group: fro-bot-action-session-store
      cancel-in-progress: false
      queue: max
```

For Cloudflare R2, Backblaze B2, or MinIO, set `s3-endpoint` and `s3-sse-encryption: AES256` (see the S3 inputs above and [`action.yaml`](action.yaml)). Credentials must come from env vars or IAM roles, never action inputs; the principal needs `s3:GetObject`, `s3:PutObject`, and `s3:DeleteObject` on the scoped object-key prefix, plus `s3:ListBucket` on the bucket constrained to that prefix. The [Setup and Configuration](docs/wiki/Setup%20and%20Configuration.md) deep dive covers the cache and storage strategy in full.

### MCP servers

On OpenCode V2 you can give the agent [MCP](https://modelcontextprotocol.io/) servers through `opencode-config`. Both spellings OpenCode V2 reads work: `mcp.<name>` and `mcp.servers.<name>`. A local server starts a command on the runner (`command` array, optional `cwd` and `environment`); a remote server is a URL (`url`, optional `headers`).

```yaml
- uses: fro-bot/agent@v0
  with:
    github-token: ${{ secrets.GITHUB_TOKEN }}
    auth-json: ${{ secrets.OPENCODE_AUTH_JSON }}
    opencode-config: |
      {
        "mcp": {
          "docs": {"type": "local", "command": ["npx", "-y", "my-docs-mcp"]},
          "wiki": {"type": "remote", "url": "https://mcp.example.com/mcp"}
        }
      }
```

- **On every trigger except `schedule`, `workflow_dispatch` and the events listed in `credential-events`, only static local servers run.** Untrusted text drives the agent on those triggers. The Action keeps a server only if its `type` is `local` and no `{file:...}` or `{env:...}` reference appears anywhere in its definition, including its name and every nested field. It drops every other server: all `remote` servers, any server with a reference, and any entry that is malformed. If no server is left, the `mcp` key is removed. A local server's `environment` is allowed when it holds no references. The Action logs the kept and dropped servers by name, never a value. OpenCode resolves `{file:...}` and `{env:...}` references in the config text before it reads it, which is why a server with one cannot be kept. On `workflow_dispatch`, `schedule` and the events listed in `credential-events`, `mcp` is used as written.
- **A kept server is trusted operator code, not a sandbox.** Its command comes from your workflow config and runs on the runner, and it can read what the checkout and the runner allow. The command, its arguments and any literal `environment` values reach a process that the checkout controls, so do not put secrets there. The Action does not block fork pull requests: keep that restriction in your workflow.
- **`{env:...}` references are not allowed in `opencode-config` on those triggers.** Setup fails if the text contains `{env:` anywhere (a key, a value or a nested string). OpenCode splices the environment value into the config text before it parses it, so a value an attacker influences, such as a branch name, could add structure to the config. `{file:...}` references are still allowed, and `{env:...}` is unchanged on the other triggers.
- **A bad shape fails setup** on those other triggers. A server needs `type`, plus a non-empty `command` array (local) or an `http(s)` `url` (remote). `environment` and `headers` must be string maps, `enabled` and `codemode` booleans, `timeout` a positive integer, and `mcp.timeout` a positive integer or an object of positive integers. Two names that become the same tool prefix are rejected. Fields only the native `mcp.servers` spelling has are passed through for OpenCode to check, and so is any string that holds a `{env:...}` or `{file:...}` reference (a `url`, a `type`, a number): OpenCode resolves it first, so it checks the result.
- **The Action adds no permission rule for a server.** The default agent already allows MCP tools; the read-only subagents (`explore`, `title`, `summary`) do not get them. `permission` in `opencode-config` is still stripped. Only add servers you trust with the run.
- **The model reaches the tools through Code Mode** (`tools.<server>.<tool>(...)` inside OpenCode's `execute` tool) unless you set `"codemode": false` on the server. Servers connect in the background after startup, so a slow-starting server may not be usable on the first turn.
- **The agent can read every value in `opencode-config`, with one exception.** The exception is a remote server's `headers` under `isolate-agent`: the key proxy holds them and the agent's config points the server at the proxy. Without `isolate-agent`, the headers are readable too. So is everything else in `opencode-config`, including local-server `environment` and `{file:...}` references. The server receives the config in its environment (`OPENCODE_CONFIG_CONTENT`) and the agent's shell inherits it. The token behind a brokered header still works for the agent through the proxy, so scope it to what the run needs. Setup refuses brokered servers the proxy can't protect, such as one with a non-`https` URL, an `{env:...}` reference or `oauth`. See [remote MCP headers](docs/wiki/Setup%20and%20Configuration.md#isolate-agent-remote-mcp-headers). Provider keys belong in `auth-json`, which goes through the key proxy.

## Moving to OpenCode V2

The Action runs stock [OpenCode V2](https://opencode.ai/) only. The V1 path and the patched harness build are gone from the Action. This is a breaking change for any workflow that pins `opencode-version` to a V1 value.

- **`opencode-version`**: leave it unset (or `latest`) for the pinned V2 release. A V1 value (`1.19.4`, `1.19.5+harness.bf7f7dfe`, `1.19.5-harness.bf7f7dfe`) fails input parsing with an error that names the input and the value. So does any other version that is not the pin (for example `2.3.0`): only the recorded release is supported, and a matching binary already on the runner is never reached. The Action never tries to download it.
- **`auth-json`**: only `{"type": "api", "key": "..."}` entries are accepted. An old `{"apiKey": "..."}` entry, or an `oauth`/`wellknown` entry, fails setup.
- **`opencode-config`**: `permission`, `tools`, `autoupdate` and `subagent_depth` are stripped with a warning, not translated.
- **Session history**: a V2 run restores session history only from V2 cache and S3 saves, so a repository whose only history is a V1 cache entry or S3 object starts fresh. A V1 `opencode.db` already on disk is still imported. V1 S3 objects are left untouched. A run saves session state only after it has restored the cache and started the V2 server: a run that ends earlier (a rejected input, a failed setup, a skipped event) saves nothing, so stale data on a persistent runner can't replace good V2 history.
- **Rollback**: pin the Action itself to the last release that still ran V1, `fro-bot/agent@v0.137.0`, and set `opencode-version` to the V1 harness build (`1.19.5+harness.bf7f7dfe`) if you want V1. Release tags are immutable, so the pin keeps working. Releases after `v0.137.0` run V2 only.
- **History forks on rollback.** A V1 run cannot see sessions created on V2, and a later V2 run keeps its own copy. Nothing reconciles the two.

See [Setup and Configuration](docs/wiki/Setup%20and%20Configuration.md) for how the version is resolved and verified.

## Repository Structure

The repository is a Bun monorepo: the Action's logic lives in the layered root `src/`, alongside the `apps/workspace-agent` sandboxed executor and the gateway, harness, and runtime packages under `packages/`; the `deploy/` directory holds the Docker Compose stack that runs the gateway and workspace executor behind a mitmproxy egress proxy enforcing an allowlist of permitted outbound hosts. See **[STRUCTURE.md](STRUCTURE.md)** for the directory layout, key file locations, and where to add new code, and **[deploy/README.md](deploy/README.md)** / **[apps/workspace-agent/README.md](apps/workspace-agent/README.md)** for running the gateway and workspace stack.

## Development

For the full contributor workflow — setup, the command surface, testing standards, commit conventions, and the git hooks — see **[CONTRIBUTING.md](CONTRIBUTING.md)**. A quick glance:

```bash
bun install       # Install dependencies
bun run test      # Run the test suites
bun run build     # Type-check + bundle to committed dist/
bun run lint      # Lint (includes the committed-dist/ check)
```

- **Node.js 24** (see `.node-version`) and **Bun** (see `package.json` `packageManager`).
- Tests are Vitest, colocated as `*.test.ts`. Run one with `bunx vitest run packages/runtime/src/agent/prompt.test.ts`.

## Documentation

- **[ARCHITECTURE.md](ARCHITECTURE.md)** — system design, invariants, the execution flows, and cross-cutting concerns.
- **[STRUCTURE.md](STRUCTURE.md)** — directory layout, key file locations, and where to add new code.
- **[CONTRIBUTING.md](CONTRIBUTING.md)** — setup, the command surface, testing standards, and commit conventions.
- **[SECURITY.md](SECURITY.md)** — vulnerability reporting and the security posture.
- **[AGENTS.md](AGENTS.md)** — conventions, anti-patterns, and commands in one operational page.
- **[docs/wiki/](docs/wiki/index.md)** — deep dives on the architecture, execution lifecycle, prompt design, operator surface, and [troubleshooting](docs/wiki/Troubleshooting.md).

## Resources

- [OpenCode Documentation](https://opencode.ai/docs/) — the OpenCode platform.
- [Systematic](https://github.com/marcusrbrown/systematic) — the OpenCode plugin installed by default.
- [GitHub Actions Documentation](https://docs.github.com/en/actions) — Actions reference.

## License

[MIT](LICENSE) © Marcus R. Brown
