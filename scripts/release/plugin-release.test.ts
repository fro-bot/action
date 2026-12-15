/* eslint-disable no-template-curly-in-string -- the literal ${{ }} and ${VAR} text in the workflow is the value under test */
import {execFileSync} from 'node:child_process'
import {mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {describe, expect, it} from 'vitest'
import {parse} from 'yaml'

import {
  buildChangelog,
  checkNpmFloor,
  checkVersionIsNewer,
  compareVersions,
  generateChangelog,
  highestPluginTag,
  parsePublishedVersions,
  PLUGIN_BOOTSTRAP_SHA,
  previousPluginTag,
  verifyAncestry,
  verifyVersion,
} from './plugin-release.js'
import {filterHarnessTags} from './preview.js'

const REPO = 'fro-bot/agent'

function initRepo(): {readonly dir: string; readonly run: (...args: string[]) => string} {
  const dir = mkdtempSync(join(tmpdir(), 'plugin-release-'))
  const run = (...args: string[]): string =>
    execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      env: {...process.env, HOME: dir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null'},
    })
  run('init', '-q', '-b', 'main')
  run('config', 'user.email', 't@example.com')
  run('config', 'user.name', 't')
  run('config', 'commit.gpgsign', 'false')
  return {dir, run}
}

type Run = (...args: string[]) => string

/** Commits one file (creating directories) with `message` and returns the new commit's SHA. */
function commitFile(dir: string, run: Run, file: string, message: string): string {
  mkdirSync(join(dir, file, '..'), {recursive: true})
  writeFileSync(join(dir, file), `${message}\n`)
  run('add', '.')
  run('commit', '-q', '-m', message)
  return run('rev-parse', 'HEAD').trim()
}

describe('compareVersions', () => {
  it.each([
    ['0.3.20', '0.3.19', 1],
    ['0.3.19', '0.3.20', -1],
    ['0.10.0', '0.9.9', 1],
    ['0.3.19', '0.3.19', 0],
  ])('orders %s against %s as %i', (a, b, expected) => {
    // #when
    const result = compareVersions(a, b)

    // #then
    expect(result).toBe(expected)
  })

  it('returns null for a non-version and for a prerelease', () => {
    expect(compareVersions('latest', '0.3.19')).toBeNull()
    expect(compareVersions('0.3.20-rc.1', '0.3.19')).toBeNull()
  })
})

describe('highestPluginTag', () => {
  it('picks the highest plugin tag by semver, not by string order', () => {
    // #given
    const tags = ['opencode-plugin-v0.3.9', 'opencode-plugin-v0.3.20', 'opencode-plugin-v0.3.19']

    // #then
    expect(highestPluginTag(tags)).toBe('opencode-plugin-v0.3.20')
  })

  it('ignores Action tags and look-alike tags', () => {
    // #given
    const tags = ['v0.200.0', '0.9.9', '0.9.9+opencode-plugin', 'v0.9.9-opencode-plugin', 'opencode-plugin-v0.3.1']

    // #then
    expect(highestPluginTag(tags)).toBe('opencode-plugin-v0.3.1')
  })

  it('returns null when there is no plugin tag', () => {
    expect(highestPluginTag(['v0.1.0'])).toBeNull()
  })
})

