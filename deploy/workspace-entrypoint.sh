#!/bin/sh
# Workspace executor entrypoint.
#
# The service (this script, and the workspace-agent supervisor it execs)
# always runs as uid 0 with a reduced capability set (see compose.yaml:
# cap_drop ALL, cap_add CHOWN/DAC_OVERRIDE/FOWNER/SETUID/SETGID/KILL). It
# needs those capabilities to create/validate protected directories, install
# the mitmproxy CA into the system trust store, migrate legacy checkout
# ownership, and read root-only secret mounts — none of which the
# unprivileged OpenCode agent uid (10001, account "opencode") may do.
#
# OpenCode itself — and every tool it spawns — never runs as root. Its
# credential/config provisioning (the one step that writes into the agent's
# own home) is the one place this script drops privilege before doing work;
# see step 5 below for why and how.
#
# Order (each step depends on the previous one having succeeded):
#   1. Confirm this process is actually root (setpriv/CAP_* below assume it).
#   2. Create/validate the protected directories, without following symlinks.
#   3. Install the mitmproxy CA into the system trust store.
#   4. Migrate any pre-existing root-owned checkouts to the agent uid.
#   5. Provision OpenCode's merged config AS THE AGENT UID.
#   6. exec the workspace-agent supervisor (still uid 0 — see compose.yaml
#      user: "0:0" — the supervisor spawns OpenCode itself as uid 10001;
#      that spawn logic lives in apps/workspace-agent/src, not here).

set -eu

SCRIPTS_DIR="${WORKSPACE_SCRIPTS_DIR:-/usr/local/lib/workspace-scripts}"

AGENT_UID=10001
AGENT_GID=10001
AGENT_HOME="/home/opencode"

# ---------------------------------------------------------------------------
# Step 1: confirm the service identity is root.
#
# Everything below (directory creation with explicit ownership, CA install
# into the system trust store, chown during migration, privilege drop for
# provisioning) requires CAP_CHOWN/CAP_DAC_OVERRIDE/CAP_FOWNER/CAP_SETUID/
# CAP_SETGID, which only apply while running as uid 0. Fail immediately and
# clearly rather than surfacing confusing permission errors mid-boot.
# ---------------------------------------------------------------------------
if [ "$(id -u)" -ne 0 ]; then
  echo "workspace-entrypoint: this container must start as uid 0 (got uid $(id -u)) — the service keeps reduced-capability root; OpenCode itself is dropped to uid ${AGENT_UID} in step 5" >&2
  exit 1
fi

# ---------------------------------------------------------------------------
# Step 2: create/validate the protected directories, never following a
# symlink at any of these paths. A tmpfs mount resets on every container
# start, so /run/workspace-agent's subdirectories are always (re)created
# here; /workspace/repos/.workspace-agent lives on the persistent
# workspace-repos volume, so across restarts it is validated, not recreated.
#
# /run/workspace-agent and .workspace-agent are the barriers: strict checks
# (owned 0:0, mode exactly 0700, never a symlink). Nothing but this script
# ever creates them, so an exact match is always achievable.
#
# secrets/ and mitmproxy/ are --nested: their owner/mode are NOT ours to
# control. When a secret file is bind-mounted at secrets/<name>, Docker
# creates the secrets/ directory itself at 0755, before this script ever
# runs. mitmproxy/ is worse in production — a read-only volume mountpoint
# (mitmproxy-certs) whose owner/mode come from the mitmproxy container, and
# which can't be chmod'ed even if we wanted to (the mount is :ro). A strict
# check on either would refuse every real deployment that mounts a secret.
# What actually keeps the agent uid out is the parent (RUNTIME_DIR, checked
# strict above in this same loop): root-owned 0700, so uid 10001 can't
# traverse into anything beneath it regardless of the children's mode.
# --nested re-verifies that barrier is in place before relaxing the child
# check, and logs the child's observed owner/mode for operator visibility.
#
# Coupling note: each dir_spec's single `mode` field is used by
# ensure-protected-dir.mjs --nested for TWO purposes at once — it's the mode
# the PARENT must already have, and it's the mode the CHILD gets if this
# call is the one creating it fresh. Both nested rows below (secrets,
# mitmproxy) intentionally use the same 0700 the parent barrier
# (RUNTIME_DIR) uses, so one field is fine here — but that's a real coupling
# in the script, not a coincidence; see the "Coupling note" in
# ensure-protected-dir.mjs before adding a nested row that wants a different
# parent vs. first-creation mode.
# ---------------------------------------------------------------------------
RUNTIME_DIR="/run/workspace-agent"
REPOS_ROOT="/workspace/repos"
STATE_DIR="${REPOS_ROOT}/.workspace-agent"

