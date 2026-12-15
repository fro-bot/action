#!/usr/bin/env node

// Release helpers for @fro.bot/opencode-plugin, run by opencode-plugin-release.yaml:
//   check-version <version>                  fail unless <version> is greater than every opencode-plugin-v* tag
//   changelog <sha> <out-file>               write the release body: conventional commits under the plugin path
//
// This file uses .ts imports because it runs directly under Node's --experimental-strip-types. The test file uses
// .js because it runs under Vitest with bundler module resolution. Both are correct for their runtime.

import {execFileSync} from 'node:child_process'
import {writeFileSync} from 'node:fs'
import process from 'node:process'
import {fileURLToPath} from 'node:url'
import {BREAKING_CHANGE_PATTERN, parseConventionalCommit} from './preview.ts'
import {PLUGIN_PATH_SCOPE, PLUGIN_TAG_PREFIX} from './release-notes.ts'

// The commit the plugin build for 0.3.19 ran on (the opencode-plugin-release run that published it at
// 2026-12-13T02:56Z checked out this SHA, #2645). 0.3.19 shipped before the plugin had its own tags, so the first
// tagged release lists everything after it. This is the last plugin-touching commit before that publish; the pin
// bump that followed (#2649) is later than #2647, which 0.3.19 does not contain. Only used while no
// opencode-plugin-v* tag exists.
export const PLUGIN_BOOTSTRAP_SHA = '81eebcbc576eaf2739d9d0b0874c514793c62768'

const PLUGIN_TAG_PATTERN = new RegExp(String.raw`^${PLUGIN_TAG_PREFIX}(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$`)

// ---------------------------------------------------------------------------
// Versions
// ---------------------------------------------------------------------------

interface Semver {
  readonly core: readonly [number, number, number]
  readonly prerelease: readonly string[]
}

function parseSemver(version: string): Semver | null {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([a-z0-9.-]+))?$/i.exec(version)
  if (match == null) return null
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] === undefined ? [] : match[4].split('.'),
  }
}

function compareIdentifiers(a: string, b: string): number {
  const aNumeric = /^\d+$/.test(a)
  const bNumeric = /^\d+$/.test(b)
  if (aNumeric && bNumeric) return Math.sign(Number(a) - Number(b))
  if (aNumeric) return -1
  if (bNumeric) return 1
  return a === b ? 0 : a < b ? -1 : 1
}

/** SemVer 2.0.0 precedence. Returns a negative, zero or positive number; null when either side is not a version. */
export function compareVersions(a: string, b: string): number | null {
  const left = parseSemver(a)
  const right = parseSemver(b)
  if (left == null || right == null) return null

  for (let index = 0; index < 3; index += 1) {
    const diff = (left.core[index] ?? 0) - (right.core[index] ?? 0)
    if (diff !== 0) return Math.sign(diff)
  }
  // A version without a prerelease outranks the same core with one.
  if (left.prerelease.length === 0 || right.prerelease.length === 0) {
    return Math.sign(right.prerelease.length - left.prerelease.length)
  }
  const shared = Math.min(left.prerelease.length, right.prerelease.length)
  for (let index = 0; index < shared; index += 1) {
    const diff = compareIdentifiers(left.prerelease[index] ?? '', right.prerelease[index] ?? '')
    if (diff !== 0) return diff
  }
  return Math.sign(left.prerelease.length - right.prerelease.length)
}

/** The highest `opencode-plugin-v<semver>` tag in `tags`, or null when there is none. Other tags are ignored. */
export function highestPluginTag(tags: readonly string[]): string | null {
  let highest: {readonly tag: string; readonly version: string} | null = null
  for (const tag of tags) {
    const version = PLUGIN_TAG_PATTERN.exec(tag)?.[1]
    if (version === undefined) continue
    if (highest === null || (compareVersions(version, highest.version) ?? 0) > 0) {
      highest = {tag, version}
    }
  }
  return highest?.tag ?? null
}

export type VersionCheckResult = {readonly ok: true} | {readonly ok: false; readonly error: string}

/** The version must be strictly greater than the highest existing plugin tag. With no plugin tag it always passes. */
export function checkVersionIsNewer(version: string, tags: readonly string[]): VersionCheckResult {
  if (parseSemver(version) == null) {
    return {ok: false, error: `'${version}' is not a plain semver version`}
  }
  const highest = highestPluginTag(tags)
  if (highest === null) return {ok: true}
  const highestVersion = highest.slice(PLUGIN_TAG_PREFIX.length)
  if ((compareVersions(version, highestVersion) ?? 0) > 0) return {ok: true}
  return {ok: false, error: `${version} is not greater than the latest plugin release (${highest})`}
}

// ---------------------------------------------------------------------------
// Changelog
// ---------------------------------------------------------------------------