describe('checkVersionIsNewer', () => {
  const tags = ['opencode-plugin-v0.3.20', 'opencode-plugin-v0.3.19', 'v0.200.0']

  it('passes with no prior plugin tag', () => {
    expect(checkVersionIsNewer('0.3.20', ['v0.200.0'])).toEqual({ok: true})
  })

  it('passes a higher version', () => {
    expect(checkVersionIsNewer('0.3.21', tags)).toEqual({ok: true})
  })

  it('fails the same version', () => {
    // #when
    const result = checkVersionIsNewer('0.3.20', tags)

    // #then
    expect(result).toEqual({
      ok: false,
      error: '0.3.20 is not greater than the latest plugin release (opencode-plugin-v0.3.20)',
    })
  })

  it('fails a lower version, even when a higher Action tag exists', () => {
    expect(checkVersionIsNewer('0.3.18', tags).ok).toBe(false)
  })

  it('rejects a prerelease with a message that says so', () => {
    expect(checkVersionIsNewer('0.3.21-rc.1', tags)).toEqual({
      ok: false,
      error: "'0.3.21-rc.1' is not a stable MAJOR.MINOR.PATCH version (prereleases are not supported)",
    })
  })

  it('fails a value that is not a version', () => {
    expect(checkVersionIsNewer('v0.3.21', tags).ok).toBe(false)
  })

  describe('an equal version (a rerun)', () => {
    const built = (tagSha: string | null) => ({sha: 'built', tagSha: () => tagSha})

    it('passes when the existing tag already points at the commit being built', () => {
      expect(checkVersionIsNewer('0.3.20', tags, built('built'))).toEqual({ok: true})
    })

    it('fails when the existing tag points at a different commit', () => {
      expect(checkVersionIsNewer('0.3.20', tags, built('other')).ok).toBe(false)
    })

    it('fails when the tag cannot be resolved', () => {
      expect(checkVersionIsNewer('0.3.20', tags, built(null)).ok).toBe(false)
    })

    it('still fails a lower version at the same commit', () => {
      expect(checkVersionIsNewer('0.3.19', tags, built('built')).ok).toBe(false)
    })
  })
})

describe('strict SemVer', () => {
  const tags = ['opencode-plugin-v0.3.19']

  it.each([
    '0.3.20-rc.1',
    '0.3.20-0',
    '0.3.20-rc..1',
    '0.3.20-',
    '00.3.20',
    '0.03.20',
    '0.3.020',
    '0.3',
    '0.3.20+build',
  ])('rejects %s before any tag comparison', version => {
    expect(checkVersionIsNewer(version, tags).ok).toBe(false)
    expect(checkVersionIsNewer(version, []).ok).toBe(false)
    expect(checkNpmFloor(version, []).ok).toBe(false)
  })

  it.each(['0.3.20', '0.4.0', '10.0.0'])('accepts %s', version => {
    expect(checkVersionIsNewer(version, tags)).toEqual({ok: true})
  })

  it('ignores tags whose version is not a stable strict version', () => {
    expect(
      highestPluginTag([
        'opencode-plugin-v00.9.9',
        'opencode-plugin-v0.9.9-rc..1',
        'opencode-plugin-v0.9.9-rc.1',
        'opencode-plugin-v0.3.1',
      ]),
    ).toBe('opencode-plugin-v0.3.1')
  })

  it('retries only against the exact tag name for the version', () => {
    // #given a tag at the built commit whose name is a different spelling of the same rank
    const built = {sha: 'built', tagSha: () => 'built'}

    // #then only opencode-plugin-v<version> itself counts as the same release
    expect(checkVersionIsNewer('0.3.20', ['opencode-plugin-v0.3.20'], built)).toEqual({ok: true})
    expect(checkVersionIsNewer('0.3.20', ['opencode-plugin-v0.3.21'], built).ok).toBe(false)
    expect(checkVersionIsNewer('0.3.21', ['opencode-plugin-v0.3.20'], built)).toEqual({ok: true})
  })
})

describe('checkNpmFloor', () => {
  it('fails a version lower than the highest published one', () => {
    expect(checkNpmFloor('0.3.18', ['0.3.17', '0.3.20'])).toEqual({
      ok: false,
      error: '0.3.18 is not greater than the highest version on npm (0.3.20)',
    })
  })

  it('compares by SemVer precedence, not string order', () => {
    expect(checkNpmFloor('0.3.9', ['0.3.10']).ok).toBe(false)
    expect(checkNpmFloor('0.3.20', ['0.3.20-rc.1', 'not a version'])).toEqual({ok: true})
  })

  it('passes an already-published version so the shasum-verified retry path runs', () => {
    expect(checkNpmFloor('0.3.19', ['0.3.19', '0.3.20'])).toEqual({ok: true})
  })

  it('passes a higher version', () => {
    expect(checkNpmFloor('0.3.21', ['0.3.19', '0.3.20'])).toEqual({ok: true})
  })

  it('passes when nothing is published', () => {
    expect(checkNpmFloor('0.0.1', [])).toEqual({ok: true})
  })

  it('fails closed when the lookup failed', () => {
    expect(checkNpmFloor('0.3.21', null).ok).toBe(false)
  })
})