for dir_spec in \
  "${RUNTIME_DIR}:0:0:700:strict" \
  "${RUNTIME_DIR}/secrets:0:0:700:nested" \
  "${RUNTIME_DIR}/mitmproxy:0:0:700:nested" \
  "${STATE_DIR}:0:0:700:strict"; do
  dir_path="${dir_spec%%:*}"
  rest="${dir_spec#*:}"
  dir_uid="${rest%%:*}"
  rest2="${rest#*:}"
  dir_gid="${rest2%%:*}"
  rest3="${rest2#*:}"
  dir_mode="${rest3%%:*}"
  dir_level="${rest3#*:}"
  if [ "$dir_level" = "nested" ]; then
    dir_check_ok=0
    node "$SCRIPTS_DIR/ensure-protected-dir.mjs" --nested "$dir_path" "$dir_uid" "$dir_gid" "$dir_mode" || dir_check_ok=1
  else
    dir_check_ok=0
    node "$SCRIPTS_DIR/ensure-protected-dir.mjs" "$dir_path" "$dir_uid" "$dir_gid" "$dir_mode" || dir_check_ok=1
  fi
  if [ "$dir_check_ok" -ne 0 ]; then
    echo "workspace-entrypoint: refusing to start — ${dir_path} failed its protected-directory check (see message above)" >&2
    exit 1
  fi
done

# ---------------------------------------------------------------------------
# Step 3: install the mitmproxy public CA into the system trust store so
# ALL outbound TLS clients in this container work through the egress proxy:
#   - git / libcurl (clone.ts)        — read the SYSTEM CA bundle
#   - opencode (Bun, --use-system-ca) — reads the SYSTEM CA bundle
#   - node fetch/https                — covered by NODE_EXTRA_CA_CERTS
#
# NODE_EXTRA_CA_CERTS alone is insufficient: git and opencode do not consult
# it. The CA must land in the system trust store via update-ca-certificates.
#
# CA_SRC now lives under the protected runtime dir (mitmproxy-certs volume
# mounted read-only at /run/workspace-agent/mitmproxy — see compose.yaml) —
# root-only, so the agent uid never has direct read access to the raw CA
# material, only to the merged system bundle this step produces.
#
# Fail-closed: if an egress proxy is configured (HTTPS_PROXY/HTTP_PROXY) but
# CA trust cannot be installed, the container exits rather than launching
# with broken TLS. CI smoke and proxy-less dev opt out via
# MITMPROXY_CA_WAIT_SECONDS=0 or MITMPROXY_CA_OPTIONAL=true.
# ---------------------------------------------------------------------------
CA_SRC="${MITMPROXY_CA_PATH:-${RUNTIME_DIR}/mitmproxy/mitmproxy-ca-cert.pem}"
CA_DEST="/usr/local/share/ca-certificates/mitmproxy.crt"
SYSTEM_BUNDLE="/etc/ssl/certs/ca-certificates.crt"
WAIT_SECONDS="${MITMPROXY_CA_WAIT_SECONDS:-30}"

# install_ca: 0 = installed, 1 = CA absent after wait, 2 = install command failed.
install_ca() {
  waited=0
  while [ ! -f "$CA_SRC" ]; do
    if [ "$waited" -ge "$WAIT_SECONDS" ]; then
      echo "workspace-entrypoint: no mitmproxy CA at $CA_SRC after ${WAIT_SECONDS}s" >&2
      return 1
    fi
    sleep 1
    waited=$((waited + 1))
  done

  if ! cp "$CA_SRC" "$CA_DEST"; then
    echo "workspace-entrypoint: failed to copy mitmproxy CA to $CA_DEST" >&2
    return 2
  fi
  # Regenerate the merged system bundle (base CAs + mitmproxy). This bundle
  # stays world-readable (the default for update-ca-certificates' output),
  # which is required: OpenCode running as the agent uid must be able to
  # read it to make outbound TLS calls through the proxy.
  if ! update-ca-certificates >/dev/null 2>&1; then
    echo "workspace-entrypoint: update-ca-certificates failed" >&2
    return 2
  fi
  echo "workspace-entrypoint: installed mitmproxy CA into system trust store" >&2
  return 0
}

proxy_configured() {
  [ -n "${HTTPS_PROXY:-}" ] || [ -n "${HTTP_PROXY:-}" ] || [ -n "${https_proxy:-}" ] || [ -n "${http_proxy:-}" ]
}

