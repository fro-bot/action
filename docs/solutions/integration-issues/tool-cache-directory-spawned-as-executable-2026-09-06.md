---
title: A tool-cache install directory was spawned where an executable was expected
date: 2026-09-06
category: integration-issues
module: setup
problem_type: integration_issue
component: tooling
symptoms:
  - "`Systematic plugin install failed` with `error: \"spawn /opt/hostedtoolcache/opencode/1.18.29-harness.88b6b5fb/x64 EACCES\"` and `duration: 4`"
  - "`Skipping tools cache save because Systematic plugin install did not complete` on every run"
  - "Every run logs `Tools cache miss - will install tools` no matter how many times it has run before"
  - "Runs stay green and the agent still works — the plugin install silently falls back to the unbounded server-side path"
root_cause: wrong_api
resolution_type: code_fix
severity: high
related_components:
  - agent-execution
  - dependency-management
tags:
  - opencode
  - tool-cache
  - eacces
  - spawn
  - opencode-path
  - systematic
---

# A tool-cache install directory was spawned where an executable was expected

## Problem

`OpenCodeInstallResult.path` — what `tc.cacheDir` and `tc.find` return — is the tool-cache **directory**, not the binary. Two code paths passed it somewhere it would be spawned. Spawning a directory fails `EACCES`, and because both failures were fail-soft, runs stayed green while the tools cache silently never warmed.

## Symptoms

- `Systematic plugin install failed` with `spawn <install-dir> EACCES`, `duration: 4` — four milliseconds, far too fast to be a registry problem
- `Skipping tools cache save because Systematic plugin install did not complete` immediately after
- `Tools cache miss - will install tools` on every subsequent run, because the save never happened
- No failed step, no red check. The `##[warning]` was the only signal.

The second manifestation had no symptom at all in CI — see *Why This Works*.

## What Didn't Work

**Asserting the path string in a unit test.** The pre-existing test asserted `opencodePath: '/opt/hostedtoolcache/opencode/1.0.300/x64'` and passed, because that *was* the value being passed. Nothing in the assertion encoded that the value was a directory. `execAdapter` is mocked in these suites, so nothing ever spawns — a mocked-exec test can prove a string was threaded through, never that the string is executable. This is why the defect shipped past both the test suite and a code review.

**Reproducing it with `workflow_dispatch`.** The two gate conditions differ only when a tools-cache key misses while the runner's tool cache still holds the binary. On a hosted runner a cache hit restores `/opt/hostedtoolcache/opencode`, so `tc.find` always succeeds and the state is not reachable on demand. The real end-to-end proof came from the fix PR's own CI job: `ci.yaml`'s review job uses `uses: ./`, so it runs the PR's `dist/`, and the tools cache for the new Systematic version was still cold from the failure.

**An `existsSync` guard inside the plugin installer.** Attempted, to name the cause rather than the symptom, and reverted. It broke seven existing tests that use synthetic paths, and doing it properly needs a filesystem adapter seam matching the project's `CacheAdapter` / `ExecAdapter` convention. Still worth doing; it is its own change.

## Solution

Derive the binary once, and carry both values to the consumers that actually need them. One resolver owns the on-disk layout, in the file that created it (`opencodeBinaryPath` in `src/services/setup/opencode.ts`):

```ts
export function opencodeBinaryPath(installDir: string): string {
  return path.join(installDir, TOOL_NAME)
}
```

It adds no Windows extension: `getPlatformInfo` rejects `win32` before any install runs.

Both halves are then carried under names that say which is which, so a caller has to choose:

```ts
// runSetup in src/services/setup/setup.ts
core.addPath(opencodeResult.path)                              // directory
core.setOutput('opencode-path', opencodeResult.path)           // directory
opencodeBinaryPath: opencodeBinaryPath(opencodeResult.path)    // executable (plugin install call)
opencodeBinaryPath: opencodeBinaryPath(opencodeResult.path)    // executable (SetupResult)
```

```ts
// ensureOpenCodeAvailable in packages/runtime/src/agent/ensure-opencode.ts
setupAdapter.addToPath(setupResult.opencodePath)               // directory
process.env.OPENCODE_PATH = setupResult.opencodeBinaryPath     // executable
```

The parameter that gets spawned says so: `installPluginsV2` in `src/services/setup/plugin-install-v2.ts` takes `opencodeBinaryPath`, and the `SetupResult` type carries both `opencodePath` and `opencodeBinaryPath`.

## Why This Works