describe('parsePublishedVersions', () => {
  it('reads a list, a single version and a missing package', () => {
    expect(parsePublishedVersions('["0.3.18","0.3.19"]')).toEqual(['0.3.18', '0.3.19'])
    expect(parsePublishedVersions('"0.0.1"')).toEqual(['0.0.1'])
    expect(parsePublishedVersions('{"error":{"code":"E404","summary":"Not found"}}')).toEqual([])
  })

  it.each(['', 'not json', '{"error":{"code":"E401"}}', '[1,2]', 'null', '{}'])('returns null for %j', output => {
    expect(parsePublishedVersions(output)).toBeNull()
  })
})

describe('previousPluginTag', () => {
  const tags = ['opencode-plugin-v0.3.18', 'opencode-plugin-v0.3.19', 'opencode-plugin-v0.3.20', 'v9.0.0']

  it('skips the version being released, so a rerun still has a previous release', () => {
    expect(previousPluginTag(tags, '0.3.20')).toBe('opencode-plugin-v0.3.19')
  })

  it('is the highest tag for a new version', () => {
    expect(previousPluginTag(tags, '0.3.21')).toBe('opencode-plugin-v0.3.20')
  })

  it('is null when nothing is lower', () => {
    expect(previousPluginTag(tags, '0.3.18')).toBeNull()
  })
})

describe('buildChangelog', () => {
  const commit = (sha: string, message: string) => ({sha, message})

  it('groups conventional commits and links PRs as /pull/<n>', () => {
    // #given
    const commits = [
      commit('a'.repeat(40), 'feat(opencode-plugin): share one exporter (#2601)'),
      commit('b'.repeat(40), 'fix(opencode-plugin): retry busy discovery (#2585)\n\nBody text.'),
      commit('c'.repeat(40), 'fix(tracing): send the brief as input (#2562)'),
    ]

    // #when
    const body = buildChangelog(commits, REPO, 'opencode-plugin-v0.3.19')

    // #then
    expect(body).toContain('### Features\n\n* share one exporter ([#2601](https://github.com/fro-bot/agent/pull/2601))')
    expect(body).toContain('### Bug fixes')
    expect(body).toContain('* retry busy discovery ([#2585](https://github.com/fro-bot/agent/pull/2585))')
    // a scope other than the package name is kept
    expect(body).toContain(
      '* **tracing:** send the brief as input ([#2562](https://github.com/fro-bot/agent/pull/2562))',
    )
    expect(body).toContain('since opencode-plugin-v0.3.19.')
  })

  it('links the commit when the subject has no PR number', () => {
    // #given
    const sha = 'd'.repeat(40)

    // #when
    const body = buildChangelog([commit(sha, 'fix: direct push')], REPO, 'x')

    // #then
    expect(body).toContain(`* direct push ([ddddddd](https://github.com/fro-bot/agent/commit/${sha}))`)
  })

  it('lists a breaking change under its own heading and its type', () => {
    // #given
    const commits = [
      commit('a'.repeat(40), 'feat(opencode-plugin)!: rename the setting (#1)'),
      commit('b'.repeat(40), 'fix: other\n\nBREAKING CHANGE: behavior moved (#2)'),
    ]

    // #when
    const body = buildChangelog(commits, REPO, 'x')

    // #then
    expect(body.indexOf('### Breaking changes')).toBeLessThan(body.indexOf('### Features'))
    expect(body.match(/rename the setting/g)).toHaveLength(2)
  })

  it('lists a footer-only BREAKING CHANGE under the breaking-changes heading', () => {
    // #given a commit whose header has no `!` and whose only marker is the footer
    const commits = [
      commit('a'.repeat(40), 'fix(opencode-plugin): rename the setting (#7)\n\nBREAKING CHANGE: it moved'),
    ]

    // #when
    const body = buildChangelog(commits, REPO, 'x')

    // #then the entry sits between the breaking heading and the next heading
    const breaking = body.slice(body.indexOf('### Breaking changes'), body.indexOf('### Bug fixes'))
    expect(breaking).toContain('rename the setting ([#7]')
  })

  it('leaves out non-conventional commits and types without a section', () => {
    // #given
    const commits = [
      commit('a'.repeat(40), 'Merge branch main'),
      commit('b'.repeat(40), 'chore(dev): update dependency x (#3)'),
      commit('c'.repeat(40), 'test(opencode-plugin): pin a thing (#4)'),
    ]

    // #when
    const body = buildChangelog(commits, REPO, 'x')

    // #then
    expect(body).toContain('No user-facing changes.')
    expect(body).not.toContain('pull/')
  })

  it('names the plugin path scope in the range line', () => {
    expect(buildChangelog([], REPO, 'x')).toContain('`packages/opencode-plugin/`')
  })
})

