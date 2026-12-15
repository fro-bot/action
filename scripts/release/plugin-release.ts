#!/usr/bin/env node

// Release helpers for @fro.bot/opencode-plugin, run by opencode-plugin-release.yaml:
//   check-version <version> <sha>            fail unless <version> is greater than every opencode-plugin-v* tag, or equal to
//                                            one whose tag already points at <sha> (a rerun of the same release)
//   check-npm <version>                      fail unless <version> is greater than every version on npm (or already there)
//   check-ancestor <version> <sha>           fail unless the previous plugin release's commit is an ancestor of <sha>
//   changelog <version> <sha> <out-file>     write the release body: conventional commits under the plugin path
//   narration-applied <tag>                  exit 0 when the release body already carries the narration
//
// This file uses .ts imports because it runs directly under Node's --experimental-strip-types. The test file uses
// .js because it runs under Vitest with bundler module resolution. Both are correct for their runtime.

import {execFileSync} from 'node:child_process'
import {writeFileSync} from 'node:fs'
import process from 'node:process'
import {fileURLToPath} from 'node:url'
import {BREAKING_CHANGE_PATTERN, parseConventionalCommit} from './preview.ts'
import {hasAppliedNarration, PLUGIN_PATH_SCOPE, PLUGIN_TAG_PREFIX} from './release-notes.ts'

// The commit the plugin build for 0.3.19 ran on (the opencode-plugin-release run that published it at
// 2026-12-13T02:56Z checked out this SHA, #2645). 0.3.19 shipped before the plugin had its own tags, so the first
// tagged release lists everything after it. This is the last plugin-touching commit before that publish; the pin
// bump that followed (#2649) is later than #2647, which 0.3.19 does not contain. Only used while no
// opencode-plugin-v* tag exists.
export const PLUGIN_BOOTSTRAP_SHA = '81eebcbc576eaf2739d9d0b0874c514793c62768'

// ---------------------------------------------------------------------------
// Versions
// ---------------------------------------------------------------------------

interface Semver {
  readonly core: readonly [number, number, number]
  readonly prerelease: readonly string[]
}

// SemVer 2.0.0 without build metadata: no leading zeros, no empty prerelease identifier.
const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-z-][0-9a-z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-z-][0-9a-z-]*))*))?$/i

