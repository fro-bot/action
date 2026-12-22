---
title: Workspace bins shadow bare command names under bun run; resolve spawns explicitly
date: 2026-10-12
last_updated: 2026-12-21
category: best-practices
module: build-tooling
problem_type: best_practice
component: tooling
severity: low
applies_when:
  - Adding a bin to a workspace package that repo code could also spawn by bare name
  - Repo code spawns a bare command name from a process started by bun run
  - Writing a guard or test that assumes a workspace bin stays off PATH because nothing depends on the package
tags:
  - bun-workspaces
  - bun-run
  - bin-shadowing
  - node-modules-bin
  - path-resolution
---

# Workspace bins shadow bare command names under bun run; resolve spawns explicitly

## Context

#1800 added an `opencode` bin to a workspace package (`@fro.bot/harness`, since retired in #2653). The plan assumed Bun links a workspace package's bins only when another workspace package depends on it. Nothing depended on it, so the plan wrote an invariant test, "no workspace package depends on the package", as the guard. The premise was false and the test guarded nothing.

A root `bun install` links every workspace package into the root `node_modules`, and links each package's bins whose target files exist at install time. No dependent is needed. `bun run` puts `node_modules/.bin` first on PATH, so a bare command name spawned under `bun run` resolves to the workspace shim, not the binary the caller meant. No workspace package declares a `bin` today; the rule applies the next time one does.

## Guidance

- Do not treat "no workspace package depends on this" as keeping a bin off PATH. Check what `bun run` actually resolves.
- Repo code that spawns a command by bare name has to assume a workspace bin with the same name can shadow it. Resolve the binary explicitly and spawn the absolute path.
- A shim that ends up running in a context it wasn't meant for should fail closed with a clear message. It must not fall through to some other binary.
- Assert what `bun run` resolves in a fresh install. Do not assert on the dependency graph.

The Action follows the explicit-path rule for OpenCode: `opencodeBinaryPath` in `src/services/setup/opencode.ts` derives the executable from the install directory, and the plugin install and the server launch spawn that path, never a bare `opencode`. See [A tool-cache install directory was spawned where an executable was expected](../integration-issues/tool-cache-directory-spawned-as-executable-2026-09-06.md).

## Why This Matters

A shadowing wrapper that runs where the native binary was expected is a different program. It may fail, or run a different build than the caller intended. A guard test built on a wrong assumption is worse than no guard: it passes and tells the reader the risk is handled.

## Examples

Observed in a fresh worktree with Bun 1.4.3 and `bun install --frozen-lockfile`, with a workspace bin whose target is a build output:

| Step                             | `node_modules/.bin/<name>`            |
| -------------------------------- | ------------------------------------- |
| First install, target not built  | absent (target missing, link skipped) |
| Build the package, install again | linked                                |

A link whose target is missing at install time is skipped, not left dangling. It appears on the next install once the target exists.

Isolated synthetic workspaces have shown different linking behavior, for example linking only into a directory whose manifest declares the dependency. The linking rules depend on workspace layout and Bun version, which is the reason to resolve explicitly rather than reason about the dependency graph.

## Related

- `docs/solutions/workflow-issues/rebase-without-bun-install-stale-dist-2026-06-26.md`: another Bun install-state trap