/** A repo with a tagged previous plugin release, then an Action-only commit, a plugin feature and a footer-only breaking fix. */
function releaseHistory() {
  const {dir, run} = initRepo()
  const root = commitFile(dir, run, 'base.txt', 'chore: base')
  const old = commitFile(dir, run, 'packages/opencode-plugin/old.txt', 'feat(opencode-plugin): old feature (#1)')
  run('tag', 'opencode-plugin-v0.3.19')
  const action = commitFile(dir, run, 'src/action.txt', 'feat: action only (#10)')
  const feature = commitFile(dir, run, 'packages/opencode-plugin/new.txt', 'feat(opencode-plugin): new feature (#11)')
  const breaking = commitFile(
    dir,
    run,
    'packages/opencode-plugin/breaking.txt',
    'fix(opencode-plugin): rename the setting (#12)\n\nBREAKING CHANGE: the setting moved',
  )
  return {dir, run, root, old, action, feature, breaking}
}

describe('generateChangelog (real git)', () => {
  it('lists plugin commits since the previous plugin tag and nothing else', () => {
    // #given
    const {dir, breaking} = releaseHistory()
    try {
      // #when the production helper runs against the temp repo
      const body = generateChangelog({repo: REPO, version: '0.3.20', sha: breaking, cwd: dir})

      // #then plugin commits after the tag are in, the earlier plugin commit and the Action-only commit are not
      expect(body).toContain('new feature ([#11](https://github.com/fro-bot/agent/pull/11))')
      expect(body).toContain('rename the setting ([#12]')
      expect(body).not.toContain('old feature')
      expect(body).not.toContain('/pull/1)')
      expect(body).not.toContain('action only')
      expect(body).toContain('since opencode-plugin-v0.3.19.')
    } finally {
      rmSync(dir, {recursive: true, force: true})
    }
  })

  it('puts a footer-only BREAKING CHANGE commit under the breaking-changes heading', () => {
    // #given
    const {dir, breaking} = releaseHistory()
    try {
      // #when
      const body = generateChangelog({repo: REPO, version: '0.3.20', sha: breaking, cwd: dir})

      // #then
      const section = body.slice(body.indexOf('### Breaking changes'), body.indexOf('### Features'))
      expect(body).toContain('### Breaking changes')
      expect(section).toContain('rename the setting ([#12]')
    } finally {
      rmSync(dir, {recursive: true, force: true})
    }
  })

  it('keeps the same range when the version is already tagged (a rerun)', () => {
    // #given the release being rerun is tagged on the built commit
    const {dir, run, breaking} = releaseHistory()
    try {
      run('tag', 'opencode-plugin-v0.3.20')

      // #when
      const body = generateChangelog({repo: REPO, version: '0.3.20', sha: breaking, cwd: dir})

      // #then the range still starts at the previous release, not at the tag being rerun
      expect(body).toContain('since opencode-plugin-v0.3.19.')
      expect(body).toContain('new feature')
    } finally {
      rmSync(dir, {recursive: true, force: true})
    }
  })

  it('starts at the bootstrap commit when no plugin tag exists', () => {
    // #given no plugin tag; the bootstrap commit is the old plugin commit
    const {dir, run, breaking, old} = releaseHistory()
    try {
      run('tag', '-d', 'opencode-plugin-v0.3.19')

      // #when
      const body = generateChangelog({repo: REPO, version: '0.3.20', sha: breaking, cwd: dir, bootstrapSha: old})

      // #then the range starts after the bootstrap commit
      expect(body).toContain(`since the 0.3.19 publish (${old.slice(0, 7)}).`)
      expect(body).toContain('new feature')
      expect(body).not.toContain('old feature')
    } finally {
      rmSync(dir, {recursive: true, force: true})
    }
  })
})

