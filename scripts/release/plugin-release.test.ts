/* eslint-disable no-template-curly-in-string -- the literal ${{ }} and ${VAR} text in the workflow is the value under test */
import {execFileSync} from 'node:child_process'
import {mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {describe, expect, it} from 'vitest'
import {parse} from 'yaml'

import {
  buildChangelog,
  checkVersionIsNewer,
  compareVersions,
  highestPluginTag,
  PLUGIN_BOOTSTRAP_SHA,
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

describe('compareVersions', () => {
  it.each([
    ['0.3.20', '0.3.19', 1],
    ['0.3.19', '0.3.20', -1],
    ['0.10.0', '0.9.9', 1],
    ['0.3.19', '0.3.19', 0],
    ['0.3.20', '0.3.20-rc.1', 1],
    ['0.3.20-rc.2', '0.3.20-rc.1', 1],
    ['0.3.20-rc.10', '0.3.20-rc.9', 1],
    ['0.3.20-rc', '0.3.20-rc.1', -1],
    ['0.3.20-alpha', '0.3.20-beta', -1],
  ])('orders %s against %s as %i', (a, b, expected) => {
    // #when
    const result = compareVersions(a, b)

    // #then
    expect(result).toBe(expected)
  })

  it('returns null for a non-version', () => {
    expect(compareVersions('latest', '0.3.19')).toBeNull()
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

  it('fails a prerelease of the released version', () => {
    expect(checkVersionIsNewer('0.3.20-rc.1', tags).ok).toBe(false)
  })

  it('fails a value that is not a version', () => {
    expect(checkVersionIsNewer('v0.3.21', tags).ok).toBe(false)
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

describe('the changelog range is limited to the plugin path (real git)', () => {
  it('lists a commit that touches the plugin and not one that does not', () => {
    // #given a repo with one commit outside the plugin path and one under it
    const {dir, run} = initRepo()
    try {
      writeFileSync(join(dir, 'base.txt'), 'base')
      run('add', '.')
      run('commit', '-q', '-m', 'chore: base')
      const base = run('rev-parse', 'HEAD').trim()
      writeFileSync(join(dir, 'action.txt'), 'action')
      run('add', '.')
      run('commit', '-q', '-m', 'feat: action only (#10)')
      mkdirSync(join(dir, 'packages/opencode-plugin'), {recursive: true})
      writeFileSync(join(dir, 'packages/opencode-plugin/a.txt'), 'plugin')
      run('add', '.')
      run('commit', '-q', '-m', 'feat(opencode-plugin): plugin only (#11)')

      // #when the log is scoped the way listPluginCommits scopes it
      const subjects = run('log', '--format=%s', `${base}..HEAD`, '--', 'packages/opencode-plugin/')

      // #then
      expect(subjects.trim()).toBe('feat(opencode-plugin): plugin only (#11)')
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
    readonly steps: readonly {readonly name?: string; readonly run?: string; readonly env?: Record<string, string>}[]
  }
  const workflow = parse(readFileSync('.github/workflows/opencode-plugin-release.yaml', 'utf8')) as {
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
    expect(script).not.toContain('--prerelease')
    expect(script).toContain('gh release view')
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
})

describe('bootstrap', () => {
  it('pins a full commit SHA', () => {
    expect(PLUGIN_BOOTSTRAP_SHA).toMatch(/^[0-9a-f]{40}$/)
  })
})