ca_optional() {
  [ "$WAIT_SECONDS" -eq 0 ] || [ "${MITMPROXY_CA_OPTIONAL:-}" = "true" ]
}

if install_ca; then
  export NODE_EXTRA_CA_CERTS="$SYSTEM_BUNDLE"
elif proxy_configured && ! ca_optional; then
  echo "workspace-entrypoint: egress proxy is configured but the mitmproxy CA could not be trusted — refusing to start with broken TLS. Set MITMPROXY_CA_OPTIONAL=true to override." >&2
  exit 1
else
  echo "workspace-entrypoint: continuing without proxy trust (no proxy configured or CA explicitly optional)" >&2
fi

# ---------------------------------------------------------------------------
# Step 4: migrate any pre-existing root-owned checkouts (from before uid
# isolation) to the agent uid. Filesystem-only, never runs git, never
# touches /workspace/repos or /workspace/repos/<owner> themselves — see
# deploy/scripts/migrate-repo-ownership.mjs for the full algorithm
# (lstat-only walk, no filesystem-boundary crossing, hardlink-safe,
# resumable/idempotent via a per-checkout completion marker, bounded by a
# deadline). On timeout or any other failure this refuses to start rather
# than launching OpenCode against a partially-migrated, mixed-ownership tree.
# ---------------------------------------------------------------------------
MIGRATION_DEADLINE_MS="${WORKSPACE_MIGRATION_DEADLINE_MS:-300000}"
if ! node "$SCRIPTS_DIR/migrate-repo-ownership.mjs" \
    --repos-root "$REPOS_ROOT" \
    --state-dir "$STATE_DIR" \
    --uid "$AGENT_UID" \
    --gid "$AGENT_GID" \
    --deadline-ms "$MIGRATION_DEADLINE_MS"; then
  echo "workspace-entrypoint: repo-ownership migration failed or timed out — refusing to start against a partially-migrated tree. Restart to resume (already-completed checkouts are skipped)." >&2
  exit 1
fi

# ---------------------------------------------------------------------------
# Step 5: provision OpenCode's merged opencode.json AS THE AGENT UID (10001),
# never as root.
#
# Why this has to drop privilege: the config destination lives under
# /home/opencode, which the agent uid owns. If root wrote there directly —
# as merge-config.mjs's write-temp-then-rename pattern did — a symlink the
# agent (or anything it ran) planted at the destination path would turn that
# privileged root write into an arbitrary-path write anywhere on the
# filesystem. Running the write as uid 10001 closes that class of attack
# entirely: the agent can only ever redirect its own write into somewhere it
# could already write as itself.
#
# The provider credential never reaches the agent home. Root only validates
# the protected secret (which the agent uid cannot reach — AUTH_SRC lives
# under the root-only /run/workspace-agent/secrets); the workspace-agent
# service (root) writes a private key file from it for each OpenCode server.
#
# Privilege-drop tool: setpriv (from util-linux; see the Dockerfile for the
# `apk add` and full rationale). `--reuid=10001 --regid=10001 --clear-groups`
# sets both real+effective uid/gid to the agent account's numeric IDs and
# drops every supplementary group the root process could otherwise still
# hold — no root supplementary group survives the switch. setpriv does not
# spawn a shell or a PAM session (unlike `su`), and does not require the
# target account to exist in a mounted /etc/passwd the way some
# `runuser`/`gosu` configurations do since numeric --reuid/--regid work
# directly; the account is created anyway (see Dockerfile) for clarity and so
# process listings show "opencode" instead of a bare uid.
#
# Environment: setpriv only drops uid/gid — it does NOT touch the
# environment, so without more the provisioning subprocess would inherit
# root's ENTIRE environment (every secret-adjacent var this script itself
# set or received, e.g. AUTH_SRC's path, anything the container runtime
# injected). It only needs what it actually reads (grep provision-agent-
# config.mjs / merge-config.mjs): WORKSPACE_OPENCODE_MODEL and
# WORKSPACE_OPENCODE_CONFIG, plus PATH (to resolve `node`) and HOME/XDG_*
# (the agent's own home, matching the Dockerfile-created ~/.local/share,
# ~/.config, ~/.cache, ~/.local/state — conventional for anything under this
# uid, even though these two scripts don't read them today). `env -i` wipes
# the environment and rebuilds it from only this explicit allowlist; the
# auth secret is not part of it.
# ---------------------------------------------------------------------------
AUTH_SRC="${WORKSPACE_OPENCODE_AUTH_FILE:-${RUNTIME_DIR}/secrets/workspace_opencode_auth}"
BASE_CONFIG_PATH="/usr/local/share/fro-bot/opencode.base.json"
# An auth.json an earlier run left under the agent home: provisioning removes it.
STALE_AUTH_PATH="${AGENT_HOME}/.local/share/opencode/auth.json"
CONFIG_DEST="${AGENT_HOME}/.config/opencode/opencode.json"