describe('verifyVersion (real git)', () => {
  it('lets a rerun through only when the version tag is on the built commit', () => {
    // #given 0.3.20 is tagged on `feature`
    const {dir, run, feature, breaking} = releaseHistory()
    try {
      run('tag', 'opencode-plugin-v0.3.20', feature)

      // #then the same version passes at the tagged commit and fails at any other
      expect(verifyVersion({version: '0.3.20', sha: feature, cwd: dir})).toEqual({ok: true})
      expect(verifyVersion({version: '0.3.20', sha: breaking, cwd: dir}).ok).toBe(false)
      // #and a lower version fails even at the tagged commit; a higher one passes
      expect(verifyVersion({version: '0.3.19', sha: feature, cwd: dir}).ok).toBe(false)
      expect(verifyVersion({version: '0.3.21', sha: breaking, cwd: dir})).toEqual({ok: true})
    } finally {
      rmSync(dir, {recursive: true, force: true})
    }
  })

  it('resolves an annotated tag to its commit', () => {
    // #given
    const {dir, run, feature} = releaseHistory()
    try {
      run('tag', '-a', '-m', 'release', 'opencode-plugin-v0.3.20', feature)

      // #then
      expect(verifyVersion({version: '0.3.20', sha: feature, cwd: dir})).toEqual({ok: true})
    } finally {
      rmSync(dir, {recursive: true, force: true})
    }
  })
})

describe('verifyAncestry (real git)', () => {
  it('passes when the previous release is an ancestor of the built commit', () => {
    // #given
    const {dir, breaking} = releaseHistory()
    try {
      // #then
      expect(verifyAncestry({version: '0.3.20', sha: breaking, cwd: dir})).toEqual({ok: true})
    } finally {
      rmSync(dir, {recursive: true, force: true})
    }
  })

  it('fails a build from a ref that does not contain the previous release', () => {
    // #given a stale branch cut before 0.3.19 was tagged
    const {dir, run, root} = releaseHistory()
    try {
      run('checkout', '-q', '-b', 'stale', root)
      const stale = commitFile(dir, run, 'packages/opencode-plugin/stale.txt', 'fix(opencode-plugin): stale (#99)')

      // #when
      const result = verifyAncestry({version: '0.3.20', sha: stale, cwd: dir})

      // #then
      expect(JSON.stringify(result)).toContain('opencode-plugin-v0.3.19 is not an ancestor')
      expect(result.ok).toBe(false)
    } finally {
      rmSync(dir, {recursive: true, force: true})
    }
  })

  it('still compares against the previous release when the version is already tagged (a rerun)', () => {
    // #given
    const {dir, run, breaking, root} = releaseHistory()
    try {
      run('tag', 'opencode-plugin-v0.3.20', breaking)
      run('checkout', '-q', '-b', 'stale', root)
      const stale = commitFile(dir, run, 'packages/opencode-plugin/stale.txt', 'fix(opencode-plugin): stale (#99)')

      // #then
      expect(verifyAncestry({version: '0.3.20', sha: breaking, cwd: dir})).toEqual({ok: true})
      expect(verifyAncestry({version: '0.3.20', sha: stale, cwd: dir}).ok).toBe(false)
    } finally {
      rmSync(dir, {recursive: true, force: true})
    }
  })

  it('uses the bootstrap commit when no plugin tag exists', () => {
    // #given no plugin tag, a bootstrap commit, and a branch cut before it
    const {dir, run, root, old, breaking} = releaseHistory()
    try {
      run('tag', '-d', 'opencode-plugin-v0.3.19')
      run('checkout', '-q', '-b', 'stale', root)
      const stale = commitFile(dir, run, 'packages/opencode-plugin/stale.txt', 'fix(opencode-plugin): stale (#99)')

      // #then
      expect(verifyAncestry({version: '0.3.20', sha: breaking, cwd: dir, bootstrapSha: old})).toEqual({ok: true})
      expect(verifyAncestry({version: '0.3.20', sha: stale, cwd: dir, bootstrapSha: old}).ok).toBe(false)
    } finally {
      rmSync(dir, {recursive: true, force: true})
    }
  })
})

