---
title: Tool Cache Separation - Persistent Binary Caching Across Ephemeral GitHub Actions Runners
date: 2026-02-15
last_updated: 2026-12-21
category: performance-issues
module: setup
problem_type: performance_issue
component: tooling
severity: medium
tags:
  - caching
  - ci-optimization
  - tool-persistence
  - github-actions
  - performance
---

# Tool Binary Caching on Ephemeral GitHub Actions Runners

## Problem

Ephemeral runners wipe `@actions/tool-cache` storage (`/opt/hostedtoolcache`) between runs, so the OpenCode binary and its plugins were downloaded again on every run. The first design cached them under the same key as session state, so immutable, re-downloadable binaries competed with conversation history for the 10 GB cache budget and the 7-day inactivity window.

The original design also cached an `oh-my-opencode` (oMo) plugin and pinned it with an `omo-version` input. That package is gone from the Action; only the key-design and cache-separation lessons below carry over.

## Solution

Keep tool binaries in their own cache, under their own key prefix, separate from session state.

- `TOOLS_CACHE_PREFIX` (`opencode-tools-v2`) holds tool binaries. `CACHE_V2_PREFIX` (`opencode-v2-storage`) holds session state. Both are in `packages/runtime/src/shared/constants.ts`.
- `buildToolsCacheKey` in `src/services/setup/tools-cache.ts` embeds every version that decides the cache contents in the key: `opencode-tools-v2-{os}-oc-{opencodeVersion[-digest]}-sys-{systematicVersion}[-fbp-{frobotPluginVersion}]`. A bump of any pin changes the key, so a restore can never return a cache that holds an old tool.
- `buildToolsRestoreKeys` returns one restore key: the primary key plus a trailing `-`. There is no same-OS fallback, because a cache restored for different versions would install the wrong tools.
- `buildCachePaths` returns two paths, the `opencode` directory under `RUNNER_TOOL_CACHE` and the `opencode` directory under the cache home that OpenCode reads its plugins from.
- `runSetup` in `src/services/setup/setup.ts` restores this cache before any install, then runs `installOpenCode` and the plugin install either way. `installOpenCode` looks up its own digest-bound identity and does not short-circuit on a hit. A plugin install runs only when `arePluginsCachedV2` finds the plugins missing. The cache is saved eagerly (`saveToolsCache`) when an install ran or the restore missed, not deferred to the post step.
- `restoreToolsCache` and `saveToolsCache` return `{hit: false}` or `false` on an API error instead of throwing. A cache failure costs a fresh install, not a failed run.

## Prevention

- **Separate cache concerns by prefix.** Distinct prefixes for tools and session state keep eviction pressure, ownership and invalidation independent.
- **Put versions in the key.** The key is the only metadata that cannot drift from the cache contents. Do not store version info in a side file.
- **Pin every version that goes into the key.** An install from a `latest` tag makes the key lie about the contents.
- **Make cache failures non-fatal.** A cache is an optimization; a restore or save error must degrade to a fresh install.
- **Do not change a prefix after release.** Changing `TOOLS_CACHE_PREFIX` or `CACHE_V2_PREFIX` orphans every existing entry.
- **Test the key builders with the adapter seam.** `ToolsCacheAdapter` lets `src/services/setup/tools-cache.test.ts` cover hit, miss and error paths without the real cache API.

## Related

- `src/services/setup/tools-cache.ts`: key builders, restore and save
- `src/services/setup/setup.ts`: `runSetup` orchestration
- [RFC-002: Cache Infrastructure](../../../RFCs/RFC-002-Cache-Infrastructure.md)
- [RFC-017: Post-Action Cache Hook](../../../RFCs/RFC-017-Post-Action-Cache-Hook.md)
