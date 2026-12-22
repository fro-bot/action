---
title: Mint a scoped App installation token inline when an injectable step needs a credential
date: 2026-07-12
last_updated: 2026-12-05
category: best-practices
module: harness-release
problem_type: best_practice
component: authentication
severity: high
related_components:
  - development_workflow
  - tooling
applies_when:
  - A prompt-injectable or otherwise untrusted step genuinely needs a GitHub credential (e.g. to push a result)
  - The durable alternative is a broad PAT or org-wide App key reaching the untrusted step
  - The workflow has a one-job constraint (OIDC allowlists pinning job_workflow_ref, no cross-job secret handoff)
tags:
  - github-app
  - installation-token
  - credential-minimization
  - inline-mint
  - no-post-hook
  - fail-closed
---

# Mint a scoped App installation token inline when an injectable step needs a credential

> **Superseded in part (#2547).** The agent step no longer uses an App token. #2547 deleted the mint step in `.github/workflows/fro-bot.yaml`, `scripts/harness/mint-app-token.ts` and its tests. Direct `schedule` and `workflow_dispatch` runs now use `FRO_BOT_PAT` for checkout and for the agent's `github-token` (the `Checkout repository` step's `token:` and the `Run Fro Bot` step's `github-token` in `.github/workflows/fro-bot.yaml`); only release-tag narration uses `github.token`. The release workflows still mint App tokens with `actions/create-github-app-token`: `.github/workflows/auto-release.yaml`, `.github/workflows/prepare-release-pr.yaml` and the release job of `.github/workflows/ci.yaml`. The pattern below still holds as guidance for a step that needs a narrower credential than a PAT. The Context, Scope and reference-implementation notes that name the script and `fro-bot.yaml` describe the removed flow.

## Context

Until #2547, direct autonomous Fro Bot runs handed a prompt-injectable agent step a short-lived GitHub App installation token instead of `FRO_BOT_PAT`, a durable, broadly-scoped personal access token. The token was minted inline, inside the same job and before the agent step: the permission set was fixed and the TTL roughly one hour. The agent got it through a masked step output.

#2547 went back to the PAT so that a dispatch with a custom prompt can push a branch and open a PR (`output-mode: branch-pr`); under the App-token flow it ran in `working-dir` mode and could not. The durable-PAT exposure this doc describes is therefore back for those runs. The one workflow that called the script was `.github/workflows/fro-bot.yaml`.

This sits on the credential-minimization ladder: scrub copies of a credential from the environment (hygiene) → mint a short-lived, narrowly-scoped token per run (minimization) → remove the credential from the untrusted step entirely when its only use is posting a result (removal — see `docs/solutions/best-practices/response-file-is-untrusted-input-2026-07-11.md`). Inline minting is the middle rung: for use when the untrusted step genuinely needs creation/push agency, not just the ability to report a result.

## Guidance

The shipped pattern is a checklist, not just a single trick:

- **Trusted inline no-post mint step**: implement the mint as a plain `run:` step invoking a checked-in script — never a marketplace action with a `post:` hook. The runner re-supplies an action's `INPUT_*` inputs (including a private key) during the post phase, and a prompt-injected earlier step in the same job can tamper the on-disk post script before it runs. SHA-pinning the action protects the download, not same-job filesystem integrity — see `docs/solutions/best-practices/same-job-phase-split-not-a-security-boundary-2026-07-04.md`.
- **Key scoped to the mint step's env only**, never job-level — apply `core.setSecret` immediately on reading the key, before any parsing touches it.
- **Constant-class error messages**: never interpolate a caught error, the PEM contents, or an API response body into a thrown error or log line.
- **All-or-nothing echo validation**: validate the response's `permissions` (the requested set plus the implied `metadata: read` grant every installation token carries — see the companion doc, `docs/solutions/logic-errors/app-token-echo-includes-implied-metadata-read-2026-07-12.md`) and `expires_at`. Any extra, missing, or different grant rejects the whole mint. A request that names `repositories` must also validate that echo (exactly the intended repository, nothing broader).
- **Mint as late as possible, but before any untrusted step**: run checkout and setup on the default `GITHUB_TOKEN` (`contents: read` is enough for those), so the minted token's short TTL goes on the actual work rather than sitting idle. The mint still has to come before the agent step, so no step after the agent ever receives the App key. In `fro-bot.yaml` (until #2547) it was the step immediately before `Run Fro Bot`, after the budget computation, and the agent budget was capped at 45 minutes on those App-token runs (other runs kept 60) so the run fit inside the ~60-minute TTL. That cap (`app_token_max_budget_ms`, `MINT_APP_TOKEN`) went with the mint; the budget step now has the single 60-minute ceiling (`max_budget_ms` in `.github/workflows/fro-bot.yaml`). If you adopt this pattern elsewhere, size the agent deadline against the token TTL the same way. See `same-job-phase-split-not-a-security-boundary-2026-07-04.md`, "Mint before the agent, not after".
- **Fail closed**: any mint failure stops the job before the untrusted step runs. There is no durable fallback token to fall back to.
- **Zero new dependencies**: an RS256 App JWT is roughly 15 lines of `node:crypto` — no new library is warranted for this.

Reference implementation (deleted in #2547; recover it from git history, e.g. `git show 0ad6e079^:scripts/harness/mint-app-token.ts`): `scripts/harness/mint-app-token.ts`.

### Scope (the removed script)

The script had one profile. It requested the owner-wide permission set (`contents`, `pull_requests`, `issues: write`; `security_events`, `vulnerability_alerts: read`), sent no `repositories`, and validated the permissions echo and the token's `expires_at` (non-empty, in the future, within the one-hour cap). `.github/workflows/fro-bot.yaml` ran it for direct autonomous `schedule`/`workflow_dispatch` runs and passed the minted token to the action as `github-token`. The App private key stayed in the mint step's own `env:`; the action never received it. The bound was the permission set and the ~1 hour TTL, not a single-repository scope.

## Why This Matters

A durable PAT reaching a prompt-injectable step is a standing liability: if that step is compromised or manipulated, the blast radius is whatever the PAT can do, for as long as it's valid — which in practice is indefinitely. A minted token bounds both dimensions: scope (the fixed permission set across the owner's installation, not a single repository) and lifetime (~1 hour). The residual risk is real but smaller and clearly named. The agent is provisioned with the short-lived token, and what stays in the mint step is the App private key. The App **key** used to mint it still carries the App's full installed scope, so the mint step runs ahead of the agent step and no step after the agent receives the key. A dedicated, minimally-scoped App would shrink that scope further.

## When to Apply

- A prompt-injectable or otherwise untrusted step needs a GitHub credential to take an action (push, create a ref, etc.), not merely to report a result.
- The alternative under consideration is a broad, durable PAT or an App private key reaching that untrusted step.
- The workflow must stay a single job (e.g. because OIDC allowlist claims pin `job_workflow_ref`, ruling out a cross-job secret handoff).

## Examples

Mint step shape (illustrative, not the full script; the script is the one deleted in #2547):

```yaml
- name: Mint scoped App installation token
  id: mint
  env:
    APP_ID: ${{ secrets.APP_ID }}
    APP_PRIVATE_KEY: ${{ secrets.APP_PRIVATE_KEY }}
  run: node scripts/harness/mint-app-token.ts
```

```ts
// inside mint-app-token.ts
const PERMISSIONS = {contents: 'write', pull_requests: 'write', issues: 'write' /* ... */} as const
// The echo is the requested set plus the implied metadata: read grant.
const PERMISSIONS_ECHO = {...PERMISSIONS, metadata: 'read'} as const

// Mint with no `repositories` field, then validate all-or-nothing before ever
// emitting the token: expires_at in the future and within the one-hour cap,
// and a permissions echo that matches PERMISSIONS_ECHO exactly.
if (!deepEqual(response.permissions, PERMISSIONS_ECHO) || !expiryOk) {
  // constant-class error, fail closed (process.exitCode = 1) — no output emitted
  throw new Error('token-mint-failed')
}
```

What this replaced, and what `fro-bot.yaml` uses again since #2547:

```yaml
# before: a durable, broadly-scoped PAT reaching the untrusted merge step
env:
  GH_TOKEN: ${{ secrets.FRO_BOT_PAT }}
```

## Related

- `docs/solutions/logic-errors/app-token-echo-includes-implied-metadata-read-2026-07-12.md` — the echo-validation bug this mint step's tests missed.
- `docs/solutions/workflow-issues/isolate-ci-credential-via-oidc-broker-2026-07-01.md` — the credential-isolation precedent (broker-mint) this inline mint is a same-job alternative to.
- `docs/solutions/best-practices/same-job-phase-split-not-a-security-boundary-2026-07-04.md` — why the mint step must be a plain `run:` script, never an action with a `post:` hook.
- `docs/solutions/workflow-issues/create-github-app-token-caller-mint-invalid-2026-07-04.md` — why this had to be minted inside the called workflow's job rather than in the caller.
- Issue #1126, #1180; PRs #1179, #1182.