describe('the plugin tag stays out of the Action release machinery', () => {
  it('is not matched by the v* glob the Action release tooling lists tags with', () => {
    // #given a repo with Action and plugin tags
    const {dir, run} = initRepo()
    try {
      run('commit', '-q', '--allow-empty', '-m', 'chore: base')
      for (const tag of ['v0.200.0', 'opencode-plugin-v0.3.20', 'opencode-plugin-v9.9.9']) run('tag', tag)

      // #when
      const listed = run('tag', '--list', 'v*', '--sort=-version:refname').split('\n').filter(Boolean)

      // #then the glob and the harness filter both leave only the Action tag
      expect(filterHarnessTags(listed)).toEqual(['v0.200.0'])
    } finally {
      rmSync(dir, {recursive: true, force: true})
    }
  })

  it('is the only glob any workflow lists tags with', () => {
    // #given every workflow file
    const dir = '.github/workflows'
    const globs = readdirSync(dir)
      .filter(name => name.endsWith('.yaml'))
      .flatMap(name => [...readFileSync(join(dir, name), 'utf8').matchAll(/tag --list '([^']*)'/g)].map(m => m[1]))

    // #then a broader glob (`*`, `*0.3*`) would pick up plugin tags as Action releases
    expect(globs.length).toBeGreaterThan(0)
    expect(new Set(globs)).toEqual(new Set(['v*']))
  })
})

describe('opencode-plugin-release workflow shape', () => {
  interface Job {
    readonly needs?: string | readonly string[]
    readonly if?: string
    readonly permissions?: Record<string, string>
    readonly steps: readonly {
      readonly id?: string
      readonly if?: string
      readonly name?: string
      readonly run?: string
      readonly env?: Record<string, string>
    }[]
  }
  const workflow = parse(readFileSync('.github/workflows/opencode-plugin-release.yaml', 'utf8')) as {
    readonly concurrency: {readonly group: string; readonly 'cancel-in-progress': boolean}
    readonly permissions: Record<string, string>
    readonly jobs: Record<string, Job>
  }
  const job = (name: string): Job => {
    const found = workflow.jobs[name]
    if (found === undefined) throw new Error(`${name} job not found`)
    return found
  }

  it('grants id-token to publish only and write scopes to the release jobs only', () => {
    // #then
    expect(workflow.permissions).toEqual({contents: 'read'})
    const withIdToken = Object.keys(workflow.jobs).filter(name => job(name).permissions?.['id-token'] === 'write')
    expect(withIdToken).toEqual(['publish'])
    expect(job('github-release').permissions).toEqual({contents: 'write'})
    expect(job('narrate').permissions).toEqual({actions: 'write', contents: 'read'})
    expect(job('verify').permissions).toEqual({contents: 'read'})
  })

  it('creates a not-latest release on the built commit, only after a real publish', () => {
    // #given
    const release = job('github-release')
    const script = release.steps.map(step => step.run ?? '').join('\n')

    // #then
    expect(release.needs).toEqual(['verify', 'publish'])
    expect(release.if).toContain("needs.publish.result == 'success'")
    expect(script).toContain('opencode-plugin-v${VERSION}')
    expect(script).toContain('--latest=false')
    expect(script).toContain('--target "${SHA}"')

    expect(script).toContain('gh release view')
  })

  it('accepts stable versions only and publishes only to latest', () => {
    // #given
    const text = readFileSync('.github/workflows/opencode-plugin-release.yaml', 'utf8')
    const resolve = job('verify').steps.find(step => step.name === 'Resolve version')?.run ?? ''
    const publish = job('publish').steps.find(step => step.name === 'Publish to npm (trusted publishing)')?.run ?? ''

    // #then a prerelease is rejected up front, with no `next` tag and no GitHub prerelease flag anywhere
    expect(resolve).toContain(String.raw`grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$'`)
    expect(resolve).toContain('prereleases are not supported')
    expect(publish).toContain('--tag latest')
    expect(text).not.toContain('DIST_TAG')
    expect(text).not.toMatch(/--tag "?\$?\{?next|"next"|--prerelease|PRERELEASE/)
  })

  it('never marks the release as latest', () => {
    // #given
    const script = job('github-release')
      .steps.map(step => step.run ?? '')
      .join('\n')

    // #then
    expect(script).toContain('--latest=false')
  })

  it('fails on a draft left by an interrupted run instead of treating it as released', () => {
    // #given
    const script = job('github-release')
      .steps.map(step => step.run ?? '')
      .join('\n')

    // #then
    expect(script).toContain('--json isDraft')
    expect(script).toMatch(/if \[ "\$\{IS_DRAFT\}" = "true" \]; then[\s\S]*?still a draft[\s\S]*?exit 1/)
    // the "already released" skip comes after the draft check
    expect(script.indexOf('still a draft')).toBeLessThan(script.indexOf('Already released'))
    expect(script).toContain('is still a draft from an interrupted run: delete the draft and re-run')
    expect(script).not.toContain('publish or delete')
  })

  it('checks the npm floor in verify, which holds no id-token', () => {
    // #given
    const verify = job('verify')
    const names = verify.steps.map(step => step.name ?? '')

    // #then
    expect(verify.steps.find(step => step.name === 'Check the version is above every version on npm')?.run).toContain(
      'check-npm "${VERSION}"',
    )
    expect(names.indexOf('Check the version is above every version on npm')).toBeLessThan(names.indexOf('Pack'))
    expect(job('verify').permissions).toEqual({contents: 'read'})
  })

  it('hands the PAT and model to the narration dispatch, and to nothing else', () => {
    // #given
    const narrate = job('narrate')
    const dispatch = narrate.steps.find(step => step.name === 'Dispatch release-notes narration')

    // #then
    expect(dispatch?.env?.RELEASE_NOTES_DISPATCH_TOKEN).toBe('${{ secrets.FRO_BOT_PAT }}')
    expect(dispatch?.env?.RELEASE_NOTES_MODEL).toBe('${{ vars.RELEASE_NOTES_MODEL }}')
    expect(dispatch?.run).toContain('dispatch-release-notes.ts "opencode-plugin-v${VERSION}"')
    const holders = Object.keys(workflow.jobs).filter(name => JSON.stringify(job(name)).includes('FRO_BOT_PAT'))
    expect(holders).toEqual(['narrate'])
  })

  it('checks the version in verify, before anything is built', () => {
    // #given
    const steps = job('verify').steps.map(step => step.name ?? '')

    // #then
    const check = steps.indexOf('Check the version is newer than the last plugin release')
    expect(check).toBeGreaterThan(-1)
    expect(check).toBeLessThan(steps.indexOf('Build'))
  })

  it('passes the built commit to the version and ancestry checks, both before packing', () => {
    // #given
    const steps = job('verify').steps
    const names = steps.map(step => step.name ?? '')
    const run = (name: string): string => steps.find(step => step.name === name)?.run ?? ''

    // #then
    expect(run('Check the version is newer than the last plugin release')).toContain(
      'check-version "${VERSION}" "${SHA}"',
    )
    expect(run('Check the previous release is an ancestor of this commit')).toContain(
      'check-ancestor "${VERSION}" "${SHA}"',
    )
    expect(names.indexOf('Check the previous release is an ancestor of this commit')).toBeLessThan(
      names.indexOf('Pack'),
    )
    expect(run('Generate release notes')).toContain('changelog "${VERSION}" "${SHA}"')
  })

  it('uses one repo-wide concurrency group that does not depend on the ref', () => {
    // #then
    expect(workflow.concurrency.group).toBe('opencode-plugin-release')
    expect(workflow.concurrency['cancel-in-progress']).toBe(false)
  })

  it('refuses an existing npm version whose published build differs from the packed tarball', () => {
    // #given the publish step
    const script = job('publish').steps.find(step => step.name === 'Publish to npm (trusted publishing)')?.run ?? ''

    // #then it compares the registry shasum with the sha1 of the tarball, and stops the job on a mismatch
    expect(script).toContain('npm view "@fro.bot/opencode-plugin@${VERSION}" dist.shasum')
    expect(script).toContain('sha1sum "./dist-tarball/${TARBALL}"')
    expect(script).toMatch(/if \[ "\$\{PUBLISHED\}" != "\$\{PACKED\}" \]; then[\s\S]*?exit 1/)
    // #and github-release cannot run unless publish succeeded
    expect(job('github-release').needs).toContain('publish')
  })

  it('rechecks that npm latest is not newer, after the already-published retry path and before npm publish', () => {
    // #given the publish step
    const script = job('publish').steps.find(step => step.name === 'Publish to npm (trusted publishing)')?.run ?? ''

    // #then a stable version is compared with dist-tags.latest using plain bash, only after the retry branch exits
    expect(script).toContain('npm view @fro.bot/opencode-plugin dist-tags.latest')
    expect(script).toContain('sort -V | tail -1)" != "${VERSION}"')
    expect(script).toContain('would move latest backwards')
    expect(script.indexOf('Already published')).toBeLessThan(script.indexOf('dist-tags.latest'))
    expect(script.indexOf('dist-tags.latest')).toBeLessThan(script.indexOf('npm publish'))
    // #and it fails closed: no `|| true`, and an empty result is an error
    expect(script).not.toContain('|| true')
    expect(script).toMatch(/LATEST="\$\(npm view [^\n]*dist-tags\.latest[^\n]*\)" \|\| LATEST=""/)
    expect(script).toMatch(/if \[ -z "\$\{LATEST\}" \]; then[\s\S]*?::error::[\s\S]*?exit 1/)
    // #and the publish job runs no repo code
    expect(job('publish').steps.some(step => (step.run ?? '').includes('scripts/release/'))).toBe(false)
  })

  it('refuses a re-run of publish after the already-published branch and before the latest recheck and npm publish', () => {
    // #given the publish step
    const step = job('publish').steps.find(step => step.name === 'Publish to npm (trusted publishing)')
    const script = step?.run ?? ''

    // #then the attempt number arrives through env, never expanded into the script
    expect(step?.env?.RUN_ATTEMPT).toBe('${{ github.run_attempt }}')
    expect(script).not.toContain('github.run_attempt')
    expect(script).toMatch(
      /if \[ "\$\{RUN_ATTEMPT\}" -gt 1 \]; then[\s\S]*?::error::re-running publish is not supported[\s\S]*?exit 1/,
    )
    // #and an already-published version with the same build still exits 0 first, so that retry keeps working
    const guard = script.indexOf('"${RUN_ATTEMPT}" -gt 1')
    expect(script.indexOf('Already published')).toBeLessThan(guard)
    expect(guard).toBeLessThan(script.indexOf('dist-tags.latest'))
    expect(guard).toBeLessThan(script.indexOf('npm publish'))
  })

  it('narrates a rerun whose release exists, unless the body is already narrated', () => {
    // #given
    const narrate = job('narrate')
    const dispatch = narrate.steps.find(step => step.name === 'Dispatch release-notes narration')

    // #then
    expect(narrate.if).toContain("needs.github-release.result == 'success'")
    expect(narrate.steps.find(step => step.id === 'narrated')?.run).toContain('narration-applied')
    expect(dispatch?.if).toContain("steps.narrated.outputs.applied != 'true'")
  })
})

describe('bootstrap', () => {
  it('pins a full commit SHA', () => {
    expect(PLUGIN_BOOTSTRAP_SHA).toMatch(/^[0-9a-f]{40}$/)
  })
})
