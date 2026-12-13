import {describe, expect, it} from 'vitest'
import {
  buildPrimaryCacheKey,
  buildRestoreKeys,
  buildRestoreTiers,
  buildSaveCacheKey,
  classifyRestoreHit,
  type CacheKeyComponents,
} from './cache-key.js'

describe('buildPrimaryCacheKey', () => {
  it('generates correct key format with all components', () => {
    // #given standard cache key components
    const components: CacheKeyComponents = {
      agentIdentity: 'github',
      repo: 'owner/repo',
      ref: 'main',
      os: 'Linux',
    }

    // #when building the primary cache key
    const key = buildPrimaryCacheKey(components)

    // #then the key follows the expected pattern with sanitized repo
    expect(key).toBe('opencode-v2-storage-github-owner-repo-main-Linux')
  })

  it('sanitizes repo name by replacing slashes with dashes', () => {
    // #given a repo with organization/repo format
    const components: CacheKeyComponents = {
      agentIdentity: 'github',
      repo: 'my-org/my-repo',
      ref: 'feature/branch',
      os: 'macOS',
    }

    // #when building the primary cache key
    const key = buildPrimaryCacheKey(components)

    // #then slashes in repo name are replaced with dashes
    expect(key).toBe('opencode-v2-storage-github-my-org-my-repo-feature/branch-macOS')
  })

  it('handles nested repo paths with multiple slashes', () => {
    // #given a repo path with multiple slashes (edge case)
    const components: CacheKeyComponents = {
      agentIdentity: 'discord',
      repo: 'org/nested/repo',
      ref: 'main',
      os: 'Windows',
    }

    // #when building the primary cache key
    const key = buildPrimaryCacheKey(components)

    // #then all slashes in repo are replaced
    expect(key).toContain('org-nested-repo')
    expect(key).toBe('opencode-v2-storage-discord-org-nested-repo-main-Windows')
  })

  it('uses discord agent identity correctly', () => {
    // #given discord as agent identity
    const components: CacheKeyComponents = {
      agentIdentity: 'discord',
      repo: 'owner/repo',
      ref: 'develop',
      os: 'Linux',
    }

    // #when building the primary cache key
    const key = buildPrimaryCacheKey(components)

    // #then the key includes discord identity
    expect(key).toBe('opencode-v2-storage-discord-owner-repo-develop-Linux')
  })
})

describe('buildRestoreKeys', () => {
  it('returns keys in most-to-least specific order', () => {
    // #given standard components
    const components: CacheKeyComponents = {
      agentIdentity: 'github',
      repo: 'owner/repo',
      ref: 'main',
      os: 'Linux',
    }

    // #when building restore keys
    const keys = buildRestoreKeys(components)

    // #then returns exactly 2 fallback keys
    expect(keys).toHaveLength(2)
  })

  it('first key is branch-scoped (includes ref)', () => {
    // #given components with specific ref
    const components: CacheKeyComponents = {
      agentIdentity: 'github',
      repo: 'owner/repo',
      ref: 'feature-branch',
      os: 'Linux',
    }

    // #when building restore keys
    const keys = buildRestoreKeys(components)

    // #then first key includes the ref
    expect(keys[0]).toContain('feature-branch')
    expect(keys[0]).toBe('opencode-v2-storage-github-owner-repo-feature-branch-')
  })

  it('second key is repo-scoped (no ref)', () => {
    // #given components
    const components: CacheKeyComponents = {
      agentIdentity: 'github',
      repo: 'owner/repo',
      ref: 'main',
      os: 'Linux',
    }

    // #when building restore keys
    const keys = buildRestoreKeys(components)

    // #then second key does not include ref
    expect(keys[1]).not.toContain('main')
    expect(keys[1]).toBe('opencode-v2-storage-github-owner-repo-')
  })

  it('sanitizes repo name in restore keys', () => {
    // #given repo with slash
    const components: CacheKeyComponents = {
      agentIdentity: 'github',
      repo: 'my-org/my-repo',
      ref: 'main',
      os: 'Linux',
    }

    // #when building restore keys
    const keys = buildRestoreKeys(components)

    // #then repo is sanitized in all keys
    expect(keys[0]).toContain('my-org-my-repo')
    expect(keys[1]).toContain('my-org-my-repo')
  })
})