function parseSemver(version: string): Semver | null {
  const match = SEMVER_PATTERN.exec(version)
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

/** The version in an `opencode-plugin-v<semver>` tag name, or undefined for any other tag. */
function pluginTagVersion(tag: string): string | undefined {
  const version = tag.startsWith(PLUGIN_TAG_PREFIX) ? tag.slice(PLUGIN_TAG_PREFIX.length) : ''
  return parseSemver(version) === null ? undefined : version
}

/** The highest `opencode-plugin-v<semver>` tag in `tags`, or null when there is none. Other tags are ignored. */
export function highestPluginTag(tags: readonly string[]): string | null {
  let highest: {readonly tag: string; readonly version: string} | null = null
  for (const tag of tags) {
    const version = pluginTagVersion(tag)
    if (version === undefined) continue
    if (highest === null || (compareVersions(version, highest.version) ?? 0) > 0) {
      highest = {tag, version}
    }
  }
  return highest?.tag ?? null
}

export type VersionCheckResult = {readonly ok: true} | {readonly ok: false; readonly error: string}

export interface BuiltCommit {
  /** The commit being built. */
  readonly sha: string
  /** The commit a tag points at, or null when the tag does not exist. */
  readonly tagSha: (tag: string) => string | null
}

/**
 * The version must be strictly greater than the highest existing plugin tag. With no plugin tag it always passes.
 * An equal version passes only as a rerun: its `opencode-plugin-v<version>` tag already points at the commit being
 * built, so a run that tagged and then failed (release assets, narration) can be repeated. A lower version, or an equal
 * one whose tag points elsewhere, fails.
 */
export function checkVersionIsNewer(version: string, tags: readonly string[], built?: BuiltCommit): VersionCheckResult {
  if (parseSemver(version) == null) {
    return {ok: false, error: `'${version}' is not a plain semver version`}
  }
  const highest = highestPluginTag(tags)
  if (highest === null) return {ok: true}
  const highestVersion = highest.slice(PLUGIN_TAG_PREFIX.length)
  const order = compareVersions(version, highestVersion) ?? 0
  if (order > 0) return {ok: true}
  // The retry needs the exact tag name for this version, not just an equal-ranking one.
  const exact = `${PLUGIN_TAG_PREFIX}${version}`
  if (order === 0 && built !== undefined && highest === exact && built.tagSha(exact) === built.sha) return {ok: true}
  return {ok: false, error: `${version} is not greater than the latest plugin release (${highest})`}
}

/** The highest plugin tag strictly below `version`: the previous release, even when `version` itself is already tagged. */
export function previousPluginTag(tags: readonly string[], version: string): string | null {
  return highestPluginTag(
    tags.filter(tag => {
      const tagVersion = pluginTagVersion(tag)
      return tagVersion !== undefined && (compareVersions(tagVersion, version) ?? 0) < 0
    }),
  )
}

/** The `npm view <pkg> versions --json` output as a list; [] when the package does not exist (E404), else null. */
export function parsePublishedVersions(output: string): readonly string[] | null {
  try {
    const parsed: unknown = JSON.parse(output)
    if (typeof parsed === 'string') return [parsed]
    if (Array.isArray(parsed) && parsed.every(item => typeof item === 'string')) return parsed
    return (parsed as {error?: {code?: unknown}} | null)?.error?.code === 'E404' ? [] : null
  } catch {
    return null
  }
}

/**
 * The version must be greater than every version on npm, so a lower unused version can never publish as `latest` after
 * a higher one got through without its tag. A version that is already published passes: the publish job then verifies
 * the shasum and skips. `published` null (the lookup failed or was unreadable) fails closed.
 */
export function checkNpmFloor(version: string, published: readonly string[] | null): VersionCheckResult {
  if (parseSemver(version) === null) return {ok: false, error: `'${version}' is not a plain semver version`}
  if (published === null) return {ok: false, error: 'could not read the published versions from npm'}
  if (published.includes(version)) return {ok: true}
  const highest = published.reduce<string | null>(
    (best, candidate) =>
      parseSemver(candidate) !== null && (best === null || (compareVersions(candidate, best) ?? 0) > 0)
        ? candidate
        : best,
    null,
  )
  if (highest === null || (compareVersions(version, highest) ?? 0) > 0) return {ok: true}
  return {ok: false, error: `${version} is not greater than the highest version on npm (${highest})`}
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

function git(args: readonly string[], cwd?: string): string {
  return execFileSync('git', [...args], {cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit']})
}

function listPluginTags(cwd?: string): readonly string[] {
  return git(['tag', '--list', `${PLUGIN_TAG_PREFIX}*`], cwd)
    .split('\n')
    .filter(Boolean)
}

function resolveTagSha(tag: string, cwd?: string): string | null {
  try {
    return git(['rev-parse', '--verify', '--quiet', `${tag}^{commit}`], cwd).trim()
  } catch {
    return null
  }
}

function listPluginCommits(base: string, sha: string, cwd?: string): readonly ChangelogCommit[] {
  // Unit and record separators keep a multi-line commit message in one record.
  const raw = git(['log', '--format=%H%x1f%B%x1e', `${base}..${sha}`, '--', PLUGIN_PATH_SCOPE], cwd)
  return raw
    .split('\x1E')
    .map(record => record.trim())
    .filter(record => record !== '')
    .map(record => {
      const [commitSha = '', ...message] = record.split('\x1F')
      return {sha: commitSha, message: message.join('\x1F')}
    })
}

export interface RepoOptions {
  readonly version: string
  readonly sha: string
  /** Repository directory; defaults to the current one. */
  readonly cwd?: string
}

/** `checkVersionIsNewer` against the repository's real plugin tags. */
export function verifyVersion({version, sha, cwd}: RepoOptions): VersionCheckResult {
  return checkVersionIsNewer(version, listPluginTags(cwd), {sha, tagSha: tag => resolveTagSha(tag, cwd)})
}

/**
 * The previous release's commit (the bootstrap commit before the first tagged release) must be an ancestor of the
 * commit being built. A run dispatched from a stale ref would otherwise publish a build that lacks an earlier release's
 * changes and list a changelog that skips them.
 */
export function verifyAncestry({
  version,
  sha,
  cwd,
  bootstrapSha = PLUGIN_BOOTSTRAP_SHA,
}: RepoOptions & {readonly bootstrapSha?: string}): VersionCheckResult {
  const previous = previousPluginTag(listPluginTags(cwd), version)
  const base = previous === null ? bootstrapSha : (resolveTagSha(previous, cwd) ?? previous)
  const label = previous ?? `the 0.3.19 publish (${bootstrapSha.slice(0, 7)})`
  try {
    git(['merge-base', '--is-ancestor', base, sha], cwd)
    return {ok: true}
  } catch {
    return {ok: false, error: `${label} is not an ancestor of ${sha}; dispatch the release from a ref that contains it`}
  }
}

/** The release body: conventional commits under the plugin path between the previous release and `sha`. */
export function generateChangelog({
  repo,
  version,
  sha,
  cwd,
  bootstrapSha = PLUGIN_BOOTSTRAP_SHA,
}: RepoOptions & {readonly repo: string; readonly bootstrapSha?: string}): string {
  const previousTag = previousPluginTag(listPluginTags(cwd), version)
  const base = previousTag ?? bootstrapSha
  const previous = previousTag ?? `the 0.3.19 publish (${bootstrapSha.slice(0, 7)})`
  return buildChangelog(listPluginCommits(base, sha, cwd), repo, previous)
}

function fail(message: string): never {
  process.stdout.write(`::error::${message}\n`)
  process.exit(1)
}

function main(): void {
  const [command, first, second, third] = process.argv.slice(2)

  if (command === 'check-version' && first !== undefined && second !== undefined) {
    const result = verifyVersion({version: first, sha: second})
    if (!result.ok) fail(result.error)
    return
  }

  if (command === 'check-npm' && first !== undefined) {
    let output = ''
    try {
      output = execFileSync('npm', ['view', '@fro.bot/opencode-plugin', 'versions', '--json'], {encoding: 'utf8'})
    } catch (error) {
      output = (error as {stdout?: string}).stdout ?? '' // a missing package prints its E404 JSON on stdout
    }
    const result = checkNpmFloor(first, parsePublishedVersions(output))
    if (!result.ok) fail(result.error)
    return
  }

  if (command === 'check-ancestor' && first !== undefined && second !== undefined) {
    const result = verifyAncestry({version: first, sha: second})
    if (!result.ok) fail(result.error)
    return
  }

  if (command === 'changelog' && first !== undefined && second !== undefined && third !== undefined) {
    const repo = process.env.GITHUB_REPOSITORY ?? ''
    writeFileSync(third, generateChangelog({repo, version: first, sha: second}), 'utf8')
    return
  }

  if (command === 'narration-applied' && first !== undefined) {
    const body = execFileSync('gh', ['release', 'view', first, '--json', 'body', '--jq', '.body'], {encoding: 'utf8'})
    process.exit(hasAppliedNarration(body) ? 0 : 1)
  }

  fail(
    'usage: plugin-release.ts check-version <version> <sha> | check-npm <version> | check-ancestor <version> <sha> | ' +
      'changelog <version> <sha> <out-file> | narration-applied <tag>',
  )
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main()
}