# Read (as root) and validate the secret. Absence is fail-soft (clone-only
# deployments boot without it); a read failure or malformed blob is
# fail-fast. Whitespace-only means "unset" (matches readOptionalSecret).
auth_was_present=false
if [ -f "$AUTH_SRC" ]; then
  if ! _auth_compact=$(tr -d '[:space:]' < "$AUTH_SRC" 2>/dev/null); then
    echo "workspace-entrypoint: cannot read auth secret at $AUTH_SRC" >&2
    exit 1
  fi
  if [ -n "$_auth_compact" ]; then
    if ! node "$SCRIPTS_DIR/validate-auth.mjs" "$AUTH_SRC"; then
      echo "workspace-entrypoint: auth secret is present but invalid — refusing to start. Fix the credential blob and restart." >&2
      exit 1
    fi
    auth_was_present=true
  fi
fi

# The single write step, dropped to the agent uid. No secret reaches it: OpenCode never reads auth.json on its fresh
# per-spawn database, so nothing is written under the agent home and a stale auth.json is removed.
# `if`-wrapped (rather than a bare assignment) so a non-zero exit does not
# trip `set -e` before provision_rc can be captured.
if provision_output=$(setpriv --reuid="$AGENT_UID" --regid="$AGENT_GID" --clear-groups \
    env -i \
      PATH="$PATH" \
      HOME="$AGENT_HOME" \
      XDG_CONFIG_HOME="${AGENT_HOME}/.config" \
      XDG_DATA_HOME="${AGENT_HOME}/.local/share" \
      XDG_CACHE_HOME="${AGENT_HOME}/.cache" \
      XDG_STATE_HOME="${AGENT_HOME}/.local/state" \
      WORKSPACE_OPENCODE_MODEL="${WORKSPACE_OPENCODE_MODEL:-}" \
      WORKSPACE_OPENCODE_CONFIG="${WORKSPACE_OPENCODE_CONFIG:-}" \
    node "$SCRIPTS_DIR/provision-agent-config.mjs" "$BASE_CONFIG_PATH" "$STALE_AUTH_PATH" "$CONFIG_DEST" </dev/null 2>&1); then
  provision_rc=0
else
  provision_rc=$?
fi
unset _auth_compact

echo "$provision_output" >&2
if [ "$provision_rc" -ne 0 ]; then
  echo "workspace-entrypoint: OpenCode config provisioning failed — refusing to start. Fix WORKSPACE_OPENCODE_CONFIG / WORKSPACE_OPENCODE_MODEL and restart." >&2
  exit 1
fi
if [ "$auth_was_present" = true ]; then
  echo "workspace-entrypoint: auth: present (a key file is written for each OpenCode server, no auth.json)" >&2
fi
if [ "$auth_was_present" = false ]; then
  echo "workspace-entrypoint: auth: absent (mention loop will fail until configured; clone-only deployment is fine)" >&2
fi

# ---------------------------------------------------------------------------
# Step 6: exec the supervisor as tini's direct child (tini is PID 1 — see
# deploy/workspace.Dockerfile ENTRYPOINT), so tini forwards SIGTERM to it.
# The supervisor itself stays uid 0 (compose.yaml user: "0:0") — it spawns
# OpenCode as uid 10001 (apps/workspace-agent/src owns that spawn logic).
# ---------------------------------------------------------------------------
#
# The OpenCode version the image carries comes from the file the Dockerfile's version-gate stage wrote, never from the
# operator's environment, so the version reported on /readyz is the one that was installed.
if ! WORKSPACE_IMAGE_OPENCODE_VERSION="$(cat /usr/local/share/fro-bot/opencode-version)" || [ -z "$WORKSPACE_IMAGE_OPENCODE_VERSION" ]; then
  echo "workspace-entrypoint: /usr/local/share/fro-bot/opencode-version is missing or empty — refusing to start." >&2
  exit 1
fi
export WORKSPACE_IMAGE_OPENCODE_VERSION
exec node /app/apps/workspace-agent/dist/main.mjs