describe('buildSaveCacheKey', () => {
  it('appends run ID and run attempt to primary key', () => {
    // #given components, a run ID, and a run attempt
    const components: CacheKeyComponents = {
      agentIdentity: 'github',
      repo: 'owner/repo',
      ref: 'main',
      os: 'Linux',
    }
    const runId = 12345678
    const runAttempt = 1

    // #when building save cache key
    const key = buildSaveCacheKey(components, runId, runAttempt, null)

    // #then run ID and run attempt are appended to primary key, in that order
    expect(key).toBe('opencode-v2-storage-github-owner-repo-main-Linux-12345678-1')
  })

  it('handles large run IDs', () => {
    // #given a large run ID (realistic GitHub run ID)
    const components: CacheKeyComponents = {
      agentIdentity: 'github',
      repo: 'owner/repo',
      ref: 'main',
      os: 'Linux',
    }
    const runId = 9876543210

    // #when building save cache key
    const key = buildSaveCacheKey(components, runId, 1, null)

    // #then key includes full run ID
    expect(key).toContain('9876543210')
  })

  it('produces distinct keys for two attempts of the same run, so a re-run attempt does not collide with attempt 1', () => {
    // #given the same run ID (GITHUB_RUN_ID does not change across a re-run attempt) but
    // two different run attempts
    const components: CacheKeyComponents = {
      agentIdentity: 'github',
      repo: 'owner/repo',
      ref: 'main',
      os: 'Linux',
    }
    const runId = 12345678

    // #when building the save key for attempt 1 and attempt 2 of the same run
    const attempt1Key = buildSaveCacheKey(components, runId, 1, null)
    const attempt2Key = buildSaveCacheKey(components, runId, 2, null)

    // #then the keys are distinct -- without this, attempt 2's save would collide with
    // attempt 1's entry, throw "already exists", fold into 'persisted', and the post hook
    // would skip the retry, silently losing attempt 2's session state
    expect(attempt1Key).not.toBe(attempt2Key)
    expect(attempt1Key).toBe('opencode-v2-storage-github-owner-repo-main-Linux-12345678-1')
    expect(attempt2Key).toBe('opencode-v2-storage-github-owner-repo-main-Linux-12345678-2')
  })

  it('an unset run attempt (the getGitHubRunAttempt default) produces a key ending in -1', () => {
    // #given the default run attempt when GITHUB_RUN_ATTEMPT is unset or invalid
    // (getGitHubRunAttempt, src/shared/env.ts, mirrors getGitHubRunId's own
    // parse-or-default pattern and defaults to 1)
    const components: CacheKeyComponents = {
      agentIdentity: 'github',
      repo: 'owner/repo',
      ref: 'main',
      os: 'Linux',
    }

    // #when building the save key with that default
    const key = buildSaveCacheKey(components, 12345678, 1, null)

    // #then the key ends in the literal suffix produced by the default attempt value
    expect(key.endsWith('-1')).toBe(true)
  })

  it('restore keys remain unaffected by the run-attempt suffix: they are prefixes that stop before any run ID or run attempt', () => {
    // #given the same components used to build a save key with a specific run attempt
    const components: CacheKeyComponents = {
      agentIdentity: 'github',
      repo: 'owner/repo',
      ref: 'main',
      os: 'Linux',
    }
    const saveKey = buildSaveCacheKey(components, 12345678, 2, null)

    // #when building the restore keys for the same components
    const [refScoped, repoScoped] = buildRestoreKeys(components)

    // #then both restore-key prefixes still match the save key regardless of run ID or run
    // attempt, since neither prefix includes either
    expect(refScoped).toBeDefined()
    expect(repoScoped).toBeDefined()
    expect(saveKey.startsWith(refScoped as string)).toBe(true)
    expect(saveKey.startsWith(repoScoped as string)).toBe(true)
  })

  describe('invocation identity (job / matrix leg)', () => {
    const components: CacheKeyComponents = {
      agentIdentity: 'github',
      repo: 'fro-bot/.github',
      ref: 'main',
      os: 'Linux',
    }
    const runId = 38026680860

    it('appends the identity after run ID and run attempt', () => {
      // #given a job identity
      // #when building the save key
      const key = buildSaveCacheKey(components, runId, 1, 'fro-bot-remediate')

      // #then the identity is the last segment
      expect(key).toBe('opencode-v2-storage-github-fro-bot-.github-main-Linux-38026680860-1-fro-bot-remediate')
    })

    it('gives two jobs in the same run and attempt distinct save keys (the Remediate/Observe collision)', () => {
      // #given two needs:-chained jobs of one run, same attempt
      // #when each builds its save key
      const remediate = buildSaveCacheKey(components, runId, 1, 'fro-bot-remediate')
      const observe = buildSaveCacheKey(components, runId, 1, 'fro-bot-observe')

      // #then they differ, so Observe's save can never be blocked by Remediate's reservation
      expect(remediate).not.toBe(observe)
    })

    it('re-run of the same job (attempt 2): distinct key from attempt 1, so the re-run can save', () => {
      // #given the same job in attempt 1 and its re-run attempt 2
      const attempt1 = buildSaveCacheKey(components, runId, 1, 'fro-bot-observe')
      const attempt2 = buildSaveCacheKey(components, runId, 2, 'fro-bot-observe')

      // #then distinct (attempt 2 does not hit attempt 1's reservation) and same job suffix
      expect(attempt2).not.toBe(attempt1)
      expect(attempt1).toBe('opencode-v2-storage-github-fro-bot-.github-main-Linux-38026680860-1-fro-bot-observe')
      expect(attempt2).toBe('opencode-v2-storage-github-fro-bot-.github-main-Linux-38026680860-2-fro-bot-observe')
    })

    it('restore prefixes match new identity-qualified keys AND old keys without an identity suffix', () => {
      // #given a new-format key, and an old-format key written before the identity suffix existed
      const newKey = buildSaveCacheKey(components, runId, 2, 'fro-bot-observe')
      const oldKey = 'opencode-v2-storage-github-fro-bot-.github-main-Linux-38026680860-1'
      const [refScoped, repoScoped] = buildRestoreKeys(components)

      // #then both restore-key prefixes match both formats
      for (const key of [newKey, oldKey]) {
        expect(key.startsWith(refScoped as string)).toBe(true)
        expect(key.startsWith(repoScoped as string)).toBe(true)
      }
    })
  })
})