One value was serving two distinct roles under one name. `tc.cacheDir` / `tc.find` produce a directory; `core.addPath()` wants exactly that; `spawn()` wants a file inside it. Nothing in the type system or the tests separated them, so the two roles were one `string` and collapsing them was a one-token mistake.

The second manifestation shows why this class of bug hides. `ensureOpenCodeAvailable` assigned the directory to `process.env.OPENCODE_PATH`, which is read back as an executable by:

- every scrubbed child process, since `filterAgentEnv`'s `ALLOW_PREFIXES` includes `OPENCODE_` (`packages/runtime/src/agent/filter-env.ts`)
- any OpenCode wrapper that treats `OPENCODE_PATH` as an explicit binary path to exec. The `@fro.bot/harness` shim was one; the package is gone.

That produced no CI symptom for one reason: the tool-cache install unpacks the release tarball, which carries the binary at archive root, straight onto `PATH`. The real binary never reads `OPENCODE_PATH`. Only a wrapper does, so the failure was reserved for mise installs, local runs, and the gateway workspace container.

`EnsureOpenCodeResult.path` is always the executable (`setupResult.opencodeBinaryPath`). A result field that is the directory on one branch and the executable on another is a trap for the first caller who needs it.

## Prevention

**Assert that a directory path and an executable path derived from the same install root are never equal.** This is the assertion that bites, because it encodes the distinction rather than the value. It does not prove the executable runs — with a mocked exec adapter nothing can — but it does catch the two collapsing into one:

```ts
// src/services/setup/setup.test.ts (the `opencodeBinaryPath` assertions)
expect(installArgs?.opencodeBinaryPath).toBe(join(addedPath ?? '', 'opencode'))
expect(installArgs?.opencodeBinaryPath).not.toBe(addedPath)
```

```ts
// packages/runtime/src/agent/ensure-opencode.test.ts ('exports OPENCODE_PATH as an executable while PATH gets the directory')
expect(process.env.OPENCODE_PATH).toBe(INSTALL_BINARY)
expect(process.env.OPENCODE_PATH).not.toBe(INSTALL_DIR)
```

Reintroducing either defect fails these; a path-string assertion passes.

**Let one function own on-disk layout, including the platform cases.** `opencodeBinaryPath` is the only place that joins the install directory and the binary name; a helper encoding half the layout invites the next caller to guess the other half. If a platform with a different binary name is ever added, this is the one function to change.

**Treat a fail-soft warning as a first-class failure signal.** Both defects were designed to degrade rather than fail, which is correct — and which meant the total evidence was one `##[warning]` line in a green run. When a fallback exists, log the value that made the fallback necessary. `ensureOpenCodeAvailable` logs both `path` and `binaryPath` for exactly this reason.

**Suspect a millisecond-scale failure.** `duration: 4` on an operation that fetches a package from a registry is not a network problem. The number was the diagnosis.

## Related Issues

- [`plugin-install-at-server-start-stalls-first-request-2026-11-17.md`](plugin-install-at-server-start-stalls-first-request-2026-11-17.md) — why the setup-time plugin pre-install exists at all (issue #1536). This defect disabled that pre-install, so every run fell back to the 181–370s stall it was built to avoid.
- [`../performance-issues/tool-binary-caching-ephemeral-runners.md`](../performance-issues/tool-binary-caching-ephemeral-runners.md) — the tools-cache design whose save step was being skipped.
- [`../best-practices/versioned-tool-config-plugin-pattern-2026-03-29.md`](../best-practices/versioned-tool-config-plugin-pattern-2026-03-29.md) — the config-declared plugin provisioning pattern this install path implements.
- PRs #1561 (introduced), #1563 (resolver), #1565 (`OPENCODE_PATH` split, naming, tests).

The release record below is the one claim here that cannot be re-derived from the working tree — it was read out of the committed `dist/` bundle at each tag, so reproducing it means checking out the tag. Broken in `v0.109.1` only (02:40:25 → 03:24:53 UTC), fixed in `v0.109.2`, fully split in `v0.109.3`:

| Tag | Emitted install call | State |
| --- | --- | --- |
| `v0.109.0` | ``opencodePath:`opencode` `` | bare command name, resolved via `PATH` — worked |
| `v0.109.1` | `opencodePath:b.path` | the directory — broken |
| `v0.109.2` | `opencodePath:ao(b.path)` | resolver |
| `v0.109.3` | `opencodeBinaryPath:ao(b.path)` plus `env.OPENCODE_PATH=s.opencodeBinaryPath` | both halves split |