export interface ChangelogCommit {
  readonly sha: string
  readonly message: string
}

const SECTIONS: readonly (readonly [string, string])[] = [
  ['feat', 'Features'],
  ['fix', 'Bug fixes'],
  ['perf', 'Performance'],
  ['revert', 'Reverts'],
  ['build', 'Build'],
]

const PULL_REQUEST_SUFFIX_PATTERN = /\s*\(#(\d+)\)$/

function formatEntry(commit: ChangelogCommit, repo: string): string | null {
  const parsed = parseConventionalCommit(commit.message)
  if (parsed == null) return null
  const suffix = PULL_REQUEST_SUFFIX_PATTERN.exec(parsed.description)
  const subject = parsed.description.replace(PULL_REQUEST_SUFFIX_PATTERN, '')
  // The scope names the package here, so it only adds noise.
  const scope = parsed.scope === null || parsed.scope === 'opencode-plugin' ? '' : `**${parsed.scope}:** `
  // Links use /pull/<n>: the narration evidence gatherer and the apply step's PR-link check both accept it.
  const link =
    suffix?.[1] === undefined
      ? `[${commit.sha.slice(0, 7)}](https://github.com/${repo}/commit/${commit.sha})`
      : `[#${suffix[1]}](https://github.com/${repo}/pull/${suffix[1]})`
  return `* ${scope}${subject} (${link})`
}

/**
 * Release body for one plugin release. `commits` must already be limited to the plugin path (see `listPluginCommits`);
 * this only groups them. Commits that are not conventional, and types with no section (chore, ci, test, docs, style,
 * refactor), are left out.
 */
export function buildChangelog(commits: readonly ChangelogCommit[], repo: string, previous: string): string {
  const breaking: string[] = []
  const grouped = new Map<string, string[]>()

  for (const commit of commits) {
    const parsed = parseConventionalCommit(commit.message)
    const entry = formatEntry(commit, repo)
    if (parsed == null || entry === null) continue
    if (parsed.isBreakingHeader || BREAKING_CHANGE_PATTERN.test(parsed.body)) breaking.push(entry)
    if (SECTIONS.some(([type]) => type === parsed.type)) {
      grouped.set(parsed.type, [...(grouped.get(parsed.type) ?? []), entry])
    }
  }

  const blocks: string[] = []
  if (breaking.length > 0) blocks.push(['### Breaking changes', '', ...breaking].join('\n'))
  for (const [type, heading] of SECTIONS) {
    const entries = grouped.get(type)
    if (entries !== undefined) blocks.push([`### ${heading}`, '', ...entries].join('\n'))
  }

  const range = `Changes under \`${PLUGIN_PATH_SCOPE}\` since ${previous}.`
  if (blocks.length === 0) return `${range}\n\nNo user-facing changes.\n`
  return `${range}\n\n${blocks.join('\n\n')}\n`
}

function git(args: readonly string[]): string {
  return execFileSync('git', [...args], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit']})
}

function listPluginTags(): readonly string[] {
  return git(['tag', '--list', `${PLUGIN_TAG_PREFIX}*`])
    .split('\n')
    .filter(Boolean)
}

function listPluginCommits(base: string, sha: string): readonly ChangelogCommit[] {
  // Unit and record separators keep a multi-line commit message in one record.
  const raw = git(['log', '--format=%H%x1f%B%x1e', `${base}..${sha}`, '--', PLUGIN_PATH_SCOPE])
  return raw
    .split('\x1E')
    .map(record => record.trim())
    .filter(record => record !== '')
    .map(record => {
      const [commitSha = '', ...message] = record.split('\x1F')
      return {sha: commitSha, message: message.join('\x1F')}
    })
}

function main(): void {
  const [command, first, second] = process.argv.slice(2)

  if (command === 'check-version' && first !== undefined) {
    const result = checkVersionIsNewer(first, listPluginTags())
    if (!result.ok) {
      process.stdout.write(`::error::${result.error}\n`)
      process.exit(1)
    }
    return
  }

  if (command === 'changelog' && first !== undefined && second !== undefined) {
    const repo = process.env.GITHUB_REPOSITORY ?? ''
    const previousTag = highestPluginTag(listPluginTags())
    const base = previousTag ?? PLUGIN_BOOTSTRAP_SHA
    const previous = previousTag ?? `the 0.3.19 publish (${PLUGIN_BOOTSTRAP_SHA.slice(0, 7)})`
    writeFileSync(second, buildChangelog(listPluginCommits(base, first), repo, previous), 'utf8')
    return
  }

  process.stdout.write('::error::usage: plugin-release.ts check-version <version> | changelog <sha> <out-file>\n')
  process.exit(1)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main()
}