describe('V2 cache keys', () => {
  const components: CacheKeyComponents = {
    agentIdentity: 'github',
    repo: 'owner/repo',
    ref: 'main',
    os: 'Linux',
  }

  it('builds the primary key under the opencode-v2-storage prefix', () => {
    // #given standard components #when building the primary key
    const key = buildPrimaryCacheKey(components)

    // #then it uses the V2 prefix
    expect(key).toBe('opencode-v2-storage-github-owner-repo-main-Linux')
  })

  it('builds branch-scoped then repo-scoped restore keys', () => {
    // #given standard components #when building the restore keys
    const keys = buildRestoreKeys(components)

    // #then the narrower branch prefix comes first
    expect(keys).toEqual(['opencode-v2-storage-github-owner-repo-main-', 'opencode-v2-storage-github-owner-repo-'])
  })

  it('builds the save key with run, attempt and identity suffixes', () => {
    // #given a run, an attempt and a job identity #when building the save key
    const key = buildSaveCacheKey(components, 42, 2, 'fro-bot-observe')

    // #then it is the primary key plus the run, attempt and identity suffixes
    expect(key).toBe('opencode-v2-storage-github-owner-repo-main-Linux-42-2-fro-bot-observe')
    expect(buildSaveCacheKey(components, 42, 2, null)).toBe('opencode-v2-storage-github-owner-repo-main-Linux-42-2')
  })

  it('builds no key or restore prefix that matches a V1 entry', () => {
    // #given a V1 cache entry saved by an older run
    const v1Entry = 'opencode-storage-github-owner-repo-main-Linux-42-1'

    // #when building every key and prefix a V2 run uses
    const keys = [
      buildPrimaryCacheKey(components),
      buildSaveCacheKey(components, 42, 1, null),
      ...buildRestoreKeys(components),
      ...buildRestoreTiers(components).map(tier => tier.key),
    ]

    // #then none of them is a prefix of the V1 entry, and none starts with the V1 prefix
    for (const key of keys) {
      expect(v1Entry.startsWith(key)).toBe(false)
      expect(key.startsWith('opencode-storage-')).toBe(false)
    }
  })
})

describe('buildRestoreTiers', () => {
  const components: CacheKeyComponents = {
    agentIdentity: 'github',
    repo: 'owner/repo',
    ref: 'main',
    os: 'Linux',
  }

  it('orders the tiers as V2 branch, then V2 repo, with no V1 tier', () => {
    // #given a run #when building the tiers
    const tiers = buildRestoreTiers(components)

    // #then branch comes before repo and only the V2 prefix is asked for
    expect(tiers).toEqual([
      {scope: 'branch', key: 'opencode-v2-storage-github-owner-repo-main-'},
      {scope: 'repo', key: 'opencode-v2-storage-github-owner-repo-'},
    ])
  })
})

describe('classifyRestoreHit', () => {
  const components: CacheKeyComponents = {
    agentIdentity: 'github',
    repo: 'owner/repo',
    ref: 'main',
    os: 'Linux',
  }

  it('maps an object-store hit to repo scope', () => {
    // #given an object-store hit #when classifying #then the store is carried through at repo scope
    expect(classifyRestoreHit(components, {store: 'object-store'})).toEqual({store: 'object-store', scope: 'repo'})
  })

  it.each([
    ['opencode-v2-storage-github-owner-repo-main-Linux', 'exact'],
    ['opencode-v2-storage-github-owner-repo-main-Linux-42-1', 'branch'],
    ['opencode-v2-storage-github-owner-repo-develop-Linux-42-1', 'repo'],
  ] as const)('maps the cache key %s to %s scope', (key, scope) => {
    // #given a restored cache key #when classifying
    // #then the scope follows from the prefix that matched
    expect(classifyRestoreHit(components, {store: 'cache', key})).toEqual({store: 'cache', scope})
  })

  it.each([
    'something-else-entirely',
    'opencode-storage-github-owner-repo-main-Linux',
    'opencode-storage-github-owner-repo-main-Linux-42-1',
  ])('returns null for the cache key %s, which matches no restore prefix', key => {
    // #given a key outside the V2 prefix, including a V1 entry #when classifying #then it is unrecognised
    expect(classifyRestoreHit(components, {store: 'cache', key})).toBeNull()
  })
})
