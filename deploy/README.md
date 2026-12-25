# fro-bot Deploy Stack

Docker Compose v2 stack for the fro-bot gateway. Runs three services:

| Service     | Role                                                                              |
| ----------- | --------------------------------------------------------------------------------- |
| `gateway`   | Discord gateway daemon — connects to Discord, handles slash commands and mentions |
| `workspace` | Workspace agent container — sandboxed git + OpenCode execution                    |
| `mitmproxy` | Egress proxy enforcing an allowlist of permitted outbound hosts                   |

## Prerequisites

- Docker 24+ with Compose v2 (`docker compose version`)
- Access to a Discord application (bot token + application ID)
- An S3-compatible object store (bucket, region, optional endpoint). The gateway checks these settings at startup; see [Object-store settings](#object-store-settings).

## Testing-Only Configuration (Discord Plumbing)

If you're just verifying the gateway connects to Discord and responds to slash commands and mentions, you do not need a working S3 bucket. The gateway daemon validates its object-store settings at startup but does not write to S3 in v1.

For testing-only:

- Put any plausible-looking values in `deploy/secrets/s3-bucket` and `deploy/secrets/s3-region` (e.g. `test-bucket` and `us-east-1`). Startup requires both to be non-empty. If you also set an endpoint, prefix or encryption mode, those must pass their rules too (see [Object-store settings](#object-store-settings)).
- Leave `OBJECT_STORE_HOSTS` unset in `deploy/.env`. The default fail-closed behaviour blocks all S3 traffic — fine for testing, since no S3 calls are made.
- Use a real bucket and `OBJECT_STORE_HOSTS` value once you exercise the workspace executor (repo clone via `/fro-bot add-project` and the OpenCode mention loop), which reaches S3-backed state and external hosts.

## One-Time Setup

### 1. Copy the override example

```bash
cp deploy/compose.override.example.yaml deploy/compose.override.yaml
# Edit compose.override.yaml for your environment (e.g. expose mitmproxy web UI in dev)
```

`compose.override.yaml` is gitignored — never commit it.

### 2. Create secrets

Create one file per secret under `deploy/secrets/`. Files must be readable only by the owner (`chmod 0600`).

```bash
mkdir -p deploy/secrets
echo -n 'YOUR_DISCORD_BOT_TOKEN'      > deploy/secrets/discord-token
echo -n 'YOUR_DISCORD_APP_ID'         > deploy/secrets/discord-application-id
echo -n 'your-s3-bucket-name'         > deploy/secrets/s3-bucket
echo -n 'us-east-1'                   > deploy/secrets/s3-region  # use 'auto' for R2 and MinIO
# Optional — leave empty for standard AWS S3; set for R2 or other S3-compatible stores.
touch deploy/secrets/s3-endpoint
# echo -n 'https://your-endpoint.r2.dev' > deploy/secrets/s3-endpoint
# Optional — AWS credentials for explicit S3 authentication. Leave empty
# to fall back to the SDK default credential chain (env vars, ~/.aws,
# or EC2/EKS instance role).
```

> **Pair contract:** `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` must both be provided or both left empty. `AWS_SESSION_TOKEN` is only used when the pair is present — it is ignored otherwise. With neither pair value set, the AWS SDK default credential chain takes over (env vars, `~/.aws`, EC2/EKS instance role).

> **Rotation:** Static credentials read from `AWS_*_FILE` are loaded at gateway startup. Rotate by writing the new value into the secret file and restarting the gateway container. For refreshable credentials (STS temporary tokens, EC2/EKS instance roles), leave the pair empty and rely on the SDK default credential chain — it refreshes without restart.

```sh
touch deploy/secrets/aws-access-key-id
touch deploy/secrets/aws-secret-access-key
touch deploy/secrets/aws-session-token
# echo -n 'AKIAI...' > deploy/secrets/aws-access-key-id
# echo -n 'wJal...' > deploy/secrets/aws-secret-access-key
# echo -n 'FwoG...' > deploy/secrets/aws-session-token  # only for STS temporary credentials
# Optional — guild-scoped slash command registration (propagates in ~5s vs up to 1h globally).
# Leave the file empty (or omit the echo) to register slash commands globally instead:
touch deploy/secrets/discord-guild-id
# echo -n 'YOUR_GUILD_ID' > deploy/secrets/discord-guild-id
# Optional — opt into Discord privileged intents. Leave the file empty
# to use the non-privileged baseline (Guilds + GuildMessages only). Set
# the contents to a comma-separated list of `MessageContent` and/or
# `GuildMembers` to opt in. Operators rotating intents must restart
# the gateway after writing the new value.
touch deploy/secrets/discord-privileged-intents
# echo -n 'MessageContent,GuildMembers' > deploy/secrets/discord-privileged-intents

# Workspace OpenCode bearer token (required for the OpenCode attach path).
# The workspace proxy validates this token; the gateway presents the same
# value when attaching. Generate a strong shared secret:
openssl rand -hex 32 > deploy/secrets/workspace-opencode-token

# Optional — override the workspace OpenCode proxy URL.
# Default: http://workspace:9200 (internal Docker Compose service name).
# Change only if the workspace container is not on the same Compose network.
touch deploy/secrets/workspace-opencode-url
# echo -n 'http://workspace:9200' > deploy/secrets/workspace-opencode-url

# OpenCode provider credentials for the @fro-bot mention loop (API-key auth.json
# blob). Required for the mention loop; leave empty for clone-only deployments.
# Use a least-privilege, rotatable provider key — the workspace runs cloned repo
# code alongside this credential. Rotate by replacing the file and restarting.
touch deploy/secrets/workspace-opencode-auth
# echo -n '{"anthropic":{"type":"api","key":"sk-..."}}' > deploy/secrets/workspace-opencode-auth

# Optional — Discord role ID that grants trigger authorization.
# If set, only members with this role may @-mention the bot to start an agent run.
# If unset, falls back to guild-level ManageChannels permission.
touch deploy/secrets/gateway-trigger-role-id
# echo -n 'YOUR_ROLE_ID' > deploy/secrets/gateway-trigger-role-id

# Discord user IDs allowed to run /add-project, one per line (17-20 digit snowflakes;
# blank lines and # comments are ignored). A binding is what authorizes access to a
# repository on the operator web surface, so only listed users may create one. They
# still need guild-level ManageChannels. An EMPTY file makes /add-project refuse
# everyone, and the gateway logs a startup warning.
touch deploy/secrets/gateway-binder-allowlist
# printf '%s\n' 'YOUR_DISCORD_USER_ID' > deploy/secrets/gateway-binder-allowlist

# Optional — canonical Fro Bot persona for the @-mention loop. When set, the
# persona text is prepended to the Discord agent prompt so responses carry Fro
# Bot's voice; if unset, the loop falls back to built-in Discord guidance
# (fail-soft). Provision the canonical file from fro-bot/.github
# persona/fro-bot-persona.md, then uncomment GATEWAY_PERSONA_FILE + its bind-mount
# in compose.yaml. (Mention replies hide chain-of-thought and read-only tool
# noise, and summarize tool actions, regardless of whether the persona is set.)
touch deploy/secrets/gateway-persona
# cp /path/to/fro-bot-persona.md deploy/secrets/gateway-persona

# Optional — announce/presence endpoint (opt-in). The gateway exposes an
# HMAC-verified POST /v1/announce presence webhook ONLY when BOTH of these are
# set; set NEITHER to leave it disabled (the default). Setting exactly one
# causes a fail-fast both-or-neither startup error. To enable, create both
# secrets AND uncomment the matching env entries + bind-mounts in compose.yaml:
#
# openssl rand -hex 32 > deploy/secrets/gateway-webhook-secret
# echo -n 'YOUR_PRESENCE_CHANNEL_ID' > deploy/secrets/gateway-presence-channel-id

# GitHub App credentials (required — see "GitHub App" section below)
echo -n 'YOUR_GITHUB_APP_ID'          > deploy/secrets/github-app-id
cp ~/Downloads/your-app.private-key.pem deploy/secrets/github-app-private-key

chmod 0600 deploy/secrets/*
```

> **Important:** All files under `deploy/secrets/` must exist before running `docker compose config`, `up`, or `down`. Compose bind-mounts these paths unconditionally — if a file is missing, Docker creates an empty directory at the mount target and the gateway will fail to read the secret. For optional secrets that you don't want to set (e.g. `discord-guild-id`), create the file empty: `touch deploy/secrets/discord-guild-id`. The gateway treats empty and whitespace-only files as unset.

`deploy/secrets/` is gitignored — never commit secret files.

### Object-store settings

The gateway reads these through one shared parser, the same one the Action uses. Each setting accepts a `_FILE` form. An empty value counts as unset, and a blank `_FILE` (empty or whitespace-only) defers to the same-named env var. A non-blank file wins over env. Startup fails with the setting's name and the rule it broke, and the error never prints the value.

| Variable | Default | Rule |
| --- | --- | --- |
| `S3_BUCKET` | — | Required |
| `S3_REGION` | — | Required. Falls back to `AWS_REGION` when unset. Use `auto` for R2 and MinIO |
| `S3_ENDPOINT` | AWS S3 | `https://` unless `S3_ALLOW_INSECURE_ENDPOINT=true`. Loopback, link-local and private-network addresses need the flag. Cloud metadata addresses are always rejected |
| `S3_ALLOW_INSECURE_ENDPOINT` | off | Only the exact value `true` turns it on. It allows an `http://` or private-address endpoint (local MinIO). It never allows a metadata address |
| `S3_PREFIX` | `fro-bot-state` | Must pass the key-prefix rule (no traversal, no absolute path, no control characters) |
| `S3_SSE` | `aws:kms` on AWS S3, `AES256` on a custom endpoint | `aws:kms` or `AES256`, case-sensitive |
| `S3_SSE_KMS_KEY_ID` | — | Requires the effective mode to be `aws:kms`. On a custom endpoint, set `S3_SSE=aws:kms` too, or a key alone is rejected |
| `S3_EXPECTED_BUCKET_OWNER` | — | The 12-digit AWS account ID the bucket must belong to |

The compose file mounts secrets only for the bucket, region and endpoint. Set the others as `environment:` entries on the `gateway` service in `compose.override.yaml`, or point a `*_FILE` variable at a file you mount yourself. Don't add new secret mounts to `compose.yaml` for them.

```yaml
services:
  gateway:
    environment:
      S3_PREFIX: fro-bot-state
      S3_SSE: AES256
      S3_EXPECTED_BUCKET_OWNER: "123456789012"
```

### 3. Bootstrap the mitmproxy CA

Run once to generate the mitmproxy CA and place it in the shared Docker volume:

```bash
bash deploy/init-certs.sh
```

This is idempotent — safe to run again; skips if the CA already exists.

## Starting the Stack

```bash
docker compose -f deploy/compose.yaml -f deploy/compose.override.yaml up -d
```

Or without an override file:

```bash
docker compose -f deploy/compose.yaml up -d
```

## Viewing Logs

```bash
# Follow gateway logs
docker compose -f deploy/compose.yaml logs -f gateway

# Follow all services
docker compose -f deploy/compose.yaml logs -f
```

## Validating the Stack

After `up -d`, run the smoke-test script:

```bash
bash deploy/validate-stack.sh
```

This checks:

- Compose YAML is valid
- Service status
- Recent log output
- Gateway exit code (fails if gateway crashed in the last cycle)

## Gateway Readiness

The gateway container is considered healthy only after three conditions are all true:

1. The Discord `clientReady` event has fired — the bot is fully connected and ready to receive events. At that point the process writes `/var/run/fro-bot/gateway-ready`.
2. The daemon process (PID 1) is still alive (`kill -0 1`).
3. mitmproxy is reachable via TCP (`nc -z mitmproxy 8080`, using the busybox `nc` already in the base image — no extra package) — makes mitmproxy loss visible: if mitmproxy crashes but leaves its CA cert file on disk, the gateway shows `unhealthy` in `docker ps` so the problem is immediately apparent.

The flag is cleared at process startup, so a stale `/var/run/fro-bot/gateway-ready` from a prior container run cannot mask a current-run failure. `docker compose up --wait` blocks until the gateway is genuinely connected to Discord before returning.

The healthcheck is baked into `deploy/gateway.Dockerfile` — there is no override in `compose.yaml`. Note that `restart: unless-stopped` only acts on process exit, not healthcheck failure; an `unhealthy` gateway requires operator intervention (restart the stack or investigate logs). Automatic restart on healthcheck failure would require an autoheal sidecar or an in-process probe that exits the gateway — both are out of scope here.

## Upgrading existing deployments

The compose stack bind-mounts each secret file individually with `create_host_path: false`. A missing source file produces a clear `docker compose up` error instead of silently materializing as a directory. This is the fail-fast diagnostic — but it means **every time the compose stack adds a new optional secret, existing deployments must `touch` the new file before their next `docker compose up`**.

The `workspace-repos` named volume is created automatically by Docker Compose on the first `up` after this change — no manual step is required. Existing repo checkouts in the container's ephemeral filesystem are not migrated; the workspace will re-clone them on the next mention.

Run the full `touch` block from [Create secrets](#2-create-secrets) on every upgrade. It is idempotent: `touch` on an existing file is a no-op, but a missing file gets created empty. A blank secret file (empty or whitespace-only) means "secret not set", and it is an opt-out: the gateway never falls back to a same-named env var. A `_FILE` path that does not exist is different: the gateway falls back to the same-named env var. The object-store settings above are the one exception to the first rule: a blank `_FILE` there defers to the env var.

### Object-store settings validation (rollout)

The gateway now rejects a bad object-store setting at startup. Before it starts a deployment on this version, check:

- **`S3_ENDPOINT`.** An `http://`, loopback, link-local or private-address endpoint now needs `S3_ALLOW_INSECURE_ENDPOINT=true`. Use that only for local MinIO. A cloud metadata address is rejected even with the flag. An empty endpoint file is fine.
- **Encryption mode.** Confirm what the production bucket accepts. With no `S3_SSE`, AWS S3 gets `aws:kms` and a custom endpoint gets `AES256`. If an AWS bucket accepts only SSE-S3, set `S3_SSE=AES256`.
- **Region.** `S3_REGION` is the canonical name, with `AWS_REGION` as a fallback. R2 and MinIO deployments set `S3_REGION=auto`.
- **`S3_ALLOW_INSECURE_ENDPOINT`.** It follows the object-store rule: a blank `_FILE` defers to the env var. To turn it off, clear both.
- **Static AWS keys.** To retire a static key, remove both the file and any `AWS_*` env vars. A blank AWS key file means no static credentials, so the AWS SDK default provider chain applies; that chain still reads `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` from the process env, and instance or role credentials.
- **Other values.** An `S3_PREFIX` that fails the prefix rule, an `S3_SSE` other than `aws:kms` or `AES256`, or an `S3_EXPECTED_BUCKET_OWNER` that is not 12 digits stops startup.
- **Blank `_FILE`.** For the S3 settings, including `S3_BUCKET` and both region candidates, an empty or whitespace-only `*_FILE` counts as unset and the same-named env var is used. Every other gateway secret keeps the opt-out rule: a blank file means unset, and the env var is not consulted.

The `backfill-deny-keys` command reads the same settings:

- It uses `S3_ENDPOINT`, `S3_SSE`, `S3_SSE_KMS_KEY_ID`, `S3_EXPECTED_BUCKET_OWNER` and `S3_ALLOW_INSECURE_ENDPOINT`. It ignored them before and went to AWS.
- It reads `S3_REGION` before `AWS_REGION`. Before you run `--apply`, confirm that the two match, or unset `AWS_REGION`.
- With `S3_ENDPOINT` set and no `S3_SSE`, it derives `AES256`. It wrote `aws:kms` to AWS before. Set `S3_SSE` if the bucket needs the other mode.
- An empty or whitespace-only `S3_PREFIX` means `fro-bot-state`. It was the bucket root before, so deny keys written by an earlier run with an empty prefix sit at the root and are not read.
- Its `*_FILE` reads match the server's: symlinks and files over 4 KB are rejected, and only trailing whitespace is trimmed. A blank credential file is a missing credential, and the run exits 1 naming the variable.
- Stop or quiesce the gateway before `--apply`. The write is an unconditional overwrite.
- Confirm that the endpoint it now uses is the one you mean to write to.

The Action reports a missing or unknown S3 setting with the input name first, for example `s3-bucket is required` and `s3-sse-encryption: must be either 'aws:kms' or 'AES256'`.

### Workspace uid isolation (one-time checkout ownership migration)

The workspace container's OpenCode process — and every tool it spawns — now runs as a fixed unprivileged uid (`10001`, account `opencode`), not root. The workspace-agent **service** itself still starts as root (uid 0) with a reduced Linux capability set (see `compose.yaml`: `cap_drop: [ALL]`, `cap_add: [CHOWN, DAC_OVERRIDE, FOWNER, SETUID, SETGID, KILL]`) so it can set up protected directories and drop OpenCode's own privilege before it ever touches a cloned repo.

**What this means for an existing deployment:** repo checkouts cloned before this change are root-owned on the `workspace-repos` volume. On the first boot after upgrading, the entrypoint walks each `owner/repo` checkout and hands ownership to uid `10001` — filesystem-only (no `git` invocations), symlink-safe, and hardlink-safe (see `deploy/scripts/migrate-repo-ownership.mjs`). The parent directories (`/workspace/repos`, `/workspace/repos/<owner>`) and the migration's own state directory stay root-owned; only the checkout directories themselves move.

- **Runs automatically at container start** — no manual step required. It is resumable and idempotent: each checkout is marked complete only after it fully migrates, so a restart mid-migration safely resumes rather than re-doing (or skipping) finished work.
- **Precondition: only one workspace container may use the `workspace-repos` volume during the upgrade.** Two containers migrating the same volume concurrently is unsupported — stop any other workspace container attached to the volume before upgrading.
- **How long it takes:** proportional to the number and size of existing checkouts. It is bounded by a deadline, default **5 minutes**, configurable via `WORKSPACE_MIGRATION_DEADLINE_MS` (milliseconds) in `deploy/.env`. If the deadline is hit, the container refuses to start rather than launching OpenCode against a partially-migrated, mixed-ownership tree — restart the container to resume from where it left off. The `workspace` healthcheck's `start_period` (360s) is sized to cover the default deadline plus boot overhead; raise both together if you widen the deadline for a very large `workspace-repos` volume.
- **New deployments** have nothing to migrate — checkouts are created directly under the agent uid, and this step is a fast no-op.
- **Migration failure:** the container refuses to start if any checkout can't be fully migrated (an owner directory that's a symlink, not a real directory, not root-owned, unreadable, or foreign-filesystem; or a nested mount inside a checkout). The log names every offending path and what to do about it. Fix each path, then restart — checkouts that already migrated cleanly keep their completion marker and are not redone.
- **Rollback:** after migration every checkout is owned by uid `10001`; a previous image's workspace container runs `git` as root, and root refuses to operate on a repo it doesn't own (git calls this "dubious ownership" — verified against real git with `GIT_TEST_ASSUME_DIFFERENT_OWNER=1 git status`, which exits 128 with `fatal: detected dubious ownership in repository at ...`). Before rolling back, chown the `<owner>/<repo>` checkout trees back to root — **never** the `/workspace/repos` root, `/workspace/repos/<owner>` directories, or the `.workspace-agent` state dir:

  ```sh
  # Run against the workspace-repos volume, e.g. via a throwaway container with it mounted at /workspace/repos.
  for owner in /workspace/repos/*/; do
    [ "$(basename "$owner")" = ".workspace-agent" ] && continue
    for repo in "$owner"*/; do
      chown -hR 0:0 "$repo"  # -h: change symlinks themselves, never their targets
    done
  done
  ```

- **Leftover `.tmp-*` dirs:** partial clones from the pre-migration clone path are never migrated or deleted automatically — the migration only warns and names them in the log. They are safe to remove manually once you've confirmed they're not in use.

**Where the secret mounts moved:** `workspace-opencode-token`, `workspace-opencode-auth`, and the mitmproxy CA volume are now mounted under a protected, root-only path inside the container (`/run/workspace-agent/secrets/…` and `/run/workspace-agent/mitmproxy`, a `tmpfs` reset on every container start) instead of the old top-level `/run/secrets/…` and `/run/mitmproxy-certs`, which any uid in the container could read. **The host-side secret files themselves are unchanged** — `deploy/secrets/workspace-opencode-token` and `deploy/secrets/workspace-opencode-auth` keep the same names and locations; only the in-container mount destination moved. No operator action is needed for this beyond pulling the updated image.

### Current optional secrets

| Secret file | Purpose | When added |
| --- | --- | --- |
| `deploy/secrets/discord-guild-id` | Guild-scoped slash command registration (propagates in ~5 s vs up to 1 h globally) | Initial compose layout |
| `deploy/secrets/discord-privileged-intents` | Discord privileged intents opt-in (`MessageContent`, `GuildMembers`) | Added later; existing deployments must `touch` this on upgrade |
| `deploy/secrets/aws-access-key-id` | AWS access key for explicit S3 authentication | Deploy-contract hardening; existing deployments must `touch` this on upgrade |
| `deploy/secrets/aws-secret-access-key` | AWS secret key for explicit S3 authentication | Deploy-contract hardening; existing deployments must `touch` this on upgrade |
| `deploy/secrets/aws-session-token` | AWS session token for STS temporary credentials | Deploy-contract hardening; existing deployments must `touch` this on upgrade |
| `deploy/secrets/s3-endpoint` | Custom S3-compatible endpoint (e.g. Cloudflare R2) | Deploy-contract hardening; existing deployments must `touch` this on upgrade |
| `deploy/secrets/workspace-opencode-token` | Shared bearer token for the workspace OpenCode reverse proxy (required for the OpenCode attach path) | OpenCode attach; existing deployments must create this file on upgrade |
| `deploy/secrets/workspace-opencode-url` | Base URL of the workspace OpenCode proxy (default: `http://workspace:9200`). Override only when the workspace container is not on the same Compose network. | OpenCode attach; existing deployments must `touch` this on upgrade |
| `deploy/secrets/workspace-opencode-auth` | OpenCode provider credentials as an API-key `auth.json` blob (e.g. `{"anthropic":{"type":"api","key":"sk-..."}}`). Required for the `@fro-bot` mention loop; leave empty for clone-only deployments. | Mention-loop auth; existing deployments must `touch` this on upgrade |
| `deploy/secrets/gateway-trigger-role-id` | Discord role ID that grants trigger authorization. If unset, falls back to guild-level `ManageChannels`. | Mention-loop trigger gate; existing deployments must `touch` this on upgrade |
| `deploy/secrets/gateway-binder-allowlist` | Discord user IDs (one per line) allowed to run `/add-project`. Empty refuses everyone. | Binding-creation gate; existing deployments must create this file **and list their binders** before upgrading, or `/add-project` refuses everyone |
| `deploy/secrets/github-app-id` | GitHub App ID (required for repository access) | GitHub App auth; existing deployments must create this file on upgrade |
| `deploy/secrets/github-app-private-key` | GitHub App private key PEM (required for repository access) | GitHub App auth; existing deployments must create this file on upgrade |

When a new optional secret is added to `compose.yaml` in the future, add a row here so operators know what to `touch` on their next upgrade.

## GitHub App

The gateway uses a GitHub App to authenticate against repositories. This is required for the `/add-project` command, `/fro-bot dispatch`, and any feature that reads repository content.

### Creating the App

1. Go to [GitHub → Settings → Developer settings → GitHub Apps](https://github.com/settings/apps) and click **New GitHub App**.
2. Set the App name, homepage URL, and webhook URL (webhook is not used by the gateway — set it to any valid URL).
3. Under **Permissions → Repository permissions**, grant:
   - **Contents**: Read-only (minimum required)
   - **Actions**: Read and write (required for `/fro-bot dispatch`)
   - Grant only the minimum permissions needed. Over-privileged installations produce a `WARN` log entry at runtime but do not block operation. Under-privileged installations fail fast at `/add-project` time with a clear error message.
4. Disable **Webhook** (the gateway does not receive webhooks from GitHub).
5. Click **Create GitHub App**.
6. Note the **App ID** shown on the App settings page.
7. Scroll to **Private keys** and click **Generate a private key**. Save the downloaded `.pem` file.

### Writing the credential files

```bash
mkdir -p deploy/secrets
echo -n 'YOUR_GITHUB_APP_ID' > deploy/secrets/github-app-id
cp ~/Downloads/your-app.private-key.pem deploy/secrets/github-app-private-key
chmod 0600 deploy/secrets/github-app-id deploy/secrets/github-app-private-key
```

> **Key rotation:** The private key is read at gateway startup. Rotating the key requires writing the new `.pem` file and running `docker compose restart gateway` to pick up the change. Bind-mounted files are not reloaded by the running process.

### Installing the App

Install the App on the repositories you want the gateway to access:

1. Go to `https://github.com/apps/fro-bot/installations/new` (or the URL for your App).
2. Select the account or organization and choose the repositories to grant access to.
3. Click **Install**.

The gateway auto-discovers the installation ID at runtime — you do not need to configure it manually.

### Permission behaviour

- **Under-privileged** (e.g. `contents: none` or missing `actions: write`): the gateway returns an error with a link to the installation settings page. `/fro-bot dispatch` specifically requires `Actions: write`.
- **Over-privileged** (e.g. `contents: write` when only `read` is required): the gateway logs a `WARN` entry listing the over-privileged scopes but does not block the request. Operators should review and reduce permissions to the minimum needed.

### Dispatching an Action run

In a channel bound with `/fro-bot add-project`, an authorized member can request an Action run with:

```text
/fro-bot dispatch task:<task>
```

The gateway dispatches the fixed `.github/workflows/fro-bot.yaml` workflow on the repository's default branch and replies with GitHub's accepted run link. Acceptance does not mean the run has completed successfully; GitHub Actions may still skip or fail it, including when another surface holds the repository lock.

## Operator OAuth (Web Surface)

The gateway exposes a browser-facing operator API at `GATEWAY_OPERATOR_PUBLIC_ORIGIN`. Human operators authenticate via GitHub OAuth before accessing any privileged endpoint. This is separate from the GitHub App used for repository access — they serve different purposes and use different credentials.

| Credential                      | Purpose                                 |
| ------------------------------- | --------------------------------------- |
| GitHub OAuth client ID + secret | Human operator login (browser session)  |
| GitHub App ID + private key     | Installation auth for repository access |

### OAuth callback URL

When creating the GitHub OAuth App, set the callback URL to:

```
{GATEWAY_OPERATOR_PUBLIC_ORIGIN}/operator/auth/github/callback
```

For example, if `GATEWAY_OPERATOR_PUBLIC_ORIGIN=https://operator.example.com`, the callback URL is `https://operator.example.com/operator/auth/github/callback`.

If the resolved client address changes between `/start` and `/callback` (mobile handover, VPN toggle, CGNAT rotation — the GitHub round trip can span minutes with 2FA), the callback bounces the browser back to `/start` once to retry from the current address instead of dead-ending; a second consecutive mismatch fails closed.

### Required secrets

```bash
# GitHub OAuth App credentials (required for operator web login)
echo -n 'YOUR_OAUTH_CLIENT_ID'     > deploy/secrets/github-oauth-client-id
echo -n 'YOUR_OAUTH_CLIENT_SECRET' > deploy/secrets/github-oauth-client-secret

# CSRF signing key — 256-bit CSPRNG entropy, base64url-encoded, no padding
openssl rand -base64 32 | tr '+/' '-_' | tr -d '=' > deploy/secrets/gateway-csrf-secret

# Operator allowlist — one GitHub numeric user ID per line
echo -n 'YOUR_GITHUB_USER_ID' > deploy/secrets/gateway-operator-allowlist

chmod 0600 deploy/secrets/github-oauth-client-id \
           deploy/secrets/github-oauth-client-secret \
           deploy/secrets/gateway-csrf-secret \
           deploy/secrets/gateway-operator-allowlist
```

> **OAuth App vs GitHub App:** The OAuth App is for human login only — it authenticates the browser session. The GitHub App (App ID + private key) is for installation auth — it lets the gateway call the GitHub API on behalf of installed repositories. Both are required for a full deployment; they are independent credentials.

> **Allowlist:** Only GitHub user IDs listed in `gateway-operator-allowlist` can log in. Add one numeric user ID per line. Find your numeric ID at `https://api.github.com/users/<your-login>` (the `id` field).

### Operator API surface

All privileged operator endpoints are under `/operator/` and require a valid session cookie. The browser guard enforces session validity, allowlist membership, and origin/Fetch Metadata checks on every request.

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `GET` | `/operator/health` | None | Health check |
| `GET` | `/operator/auth/github/start` | None | Start OAuth login |
| `GET` | `/operator/auth/github/callback` | None | OAuth callback (GitHub redirects here) |
| `POST` | `/operator/auth/logout` | Session + CSRF | Revoke the session durably, then clear the cookie. `200` means the revoke is stored; `503` means it is not and the session is still valid, so retry |
| `GET` | `/operator/session/csrf` | Session | Get a signed CSRF token for mutating requests |
| `GET` | `/operator/session` | Session | Get current session info (operatorId, login, expiresAt, the fixed 7-day expiry) |
| `GET` | `/operator/repos` | Session | Denylist-filtered list of bound repos the operator may launch against; `503 {error: 'redaction-policy-unavailable'}` while the redaction policy is unavailable |
| `GET` | `/operator/runs` | Session | Session-gated, binding-scoped, denylist-filtered run enumeration; returns `{runs: RunSummary[]}` newest-first, capped at 100; `503 {error: 'redaction-policy-unavailable'}` while the redaction policy is unavailable; mounts only when both the approval and question registries are wired, like the other dependency-gated routes |
| `POST` | `/operator/runs` | Session + CSRF | Launch a run against a bound repo (returns 202 `{runId}`). The prompt is checked before the repository: over 8,000 UTF-16 code units is `400 {error: 'bad request', reason: 'prompt-too-long'}`, empty is `400 {error: 'prompt is required'}` |
| `GET` | `/operator/runs/:runId/stream` | Session | SSE stream of run status/output (binding and denylist re-checked continuously) |
| `POST` | `/operator/runs/:runId/approvals/:requestId/decision` | Session + CSRF | Submit a tool-approval decision (once/always/reject); `always` holds for the rest of that run only |
| `GET` | `/operator/runs/:runId/approvals` | Session | List pending tool-approval requests for a run |
| `POST` | `/operator/runs/:runId/questions/:requestId/decision` | Session + CSRF | Answer or skip an agent question (`{decision: 'skip'}` or `{decision: 'answer', answers}`; options by index, free text up to 4,000 characters; a refused body is `400 {error: 'bad request', reason, questionIndex}`) |
| `GET` | `/operator/runs/:runId/questions` | Session | List pending agent-question requests for a run |

Operator contract: v1.16.0. Unauthorized, redacted, and unknown resources all return the same generic not-found response — no existence oracle.

**Repository access.** Every route that names a repository applies one rule, for reads and writes alike: the repository must be bound and not denylisted. The operator's own GitHub rights are not consulted, so write routes do not track them, and dispatch and launch act on GitHub as the Fro Bot GitHub App installation, not as the operator. A binding is the grant, and only the Discord users listed in `deploy/secrets/gateway-binder-allowlist` can create one (see [Current optional secrets](#current-optional-secrets)). The App installation's repository scope bounds what they can bind.

**Sessions.** A session lasts 7 days from login. There is no idle timeout, nothing extends it, and it survives a gateway restart. Each session is stored as a signed record under `operator-web/sessions/` in the gateway's object store, keyed by a hash of the session ID. The justification for the 7-day lifetime (ASVS V7.1.1): one allowlisted operator, an installed app that is awkward to re-authenticate, a durable logout, a new session ID at every login, and the revoke-all control below. Sign-in requests no OAuth scopes. The callback uses only the public `id` and `login` from `GET /user`, then discards the token; it is not stored. Operators who signed in before this change can revoke the app's authorization in GitHub settings to drop the earlier `read:user` grant.

**Logout.** A `200` from `POST /operator/auth/logout` means the revoke is stored. A `503` means it is not and the session is still valid, so retry. Logout and revoke deactivate that operator's push subscriptions. A logout that overlaps a same-user re-login still revokes and deactivates. If that deactivation fails, a gateway restart within 7 days of the logout repairs it, without switching off a subscription the operator made after the restart began, because a revoked session record is kept and replayed until 7 days after the revoke; after that window nothing repairs it. If a revoked record cannot be read at a restart, that restart skips its push replay, and a later restart within the window repairs it.

**Revoking every session.** Rotate `GATEWAY_OPERATOR_CSRF_SECRET` and redeploy. Every stored session then fails its signature check at the next startup, and in-flight CSRF tokens fail with it. Use this for a stolen device or a suspected leak. The next hourly sweep after each record's claimed 7 days deletes the stale records. Rotation does not deactivate push subscriptions, because records that fail their signature are never trusted, so nothing is replayed for them. If push is enabled, finish the procedure after the redeploy: sign in as the affected operator and sign out once. Logout deactivates every push subscription tied to that operator's GitHub identity, including the one on the lost device, and the operator then re-subscribes from the devices they keep. If signing in is not possible, delete that operator's records under `operator-push/subscriptions/by-endpoint/` in the object store; each record names its operator ID.

Before deploying the session store, meet the object-store grant in [Operator session store rollout](#operator-session-store-rollout).

### Operator runbook

The operator web surface is a browser-facing authenticated API that lets human operators launch runs, list bound repos, stream run status and output, and submit tool-approval decisions — all behind GitHub OAuth and a numeric-user-ID allowlist. It is separate from the Discord surface and the GitHub App used for repository access.

**Enabling the surface** requires all three bind/origin vars to be set together (partial config fails closed):

| Variable | Purpose |
| --- | --- |
| `GATEWAY_OPERATOR_BIND_HOST` | Gateway-net IP the operator listener binds to (literal IP, not hostname; not `0.0.0.0`, loopback, or sandbox-net) |
| `GATEWAY_OPERATOR_BIND_PORT` | Port for the operator listener |
| `GATEWAY_OPERATOR_PUBLIC_ORIGIN` | Public `https://` origin exposed by the infra reverse proxy (e.g. `https://operator.example.com`) |
| `GATEWAY_OPERATOR_GITHUB_CLIENT_ID` / `_FILE` | GitHub OAuth App client ID |
| `GATEWAY_OPERATOR_GITHUB_CLIENT_SECRET` / `_FILE` | GitHub OAuth App client secret |
| `GATEWAY_OPERATOR_CSRF_SECRET` / `_FILE` | CSRF signing key — 256-bit CSPRNG entropy, base64url-encoded, no padding |
| `GATEWAY_OPERATOR_ALLOWLIST` / `GATEWAY_OPERATOR_ALLOWLIST_FILE` | Newline-separated numeric GitHub user IDs permitted to log in |
| `GATEWAY_OPERATOR_TRUSTED_PROXIES` | **Required.** Comma-separated exact IPv4/IPv6 addresses of the reverse-proxy hop(s) in front of the operator listener. Gateway refuses to start without it. See [Trusted proxies](#trusted-proxies) below. |
| `GATEWAY_OPERATOR_OAUTH_ALLOWED_RETURN_PATHS` | Optional comma-separated list of allowed post-auth redirect paths (default: `/operator`). The **first** entry is also the default landing path: a sign-in with no `return_to` (e.g. opening `/operator/auth/github/start` directly) redirects there. |

For secret provisioning details see [Required secrets](#required-secrets) above.

### Trusted proxies

Behind a reverse proxy, the TCP socket address the gateway sees on every inbound connection is always the proxy's address, not the caller's. The operator listener uses this address to key rate limits and the sign-in attempt cap, so without an explicit trusted-peer list every client behind the proxy shares one key — a handful of page loads can exhaust the attempt cap and lock every operator out, with no window that drains. `GATEWAY_OPERATOR_TRUSTED_PROXIES` names the peer(s) allowed to have their forwarded-header chain trusted.

**Required whenever the operator surface is enabled.** An empty or missing value stops the gateway at startup — see `packages/gateway/src/config.ts` for the exact error text.

**What it accepts:** a comma-separated list of exact IPv4/IPv6 addresses only. Not CIDR ranges, not hostnames, not a trusted-hop count. Addresses are normalized and deduplicated; the unspecified address (`0.0.0.0`, `::`) and multicast ranges are rejected at startup — they cannot identify a real proxy peer.

**Determining the correct value:** set it to the address the gateway _sees_ on inbound connections — the proxy's address on `gateway-net` — not the proxy's public-facing address, and not the client's address. Find it from the proxy's perspective (its `gateway-net` container/host IP) or by inspecting the gateway's connection logs for the peer address before any forwarded-header trust is applied.

**Failure modes of a wrong value differ and matter:**

- **Naming a proxy that is not actually in front of the listener** — legitimate forwarded requests get rejected (the real proxy's address is untrusted, so its forwarded-header chain is ignored).
- **Omitting an intermediate proxy in a multi-hop chain** — clients behind the omitted hop silently share one key again. This is the original bug returning, with no startup error and no runtime error to flag it.
- **Naming an address that is not actually a proxy** — that caller gains the ability to assert arbitrary client identities via forwarded headers, since the gateway will trust whatever it forwards.
- **A correct value, paired with a proxy whose forwarded-header format the parser rejects** — Azure App Service and some CDN edges append `:port` to each `X-Forwarded-For` entry; other proxies emit the literal `unknown` when they cannot determine an address. The parser accepts only bare IPv4/IPv6 addresses, so either shape rejects the whole chain (deliberate — an address-with-port is ambiguous against bare IPv6, and skipping a bad entry would let a caller shape which address gets selected). Symptom: every operator request returns a uniform `400`, with `reason: 'forwarded-for-malformed'` in the warn log. Fix the proxy configuration to emit bare addresses — the parser is not going to start accepting ports.

**What startup validation cannot check:** the syntax/format checks above cannot prove that a configured address is genuinely a reverse proxy, that it sits on the actual request path, or that it strips caller-supplied forwarding headers before appending its own. Those properties require a deployment-level test against the live infra topology, not a config-time assertion — do not treat a clean startup as proof the trust boundary is correctly deployed.

**Deployment dependency:** this variable only produces trustworthy client attribution if the public edge strips or replaces caller-supplied forwarding metadata (`X-Forwarded-For` and similar) before it reaches a trusted hop, and every trusted proxy appends its own observed peer rather than passing values through unchanged. Allowlisting a proxy that forwards attacker-controlled header values verbatim defeats the purpose — the gateway ends up trusting attacker-supplied data instead of the proxy's own observation.

Follow these steps in order to deploy and operate the web surface:

1. **Deploy the gateway image** — see [One-Time Setup](#one-time-setup) and [Starting the Stack](#starting-the-stack) for the Docker Compose setup and image build.
2. **Set the enabling env** — configure the `GATEWAY_OPERATOR_*` vars above (bind host/port/origin, trusted proxies, OAuth credentials, CSRF secret, allowlist), and grant the gateway's object-store identity the session-key access in [Operator session store rollout](#operator-session-store-rollout). See [Required secrets](#required-secrets) for the secret file commands and [Trusted proxies](#trusted-proxies) for the trusted-proxy list.
3. **Register the GitHub OAuth app callback URL** — the callback path is `/operator/auth/github/callback` on your public origin; see [OAuth callback URL](#oauth-callback-url) above.
4. **Configure the operator allowlist** — add one numeric GitHub user ID per line to `deploy/secrets/gateway-operator-allowlist`; see the allowlist note in [Required secrets](#required-secrets).
5. **Backfill deny keys for pre-gate bindings** — repos bound before deny-key capture was added will not appear in `GET /operator/repos` until their deny keys are populated. Run the backfill admin command (documented in [`packages/gateway/AGENTS.md`](../packages/gateway/AGENTS.md#redaction-gate)):
   ```sh
   # Preview (writes nothing):
   node dist/main.mjs backfill-deny-keys
   # Apply:
   node dist/main.mjs backfill-deny-keys --apply
   ```
6. **Verify** — confirm `GET /operator/health` returns `{ok:true}`, complete an OAuth login via `/operator/auth/github/start`, then exercise the [Operator API surface](#operator-api-surface) above (added in #996).

**Design rationale and patterns** — the following solution docs cover the operator surface architecture:

- [`gateway-control-surface-spine-2026-06-15.md`](../docs/solutions/best-practices/gateway-control-surface-spine-2026-06-15.md) — overall operator surface spine: route registration, browser guard, session/CSRF architecture.
- [`web-operator-launch-surface-2026-06-20.md`](../docs/solutions/best-practices/web-operator-launch-surface-2026-06-20.md) — launch endpoint design: fire-and-return, idempotency, per-operator rate limiting.
- [`authenticated-sse-run-observation-2026-06-20.md`](../docs/solutions/best-practices/authenticated-sse-run-observation-2026-06-20.md) — SSE run-observation stream: no-oracle gating, redaction, continuous delivery (its token-based authorization is superseded by the bindings-only predicate).
- [`sse-output-streaming-terminal-drain-2026-06-21.md`](../docs/solutions/best-practices/sse-output-streaming-terminal-drain-2026-06-21.md) — SSE output streaming and terminal drain patterns.
- [`signed-webhook-ingress-hardening-2026-05-29.md`](../docs/solutions/best-practices/signed-webhook-ingress-hardening-2026-05-29.md) — HMAC-signed ingress hardening (the announce surface that shares the gateway's HTTP layer).

## Workspace Port Model

The workspace container exposes two internal ports, both accessible only within the Docker Compose sandbox network:

| Port | Service | Purpose |
| --- | --- | --- |
| 9100 | Workspace agent (`workspace-api`) | Handles repo clone requests from the `/add-project` slash command |
| 9200 | OpenCode reverse proxy | Bearer-authenticated endpoint the gateway uses when attaching to an OpenCode session. Validates `WORKSPACE_OPENCODE_TOKEN` before forwarding to the run's loopback-bound OpenCode process. |

Neither port is exposed on the host. The egress proxy (`mitmproxy`) permits only outbound traffic to the allowlisted hosts; these ports are inbound-only from the gateway's perspective and not reachable from outside the sandbox network.

No OpenCode server runs until a run starts one (`POST /opencode/start` on 9100) and none is left after its stop. Each binds a free loopback port and is never reachable on the sandbox network — the gateway always attaches through the bearer-authenticated proxy on 9200, naming the run in `x-fro-bot-run-id`.

### Workspace executor image

The workspace image builds the workspace agent and bakes the OpenCode CLI, so the container serves repo clones and hosts one OpenCode server per active run. `deploy/secrets/workspace-opencode-token` is required (the bearer proxy and the gateway share it).

The workspace control API (`/clone`, `/inspect` on :9100) now requires this same bearer, not just the :9200 OpenCode proxy — so the gateway and workspace images must always be upgraded and rolled back together. If the two images disagree on the token (e.g. a gateway rollback against a newer workspace image, or vice versa), every clone request gets rejected with HTTP 401 and surfaces to users as `workspace-unavailable`.

#### Process supervision (tini as pid 1)

The image's `ENTRYPOINT` runs `tini` as pid 1; the workspace-agent service is its only child. tini reaps orphaned tool processes (otherwise they pile up as zombies). Do **not** also set `init: true` / `--init` or override `entrypoint` in `compose.yaml` — `deploy/validate-stack.sh` rejects both, and `deploy/tests/isolation-harness.sh` asserts pid 1 is `tini`.

#### Base image and system-package policy

Both images build on `node:<ver>-alpine3.24@sha256:…`, and the base image is digest-pinned. Alpine packages installed with `apk add` are not pinned: they float within the base image's Alpine branch (3.24), because that branch's index drops older versions and exact pins would break the build. Rebuilding the same ref can therefore pick up newer packages, so the package layer is not byte-reproducible. A deployed image digest is immutable. To move to a new Alpine minor, change the base tag's `-alpine3.X` suffix and digest together.

#### Package managers in the images

Neither runtime image keeps the npm, yarn and corepack that the `node:alpine` base bundles. npm's own dependency tree carries advisories that repository overrides can't reach (#2117).

- **Gateway:** no package manager. The build fails if any of them survives.
- **Workspace:** agent tasks (uid 10001) get **Bun** (`bun`, `bunx`), which is the binary the `build-deps` stage verified, and **npm 12** (`npm`, `npx`) at the exact `NPM_VERSION` build arg, which Renovate tracks.

Both tools reach `registry.npmjs.org` through the existing egress allowlist.

#### Reuse guard and managed config

The workspace server refuses every `subagent` resume (a call that carries a `sessionID`) before it executes, so gateway runs always start a fresh child (see [Background Subagents and Ownership](../docs/wiki/Background%20Subagents%20and%20Ownership.md#background-subagent-ownership-ledger-gateway) for why). The guard is the resume check in the `@fro.bot/opencode-plugin` the image installs (see [OpenCode V2](#opencode-v2)), loaded from the config content the workspace agent passes at each spawn.

`/etc/opencode/opencode.json` (source: `deploy/managed-config/opencode-v2.json`) is OpenCode's Linux **managed config** layer. It only disables self-update. It is merged LAST, so nothing written under `/home/opencode` or into a checkout can override it. The OpenCode child's environment is built from a fixed allowlist, so `OPENCODE_PURE` and `OPENCODE_TEST_MANAGED_CONFIG_DIR` cannot reach it. `deploy/tests/isolation-harness.sh` proves the agent uid cannot modify, replace, rename, chmod or delete the file (root can), and `deploy/scripts/managed-config.test.mjs` pins its path and ownership.

The `subagent_depth: 1` pin is different: it lives in the agent-writable merged config (`merge-config.mjs`) and is enforced at provisioning time only. Residual exposure: a plugin the agent loads from its own config or a project `.opencode/plugins` directory runs before the guard and could mutate the tool arguments in memory; that code already runs inside the OpenCode process as uid 10001, so the guard is a model-behavior boundary, not a sandbox.

#### OpenCode V2

The workspace image runs stock OpenCode V2 only. The gateway needs no setting for it.

**The pin.** `packages/runtime/src/shared/opencode-v2-pin.json` holds the V2 `version` and the sha256 of each release asset. The Dockerfile's `opencode-v2` stage and the Action's `installOpenCode` both read it. The stage downloads the musl asset for the target architecture and requires the archive to match the pinned digest and the release's `SHA256SUMS` line; any mismatch aborts the build, with no fallback.

**The build-arg is optional and defaults to the pin.** `OPENCODE_VERSION` is the version in `opencode-v2-pin.json`; leave it unset (as `compose.yaml` does) and the image builds that version. A Docker `ARG` default cannot be read from a file, so the Dockerfile's first stage (`version-gate`) resolves it and records the result in `/usr/local/share/fro-bot/opencode-version`, which every later stage and the entrypoint read:

```bash
docker build -f deploy/workspace.Dockerfile -t workspace-v2 .
```

An explicit value is only a check. The gate refuses a build whose `OPENCODE_VERSION` contains disallowed characters, is a retired `+harness` build, is not a V2 version (`latest` included), or is a V2 version other than the pin's `version`. Every other stage starts from it, so the build fails there with a message that names the pin file, before any package or binary is downloaded. The gateway image has no OpenCode version. A build of the deployed images (for example in `marcusrbrown/infra`) needs no build-arg; passing one is only worthwhile as a check that the pin it expects is the pin in this tree.

**What the image carries.** The binary is the stock `opencode-linux-*-musl` release. `@fro.bot/systematic` and `@fro.bot/opencode-plugin` are installed at image build and loaded from the config content the workspace agent passes at each spawn; nothing installs at boot, so neither readiness nor a start needs the network or a provider. The base config (`/usr/local/share/fro-bot/opencode.base.json`) is `{"update":"disable"}` with no plugin entry, and `/etc/opencode/opencode.json` is `deploy/managed-config/opencode-v2.json`. The image sets `WORKSPACE_IMAGE_OPENCODE_VERSION` to the build-arg; the workspace agent exits at startup with a named error when it is unset or is not a V2 version.

**Readiness and the gateway's gate.** The workspace agent's `/readyz` returns `{"ready":true,"opencode":"ready","opencodeVersion":"<version>"}`. It turns 200 once the agent can accept a start: its config builds and the `workspace-opencode-auth` blob parses. No OpenCode process is involved. A start then answers only after both plugins (`systematic`, `fro-bot.opencode-plugin`) are active, the permission gate passes, and the credential gate passes: the agent writes each key of the blob to a private file that the spawn's config references (see [Model and provider configuration](#model-and-provider-configuration)) and refuses the start (`credential-missing` in the answer and the workspace log) when the effective model (from `WORKSPACE_OPENCODE_MODEL`, or a `model` in the `WORKSPACE_OPENCODE_CONFIG` overlay) names a provider with no credential. A deployment with no model configured (clone-only) skips that check. The gateway reads `opencodeVersion` on every run and admits it only when it is a V2 version (major 2 or higher). A missing, older or unreadable version is not ready: the operator sees the usual "workspace not reachable" reply and no run starts.

**No session history across runs.** Each run's server gets an empty database in its own directory under `/var/lib/workspace-agent/opencode-v2-db`, removed when the server stops. The gateway keeps no OpenCode session history of its own. A server that dies is not restarted; its run fails and the next run starts a new one. The shell commands OpenCode manages, background ones included, end with the server. A command that detached itself, for example with `setsid` or `nohup`, may keep running and write to the checkout after the repo lock is released.

**Paired deploy.** Deploy the gateway and the workspace from the same ref. A gateway refuses a workspace that does not report a V2 version, and a workspace image that does not carry one does not start.

**Bumping the pin.** Renovate opens the PR (major 2 only; no automerge). It changes `version`, then its post-upgrade tasks run `bun run postupgrade` (`scripts/sync-opencode-v2-pin.ts`), which rewrites every asset digest from the release's `SHA256SUMS`, before the build. The PR already carries matching digests. To run the same step by hand:

```bash
bun scripts/sync-opencode-v2-pin.ts            # rewrite the digests from the release's SHA256SUMS
bun scripts/sync-opencode-v2-pin.ts --check    # exit 1 if the file disagrees with upstream
```

The **Workspace Image Smoke Test** CI job builds the image against the pin, starts it with no network, and fails on a stale digest.

**Rollback.** Before a deploy, record the digests of the running workspace and gateway images. To roll back, redeploy that previous image pair from GHCR by digest. Rebuilding an older ref does not reproduce the same digests. Redeploy the gateway and the workspace together: an older workspace image that predates this change reports no OpenCode version, and the new gateway refuses it. OpenCode session history is not shared across the two generations: a V1 workspace cannot see sessions the V2 workspace created, and a later V2 deploy keeps its own copy. Nothing reconciles the two.

Outbound TLS from the workspace flows through `mitmproxy`. The container entrypoint installs the mitmproxy CA into the **system** trust store via `update-ca-certificates` before launching — `git` and the OpenCode binary read the system bundle, not `NODE_EXTRA_CA_CERTS`, so this step is required for cloning and model calls to succeed through the proxy. Set `OBJECT_STORE_HOSTS` and any provider hosts your deployment uses (see [Egress Allowlist](#egress-allowlist)).

#### Model and provider configuration

The mention-loop agent needs a model and a provider to talk to. These mirror the GitHub Action's `model` + `opencode-config` inputs and are supplied at deploy time via two environment variables on the `workspace` service (set them in `deploy/.env`):

- `WORKSPACE_OPENCODE_MODEL` — the `provider/model` string (e.g. `anthropic/claude-sonnet-4-6`, `openai/gpt-5.4-mini`).
- `WORKSPACE_OPENCODE_CONFIG` — a JSON object shallow-merged over the baked base config; supply the `provider` block that points OpenCode at your endpoint.
- `WORKSPACE_OPENCODE_READY_TIMEOUT_MS` — how long (in milliseconds) the workspace agent waits for a run's OpenCode server to become ready before that run fails. Default: `60000` (60 s — sized for a cold boot behind the egress proxy). Absent or empty → default applies (fail-soft). Set to a non-numeric value, zero, or a negative number → startup fails immediately with an explicit error (fail-fast).

The image bakes no default model — the entrypoint overlays these onto the base config at startup (a malformed value fails fast; the managed config layer is root-owned and unaffected by the overlay). Provider **credentials** stay in the `workspace-opencode-auth` secret (above); these two are non-secret operator config.

**How the workspace uses the keys.** No key is stored in the OpenCode session database. For each server start the workspace agent writes one file per provider under `/var/lib/workspace-agent/opencode-v2-keys` (mode `0400`, owned by the agent uid `10001`, in root-owned directories) and references it as `provider.<id>.options.apiKey: "{file:…}"`. The files are removed when that server stops, and any that a killed container left are removed when the workspace agent next boots. If the entrypoint refuses to start the container first (for example on an invalid credential blob), they stay until a start that gets that far. The agent's own processes can read them, as they could read a key stored in the database.

A key from the secret replaces a provider-level `apiKey` for the same provider in `WORKSPACE_OPENCODE_CONFIG`; the provider's other options, such as `baseURL`, are kept. Don't also set these there for a provider that is in the secret: an `authToken` or `accessToken` makes that provider's requests fail, and a model-level `apiKey` is used instead of the secret's key for that model.

The files reach model providers only. A web search provider (`exa`, `firecrawl`, `parallel`, `perplexity`, `tavily`, `tinyfish`) reads its key from OpenCode's credential store, so an entry for one in the secret does not connect its web search. Models that OpenCode discovers with a stored credential are not listed from a key in the secret either: a Modal endpoint's model list, and GitLab's Duo Agent Platform workflow models. Those providers' models from OpenCode's catalog or from `WORKSPACE_OPENCODE_CONFIG` are unaffected.

To route Claude/OpenAI through a [cliproxyapi](https://github.com/router-for-me/CLIProxyAPI) proxy (the default in `marcusrbrown/infra`), point the stock `anthropic`/`openai` providers at the proxy's `/v1` base URL and set the model:

```bash
# deploy/.env
WORKSPACE_OPENCODE_MODEL=anthropic/claude-sonnet-4-6
WORKSPACE_OPENCODE_CONFIG={"provider":{"anthropic":{"options":{"baseURL":"https://cliproxy.fro.bot/v1"}},"openai":{"options":{"baseURL":"https://cliproxy.fro.bot/v1"}}}}
```

```bash
# deploy/secrets/workspace-opencode-auth — the cliproxyapi bearer token, keyed per provider
echo -n '{"anthropic":{"type":"api","key":"<cliproxy-token>"},"openai":{"type":"api","key":"<cliproxy-token>"}}' > deploy/secrets/workspace-opencode-auth
```

Add the proxy host to the egress allowlist using `WORKSPACE_EGRESS_HOSTS` (see [Egress Allowlist](#egress-allowlist)):

```env
WORKSPACE_EGRESS_HOSTS=cliproxy.fro.bot
```

Leave both variables unset for a clone-only deployment: the workspace boots and serves `/clone`, but the mention loop has no model until they are configured.

## Checkout Updates and Recovery

Before every gateway run (Discord mention or web launch), the workspace brings the repository's checkout up to date with its remote default branch, or refuses the run and says why in the reply.

### What preparation does on each run

- Fetches only into a root-owned bare mirror; objects cross into the checkout as a binary pack stream, never by local fetch or alternates. Credentials never touch the agent-owned checkout.
- Fast-forwards the checkout only when it is clean, on the default branch, and its git configuration passes a closed allowlist.
- Already at the remote tip → reports unchanged, the same evidence path as a fast-forward.
- Records what the run started from (branch, SHA, time observed) as checked remote evidence in the run's provenance line and prompt.

### What a refusal means

A refusal (dirty tree, detached HEAD, non-default branch, diverged history, unsupported git config or layout, a path obstruction, an initialized submodule, or a checkout mid-operation) stops the run before it starts. **Nothing is discarded.** The reply names `/fro-bot recover-checkout` and, on Discord, carries a one-click Recover button. A dirty tree is the exception: the run first recovers it automatically (see Automatic recovery below), and the refusal reply applies only when that recovery declines or cannot run. A fetch or authentication failure fails the run closed too, classified permanent only on positive evidence (App access revoked) — a transient failure invites a retry on the next mention.

### Recovery

`/fro-bot recover-checkout`, or the Recover button on a refusal reply, previews the recovery, then — on confirmation within 60 seconds — preserves the entire checkout by same-volume rename into a quarantine backup and installs a fresh default-branch checkout. Both entry points require a fresh guild-level `ManageChannels` check, re-verified again at confirmation.

### Automatic recovery

When a run is refused because the checkout is dirty, the gateway still holds the repo lock, and the run has enough budget left for two installation tokens, a preview, a recovery, a backup lookup and a second update (565 seconds with the default time limits), the gateway runs one preserve-and-replace recovery without the confirmation prompt, then updates again. The run continues on the fresh checkout, and its answer names the backup that holds the previous one. If recovery declines because nothing could move, the dirty refusal above is sent. If the retention cap or free disk space is the cause, the reply says so and names `/fro-bot checkout-backup delete <id>`, with no Recover button. If something may have moved, the run updates again first, then looks up its own backup by run id, and the reply comes from the state that update observes. A known backup is named; the reply says a fresh checkout was installed only when the checkout is ready, and otherwise says only that the previous one was preserved and points at the status that follows. When no backup can be matched the reply says a recovery was attempted and points at `/fro-bot checkout-backup list`. A recovery whose cleanup could not be confirmed (`rollback-failed`) replies that the checkout was not changed, that the workspace retries the cleanup when it restarts, and that an admin clears one that persists; the repository refuses runs as needing recovery until then, and no Recover button is offered. Each incident preserves the whole checkout, so it counts against the retention cap below. A process detached from OpenCode outlives its server and is not seen, and a cancel during this preparation takes effect only after it ends, which can take up to about the sum of every step's time limit (509 seconds by default).

### Backups

`/fro-bot checkout-backup list` shows every preserved generation for the channel's bound repo (id, date, size, source branch/SHA, and the id of the run that triggered it when the recovery was automatic). `/fro-bot checkout-backup delete <id>` removes one generation after a confirmation prompt — there is no export and no bulk delete.

### Retention

Each repository retains at most **5 generations** or **10 GiB** of preserved checkouts, whichever limit is hit first, with no automatic eviction. At the cap, recovery refuses before moving anything — delete an old backup first.

### Maintenance hold

If an update or recovery subprocess's termination cannot be confirmed, the workspace puts that repository on hold: every later mutating operation on it refuses until the workspace container restarts. There is no timer and no automatic clear — restart the `workspace` service.

### Deploy coordination

Operator contract **1.16.0** names `POST /operator/dispatch` in the contract: the request (`{repo, task, idempotencyKey?}`), the `200 {outcome}` body with the closed `outcome` union, and the uniform `400`, `404`, `429` and `500` bodies. The route has been served since gateway v0.106.0 and its behavior does not change; the dashboard gets typed shapes to build against, and a consumer treats an `outcome` it does not recognise as not accepted. Contract 1.16.0 also exports `OPERATOR_CONTRACT_ROUTES`, the list of routes the gateway serves. Since 1.15.0 it makes `GET /operator/repos` and `GET /operator/runs` answer `503 {error: 'redaction-policy-unavailable'}` while the gateway has no usable redaction policy (a cold start with no successful denylist load, or a grace window of 30 minutes that expired without a refresh), instead of an empty `200`. The check runs after authentication and the rate limit and before any binding is read, and the body names no repository. Inside the grace window the last-known-good policy is serving and the listings answer as before; a denied repository is never listed either way. Per-run routes keep the generic `404` and `/operator/health` still answers `200`, so a deploy health probe does not see the outage: watch the listings. Since 1.14.0 it adds an optional `waitReason` to the SSE run status: while a run drains, it says why the run has not finished yet (`agent-working | awaiting-reply | awaiting-background-task | confirming-completion`). It appears only on a `running` status, is never stored, and carries no raw text; consumers treat a value they do not recognise as absent detail. Since 1.13.0 the `providerFailureReason` enum includes `provider-quota-exceeded`, reported when a provider refuses a run because its quota or billing is exhausted; the enum is open-ended, so consumers treat a reason they do not recognise as absent detail. Since 1.12.0 it carries three optional fields: `RunSummary.prompt` (the launch prompt of runs started from the operator surface, at most 8,000 UTF-16 code units, never truncated), `providerFailureReason` on `RunSummary` and the SSE status (`provider-auth-unavailable | model-not-available | provider-quota-exceeded | provider-rejected-request | unclassified`, on failed `session-error` runs only), and `data.runId` plus the deep link route `/operator#<runId>` on approval push notifications, as on question push notifications (both fall back to `/` when the run id does not match `^[\w-]{1,128}$`). A web-scope approval can be decided from the run card the link opens; a Discord-scope approval opens the card but is decided in Discord. `POST /operator/runs` now answers an empty prompt with `400` for every repository, before the repository is checked, and a prompt over the bound with `400 {error: 'bad request', reason: 'prompt-too-long'}`; an unbound repository with an empty prompt used to answer `404`. A reused idempotency key keeps the first launch and discards a later prompt. Since 1.11.0 it adds `waiting_for_approval` and `waiting_for_question` to `GET /operator/runs` summaries, with the same overlay rules as the SSE status, and question push notifications carry the same deep link. Since 1.10.0 it exports the push trigger kinds (`OPERATOR_PUSH_TRIGGER_KINDS`); the authenticated session response may carry an optional `push: {status}` (`ready | degraded | unknown`), which consumers may ignore. It also carries (since 1.9.0) the agent-question frame and routes, the `waiting_for_question` run status, checked remote evidence on `checkoutProvenance`, and the optional `checkoutPreparation` field. **The gateway and the `fro-bot/dashboard` deploy and roll back as a pair, in one infra change that moves the gateway pin and the dashboard image together, and the dashboard contract pin must be 1.16.0, its SSE status reader must tolerate `waitReason`, its repo and run listing clients must treat a `503` as a typed error, and its run-summary and status readers must accept `provider-quota-exceeded`** — the dashboard's SSE reader matches the contract version exactly and fails closed on a mismatch, so any gap between the two deploys takes the operator surface down until both sides agree. The surface is down only for the container restart. The dashboard's service worker must open `/operator#<runId>` for question and approval pushes whose `data.route` has that shape, and its accepted run summary statuses must include the two waiting values. Merging this change is safe on its own; deploying it to production alone, without the matching dashboard release, is not.

The gateway and workspace images must roll together, for the same reason as the control-API bearer above: an older gateway does not send the bearer or request shapes a newer workspace expects, and vice versa.

## Tool approval prompts

The gateway runs in **`approval-required` mode by default**: when OpenCode requests permission to use a tool, the gateway posts an Approve / Deny embed in the run thread and the run pauses until a Discord button-click is received or the approval deadline fires. This is the only supported mode — there is no global auto-approve path.

> **Warning:** Do not add global `allow` rules for high-risk tools (`bash`, `edit`, `task`, `external_directory`) to the workspace OpenCode config. Doing so removes the Discord prompt for those tools, regardless of the gateway's approval mode.

Approvals steer a cooperating model; they are not a security boundary. A shell command can reach paths outside the checkout without triggering an `external_directory` ask, and a tool runs as the same uid as the OpenCode server. The security boundary is the workspace container, its uid and the egress allowlist.

The workspace assumes that everyone who holds the Discord trigger role is trusted and that bound repos are operator-controlled. A tool process runs as the same uid as the OpenCode server, so it can read the provider key held in the spawn database, the server password, every other checkout under `/workspace/repos` and the plugin caches. Before you widen the trigger role or bind repos you do not control, the workspace needs OS-level tool isolation ([fro-bot/agent#2041](https://github.com/fro-bot/agent/issues/2041)).

The workspace OpenCode config is supplied via `WORKSPACE_OPENCODE_CONFIG` (in `deploy/.env`) as a JSON object shallow-merged over the base config. The base config sets no shell rule, and OpenCode allows a shell command that matches no rule, so a shell command asks only when the operator config sets a rule that matches it. Shell rules match command patterns, and the last matching rule wins:

```env
# deploy/.env: run shell commands without asking, but ask before rm or sudo
WORKSPACE_OPENCODE_CONFIG={"provider":{...},"permission":{"bash":{"*":"allow","rm *":"ask","sudo *":"ask"}}}
```

OpenCode checks each command in a shell line separately, including commands nested in `$(…)` or chained with `;` and `&&`. A line asks when any of its commands matches an `ask` rule. Whether a run asks therefore depends on the command text, not on whether it was launched from Discord or the operator surface.

### Permission modes

| Mode | Behaviour |
| --- | --- |
| `ask` | Gateway posts an Approve / Deny embed in the run thread; run pauses until a decision is received or the deadline fires. |
| `allow` | Tool runs immediately; no Discord prompt. This is the effect for a shell command that matches no rule. |
| `deny` | Tool is always blocked; no prompt. |

To ask for every shell command, set `"bash":"ask"`. Per-command patterns follow the OpenCode `permission` config schema.

### Who can approve

Approvers are gated by the same `userIsAuthorized` rule as trigger mentions: the user must hold the `GATEWAY_TRIGGER_ROLE_ID` role (if configured) or have guild-level `ManageChannels`. Anyone else who clicks the button is silently ignored; the prompt stays open.

### Deadline behaviour (fail-closed)

Each approval prompt has a deadline that is a sub-deadline of the overall run timeout, capped at 13 minutes (Discord interaction-token expiry). If no decision arrives before the deadline fires, the gateway automatically posts `reject` — the tool is blocked, the embed updates to show it was timed out, and the run continues or errors from the rejection. This is fail-closed: no tool runs silently when the gateway is unreachable.

### Restart limitation

A pending approval prompt is held in memory by the per-run coordinator. If the gateway or workspace container restarts while a prompt is open, the approval is abandoned. The run surfaces as interrupted in the thread. Re-mention to retry.

## Agent questions

The OpenCode `question` tool is enabled in gateway workspaces, and the gateway answers it. When an agent asks a question, the run pauses and operators can answer or skip it from the operator web surface or, for a Discord-launched run, from the run thread. Nothing in the base workspace config denies the tool. To stop agents from asking, set `"permission":{"question":"deny"}` in `WORKSPACE_OPENCODE_CONFIG`.

Who can answer: an allowlisted web operator whose repository is bound and not denylisted, and a Discord user who passes the same `userIsAuthorized` rule as approvals. Discord users can answer only their own thread's question; web operators can answer any run's.

Questions fail soft, unlike approvals. Each one has a deadline, a sub-deadline of the run timeout capped at 13 minutes. If it passes without an answer, the gateway replies with an empty answer, the agent sees the question as unanswered and continues, and the run does not fail. A question asked with 90 seconds or less of run time left is skipped immediately. A Discord post that cannot be delivered (for example the thread was deleted) does not settle the question; web answering and the deadline remain.

A single-question request that fits Discord's component limits is shown in the thread with buttons or a select, Skip, and a text-answer button. Any other request posts a notice pointing at the operator web surface, linking `GATEWAY_OPERATOR_PUBLIC_ORIGIN` when it is set.

### Restart limitation

A pending question is held in memory. A gateway restart loses it along with the run. If only the workspace restarts, OpenCode loses the pending question, and the gateway's deadline skip fails closed.

## Working-state UX

`GATEWAY_STATUS_MODE` controls what the gateway posts in the run thread while the agent is working:

| Value | Behaviour |
| --- | --- |
| `live-status` (default) | Posts a single live status message that updates as the agent progresses, plus a typing indicator. |
| `typing-only` | Shows only the typing indicator — no status message. Quieter; useful when status noise is unwanted. |

Set it as a plain environment variable on the `gateway` service (in `deploy/.env` or `compose.override.yaml`):

```env
GATEWAY_STATUS_MODE=typing-only
```

Absent or empty → `live-status` applies.

## Memory

Each running task has its own OpenCode server in the `workspace` container, about 160–220 MiB when idle. None runs between tasks.

Peak anonymous memory, measured with the built image at 1 GiB, no swap, 1 CPU, a fake model provider and small repositories:

| Tasks working at once | Peak          | Kernel out-of-memory kill |
| --------------------- | ------------- | ------------------------- |
| 2                     | 824–840 MiB   | none in 4 tries           |
| 3                     | 1002–1011 MiB | in 3 of 4 tries           |

Real transcripts and repositories need more, so treat these as a minimum. When the kernel kills a server, that task fails with a message and the others carry on.

`GATEWAY_MAX_CONCURRENT_RUNS` (on the `gateway` service, default `2`) sets how many tasks run at once. Raise it only together with the memory the `workspace` container may use. Over the limit, a mention in a channel with no running task is refused with the "at capacity" reply, not queued. A channel with a running task still queues its own mentions.

## Persistent Volumes

The stack uses two named Docker volumes that survive container recreation and daemon upgrades:

| Volume | Mounted at | Contents |
| --- | --- | --- |
| `workspace-repos` | `/workspace/repos` (workspace service) | Cloned repository checkouts |
| `mitmproxy-certs` | `/home/mitmproxy/.mitmproxy` (mitmproxy), `/run/workspace-agent/mitmproxy` (workspace), `/etc/ssl/certs` (gateway) | mitmproxy CA certificate |

**Safe operations** — these preserve both volumes:

```bash
# Rebuild and recreate containers without touching volumes
docker compose -f deploy/compose.yaml up -d --build --force-recreate

# Restart a single service
docker compose -f deploy/compose.yaml restart workspace
```

**Destructive operation** — `docker compose down -v` removes all named volumes, including `workspace-repos` and `mitmproxy-certs`:

```bash
# WARNING: destroys cloned repos and mitmproxy CA state
docker compose -f deploy/compose.yaml down -v
```

After a `down -v`, re-run `bash deploy/init-certs.sh` to regenerate the mitmproxy CA. Cloned repos are rehydrated automatically: mentioning Fro Bot in a bound channel triggers a fresh clone of the missing checkout before the agent run starts.

## Stopping the Stack

```bash
docker compose -f deploy/compose.yaml down
```

`gateway` and `workspace` have a 30 s `stop_grace_period`, so stopping or redeploying either can take that long. Each drains for up to 25 s: the workspace stops its OpenCode servers, and the gateway gives runs 5 s to finish before it aborts them, stops their servers and releases their repository locks. The two have no `depends_on` between them: `docker compose down` stops them together, and `docker compose up -d` with new images stops the workspace first, before the gateway has heard anything. While it closes, the workspace says so in its stop answers and start refusals, so a run it cuts short still tells its thread that the service is restarting, and releases its repository lock. If the workspace is gone before the gateway's call reaches it, the thread reads an ordinary failure and the repository stays locked until its lease lapses (up to 15 minutes).

## mitmproxy CA Cert (Dev Only)

If you want your host browser or tools to trust the mitmproxy CA (useful for inspecting proxied traffic in dev), extract and install it:

```bash
# Extract the cert from the Docker volume
docker run --rm \
  -v fro-bot_mitmproxy-certs:/certs \
  alpine cat /certs/mitmproxy-ca-cert.pem \
  | sudo tee /usr/local/share/ca-certificates/mitmproxy-fro-bot.crt

# Install (Linux)
sudo update-ca-certificates

# Install (macOS)
sudo security add-trusted-cert -d -r trustRoot \
  -k /Library/Keychains/System.keychain \
  /usr/local/share/ca-certificates/mitmproxy-fro-bot.crt
```

**Do not install the mitmproxy CA on production hosts.** It is only needed on developer machines that want to inspect proxied traffic via the mitmproxy web UI.

## Egress Allowlist

The mitmproxy addon at `deploy/mitmproxy/allowlist.py` enforces a static allowlist of permitted outbound hosts. Changes require restarting the mitmproxy container. The allowlist covers:

- GitHub API + raw content
- npm registry
- Discord API + gateway
- LLM providers (Anthropic, OpenAI, Google)

Any host not on the list receives a 403 and the connection is dropped. Both HTTPS CONNECT tunnels and plain HTTP requests are enforced.

### Object-store bucket scoping

The allowlist does **not** include broad S3/R2 wildcards (`*.s3.amazonaws.com`, `*.r2.cloudflarestorage.com`). Instead, set the `OBJECT_STORE_HOSTS` environment variable on the `mitmproxy` service to the exact bucket host(s) your deployment uses:

```
OBJECT_STORE_HOSTS=my-bucket.s3.amazonaws.com,my-account.r2.cloudflarestorage.com
```

If `OBJECT_STORE_HOSTS` is unset or empty, all S3/R2 traffic is blocked (fail-closed default). This prevents workspace processes from exfiltrating data to attacker-controlled buckets in those clouds.

Set the variable in your `.env` file or `compose.override.yaml` (see `compose.override.example.yaml` for an example).

#### AWS run-state retention rollout

AWS S3 deployments tag gateway run-state writes with `object-type=run-state`. Before deploying a release that emits these tags, the infrastructure operator must grant `s3:PutObjectTagging` and pass a tagged put/delete preflight. After deployment, verify the tag on a newly written run-state object and inventory the finite set of older untagged run-state records before enabling the exact-match lifecycle rule tracked in [marcusrbrown/infra#729](https://github.com/marcusrbrown/infra/issues/729). Custom S3 endpoints remain untagged.

Treat `AccessDenied` on tagged writes as IAM drift: restore the permission or roll back the tagged runtime, but do not retry the write without its tag. Treat S3 timeouts and 5xx responses as provider failures under the existing retry and incident policy. If the lifecycle rule itself misbehaves, disable it and confirm the rule is absent before rolling back the runtime.

#### Operator session store rollout

The gateway stores operator sessions in the same bucket as its run state, under two prefixes at the bucket root: `operator-web/sessions/` (one signed record per session) and `operator-web/_self-test/` (the startup self-test). The gateway adapter does not prefix keys, so `operator-web/` sits outside the Action's default `fro-bot-state` prefix. Complete these before deploying a release that includes the session store.

1. **Grant the gateway's object-store identity access to the session keys only.**
   - `s3:GetObject`, `s3:PutObject` and `s3:DeleteObject` on `arn:aws:s3:::<bucket>/operator-web/sessions/*` and `arn:aws:s3:::<bucket>/operator-web/_self-test/*`.
   - `s3:ListBucket` on `arn:aws:s3:::<bucket>` with an `s3:prefix` condition covering `operator-web/sessions/` and `operator-web/_self-test/`.
   - Use the equivalent bucket-scoped policy on S3-compatible stores.
2. **Check that no other principal can write under `operator-web/`,** including the Action's S3 principal. A bucket-wide grant on the Action's principal would still reach it, even though its default prefix is `fro-bot-state`. Records are signed, so a planted record fails verification and is deleted by the next sweep, but the grant should not exist.
3. **Create the binder allowlist before `docker compose up`.** Compose bind-mounts `deploy/secrets/gateway-binder-allowlist`, so a missing file fails the start. List the Discord user IDs that may run `/add-project`; an empty file makes `/add-project` refuse everyone. See [Current optional secrets](#current-optional-secrets).
4. **Deploy, then verify.** The gateway log shows `session restore finished` and an `auth.session.restore` audit event with `outcome: "ready"`. Log in, restart the gateway, and confirm the same cookie still works.

What operators see at rollout and after:

- Sessions from before the upgrade do not exist, so each operator signs in once. CSRF tokens issued before the upgrade fail once, and the dashboard fetches a new one.
- Without the grant, the startup self-test fails and the gateway still starts. The session store stays not ready, login returns `503`, and no earlier session is accepted until the grant is fixed and the gateway restarts. The log shows `session restore failed` with a coarse error class, and the audit event has `outcome: "failed"` and the failing phase.
- The hashed session key appears in object-store info logs. It is a hash of the session ID, not a credential.
- A stored session record is kept until 7 days after login, or 7 days after the revoke for a revoked or rotated one, plus one hourly sweep. A revoke is only possible while the session is valid, so a record is never kept longer than 14 days after login, plus one sweep, even if its stored revoke time is wrong. The sweep deletes malformed records at once. A record that fails its signature is deleted only once its claimed login time is more than 7 days old, so a gateway started with the wrong CSRF secret cannot erase live sessions.

To end every session at once, follow the revoke-all steps under [Operator API surface](#operator-api-surface).

### Additional workspace egress hosts

`WORKSPACE_EGRESS_HOSTS` is an escape hatch for workspace egress hosts that are not covered by the static allowlist and are not object-store buckets. Use it for explicitly-justified hosts only — for example, a self-hosted OpenCode proxy:

```
WORKSPACE_EGRESS_HOSTS=cliproxy.fro.bot
```

Multiple hosts are comma-separated:

```
WORKSPACE_EGRESS_HOSTS=cliproxy.fro.bot,proxy2.example.com
```

**Validation rules** (same as `OBJECT_STORE_HOSTS`):

- Wildcards (`*.example.com`) are rejected.
- IP literals that are private, loopback, link-local, or otherwise reserved (`10.x`, `127.x`, `169.254.x`, `::1`, etc.) are rejected at import time.
- Hosts with a port suffix (`host:443`) are rejected.
- Invalid hostnames (leading/trailing/consecutive dots) are rejected.
- At connect time, operator-supplied hosts are also resolved via DNS and rejected with 403 if any resolved address is private, loopback, link-local, or reserved (DNS-rebinding defense). Resolution failure is treated as a block (fail-closed).
- A malformed value prevents proxy startup entirely (fail-closed).

If `WORKSPACE_EGRESS_HOSTS` is unset or empty, no extra hosts are added (fail-closed default).

**Do not use `WORKSPACE_EGRESS_HOSTS` as a general allowlist.** It is intended for a small number of explicitly-justified hosts (e.g. a self-hosted model proxy). Accumulating unrelated hosts here defeats the purpose of the allowlist. If a host is needed by all deployments, it belongs in the static `ALLOWLIST` in `deploy/mitmproxy/allowlist.py`.

### Egress topology

The workspace containment model is:

```
workspace → sandbox-net (internal:true) → mitmproxy → egress-net → internet
```

- `sandbox-net` is `internal: true` — no container on this network has a host gateway or direct internet access.
- The workspace is attached to `sandbox-net` only. It has zero direct egress.
- mitmproxy is dual-homed: it receives workspace traffic on `sandbox-net` and dials allowlisted upstream hosts via `egress-net` (a dedicated non-internal network). Only mitmproxy joins `egress-net`.
- The gateway is dual-homed on `gateway-net` (non-internal) and `sandbox-net`. It reaches Discord, GitHub, and object storage directly via `gateway-net` — **not** through mitmproxy. This is a deliberate trusted first-party exception: the gateway is operator-controlled code, not the untrusted workspace. The containment guarantee is that **the workspace reaches the internet only via mitmproxy**; the gateway is explicitly outside that constraint.

The compose topology guard (`deploy/validate-stack.sh`) enforces this model statically. In addition to the network-attachment allowlist and the blanket `network_mode` ban, the guard rejects the following egress-weakening keys on **any** service, because each can relay or tunnel workspace egress around mitmproxy:

- `extra_hosts` with a `host-gateway` value — gives the container the Docker host's bridge IP, enabling relay via any host-bound proxy or tunnel.
- `cap_add: NET_ADMIN`, `cap_add: NET_RAW`, or `cap_add: ALL` — enables raw-socket and routing-table manipulation used to build VPN tunnels. `ALL` grants every capability including `NET_ADMIN` and `NET_RAW`.
- `devices: /dev/net/tun` — the kernel TUN/TAP interface used by VPN clients to construct egress tunnels.
- `privileged: true` — grants all Linux capabilities and all host devices, nullifying the `cap_add` and `devices` controls entirely.
- `device_cgroup_rules` with any device-grant rule — a cgroup allow rule (e.g. `c 10:200 rwm`) grants device access by major:minor number independent of the `devices:` mapping; combined with `mknod` inside the container, it can restore tunnel capability.
- `pid: host` — shares the host PID namespace; with sufficient capability a container process can `nsenter` into host namespaces and escape `internal: true` network isolation entirely.
- `sysctls` enabling IP forwarding (`net.ipv4.ip_forward=1` or `net.ipv6.conf.<iface>.forwarding=1`) — turns the container into a router that can relay traffic between network interfaces, bypassing the mitmproxy chokepoint.
- `security_opt: seccomp:unconfined` or `security_opt: apparmor:unconfined` — disables kernel confinement profiles (seccomp syscall filter or AppArmor MAC), unblocking operations that aid egress bypass.
- `ipc: host` — shares the host IPC namespace (shared memory, semaphores, message queues); combined with `SYS_PTRACE` or other capabilities it enables host-process inspection and lateral-movement within the host trust boundary. `ipc: service:<x>`, `ipc: container:<x>`, `ipc: shareable`, and `ipc: private` are not host-namespace escapes and are allowed.
- `userns_mode: host` — disables user-namespace remapping; when the Docker daemon runs with `--userns-remap`, container-root is normally mapped to an unprivileged host UID, but `userns_mode: host` opts out of that remapping, making container-root equivalent to host-root and amplifying any capability escape into a full host-root compromise.
- `uts: host` — shares the host UTS namespace (hostname and NIS domain name) with the container, disclosing the host identity; a compromised container can read (and with sufficient privilege write) the host hostname, leaking infrastructure topology and enabling hostname-based authentication bypasses.
- `cap_add: SYS_PTRACE` — grants `ptrace(2)` on host processes; combined with shared namespaces (e.g. `ipc: host` or `pid: host`) it enables host-process inspection and lateral-movement. The existing capability normalization catches `CAP_SYS_PTRACE` and lowercase variants.

**Forward constraint:** never give the workspace a gateway endpoint that performs caller-directed outbound requests. The gateway has two HTTP surfaces with distinct trust boundaries:

- **Announce surface** (sandbox-net reachable): the HMAC/replay-gated `POST /v1/announce` endpoint, which posts a fixed embed — it does not perform arbitrary outbound requests on behalf of the caller. This is the only workspace-reachable HTTP ingress.
- **Operator surface** (gateway-net only, NOT sandbox-net reachable): the operator web listener bound to a gateway-net address. It is not reachable from the workspace. TLS is terminated by the infra reverse proxy at `GATEWAY_OPERATOR_PUBLIC_ORIGIN`; the listener receives plain HTTP over gateway-net. The operator listener must never be bound to `0.0.0.0`, `127.0.0.1`, or any sandbox-net address.

If a new workspace-reachable gateway endpoint is added that performs caller-directed outbound, the topology must be revisited. A CI pinning test enforces this: it asserts the gateway's announce ingress surface is exactly `{POST /v1/announce}` and the operator surface is exactly `{GET /operator/health}` (Unit 2 skeleton), and fails if a new route is added without a deliberate review. The test also asserts there are exactly two `serve()` calls in the gateway source — one for each surface.

**Announce request ordering and flood protection.** The announce listener authenticates before it spends any quota: bounded body (8 KiB) → required headers → HMAC (a malformed signature is rejected before any hashing) → timestamp freshness → atomic replay reservation → producer rate limit → JSON/schema → Discord. Bad-signature, stale, and replayed requests all get the same generic `401` and consume none of the producer's allowance. The rate limit (60 requests/minute) is a **producer-quota** control, keyed on one fixed server-owned key (`control-plane`, since there is a single shared secret); it is never keyed on the socket address or `X-Forwarded-For`. A throttled request returns `429` and releases its replay reservation, so the producer can retry the same signed request once the window resets. Log lines carry a reason only (`hmac_invalid`, `timestamp_expired`, `replayed` for authentication rejections; `producer_rate_limited` for quota) — never the secret, signature, headers, body, or rendered text.

Coarse flood protection for **unauthenticated** traffic (per-source connection/request limits, request-read timeouts, bandwidth caps) belongs at ingress/transport — the reverse proxy or network policy in front of `GATEWAY_HTTP_PORT` — not in the gateway. The announce listener has its own trust boundary: it does **not** inherit the operator-surface ingress policy (`GATEWAY_OPERATOR_TRUSTED_PROXIES` applies to the operator listener only), and the gateway makes no attempt to identify unauthenticated callers.
