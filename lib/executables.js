/**
 * Locating the external programs the plugin shells out to.
 *
 * The plugin used to hand `git` to `execFile` and let the operating system look
 * it up on PATH. That works on a developer machine and fails on a normal one:
 * Git for Windows installs into `%ProgramFiles%\Git` and adds itself to PATH only
 * when the installer is allowed to, GUI applications inherit an environment that
 * predates a later install, and the desktop app can be started from a shortcut
 * with a slim PATH. The symptom is a panel that claims git is missing while
 * `git --version` works in a terminal.
 *
 * So resolution is explicit and layered, like an IDE does it:
 *
 *   1. an explicit override (plugin config `gitPath`, set from the row's config),
 *   2. an environment override (`DSH_IDEA_GIT`, handy for CI and odd installs),
 *   3. every directory on PATH, in order,
 *   4. the well-known install locations of each platform.
 *
 * Only step 3 trusts the environment, and a miss there is not fatal. The result
 * is memoized until {@link clearExecutableCache}, so the hot path stays one map
 * lookup.
 */

import { accessSync, constants, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'

const IS_WINDOWS = process.platform === 'win32'

/** @type {Map<string, string>} explicit overrides, by program name. */
const overrides = new Map()
/** @type {Map<string, string | null>} resolved paths, including `null` for a miss. */
const memo = new Map()

/**
 * Pin a program to one absolute path (plugin config), or clear the pin.
 * @param {string} name - program name, e.g. `git`.
 * @param {string | null | undefined} path - absolute path, or nothing to unpin.
 */
export function setExecutableOverride(name, path) {
  if (typeof path === 'string' && path.trim() !== '') overrides.set(name, path.trim())
  else overrides.delete(name)
  memo.delete(name)
}

/**
 * Forget every memoized resolution; the next call searches again.
 */
export function clearExecutableCache() {
  memo.clear()
}

/**
 * The override in force for a program, if any.
 * @param {string} name - program name.
 * @returns {string | null} the pinned path.
 */
export function executableOverride(name) {
  return overrides.get(name) ?? null
}

/**
 * Executable file names to try for a program: the bare name on POSIX, the bare
 * name plus PATHEXT entries on Windows (`git.exe`, `git.cmd`, …).
 * @returns {string[]} suffixes, most specific last.
 */
function suffixes() {
  if (!IS_WINDOWS) return ['']
  const pathext = String(process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part !== '' && part.startsWith('.'))
  return ['', ...pathext]
}

/**
 * Is this a file we may execute?
 * @param {string} path - candidate path.
 * @returns {boolean} true when it exists, is a file and is executable.
 */
function usable(path) {
  try {
    if (!statSync(path).isFile()) return false
    accessSync(path, IS_WINDOWS ? constants.F_OK : constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * The directories listed on PATH, in order, without duplicates or empty entries.
 * @returns {string[]} absolute directories (as far as the environment is honest).
 */
export function pathDirectories() {
  const raw = String(process.env.PATH ?? process.env.Path ?? '')
  const seen = new Set()
  const result = []
  for (const part of raw.split(delimiter)) {
    const dir = part.trim().replace(/^"|"$/g, '')
    if (dir === '') continue
    const key = IS_WINDOWS ? dir.toLowerCase() : dir
    if (seen.has(key)) continue
    seen.add(key)
    result.push(dir)
  }
  return result
}

/**
 * Versioned application folders under a root, newest first: GitHub Desktop keeps
 * its bundled git in `app-3.4.3/resources/app/git/cmd/git.exe`, so the name is
 * not something to hardcode.
 * @param {string} root - folder that holds versioned subfolders.
 * @param {string} prefix - subfolder prefix, e.g. `app-`.
 * @returns {string[]} absolute subfolder paths, newest first.
 */
function versionedDirectories(root, prefix) {
  try {
    return readdirSync(root)
      .filter((entry) => entry.toLowerCase().startsWith(prefix))
      .sort((left, right) => right.localeCompare(left, 'en', { numeric: true }))
      .map((entry) => join(root, entry))
  } catch {
    return []
  }
}

/**
 * The install folders a program commonly lives in on this platform.
 * @param {string} name - program name, e.g. `git`.
 * @returns {string[]} absolute candidate paths, in preference order.
 */
export function knownExecutables(name) {
  const env = process.env
  const exe = IS_WINDOWS ? `${name}.exe` : name
  const candidates = []

  if (IS_WINDOWS) {
    const prefixes = [env.ProgramW6432, env.ProgramFiles, env['ProgramFiles(x86)']]
      .filter((base) => typeof base === 'string' && base !== '')
    for (const base of prefixes) {
      candidates.push(join(base, 'Git', 'cmd', exe))
      candidates.push(join(base, 'Git', 'bin', exe))
      // Git for Windows also ships a POSIX-flavoured launcher next to the real one.
      candidates.push(join(base, 'Git', 'mingw64', 'bin', exe))
    }
    if (typeof env.LOCALAPPDATA === 'string' && env.LOCALAPPDATA !== '') {
      candidates.push(join(env.LOCALAPPDATA, 'Programs', 'Git', 'cmd', exe))
      candidates.push(join(env.LOCALAPPDATA, 'Programs', 'Git', 'bin', exe))
      // GitHub Desktop bundles its own git; the folder name carries the version.
      for (const dir of versionedDirectories(join(env.LOCALAPPDATA, 'GitHubDesktop'), 'app-')) {
        candidates.push(join(dir, 'resources', 'app', 'git', 'cmd', exe))
      }
    }
    if (typeof env.ProgramData === 'string' && env.ProgramData !== '') {
      candidates.push(join(env.ProgramData, 'chocolatey', 'bin', exe))
    }
    if (typeof env.USERPROFILE === 'string' && env.USERPROFILE !== '') {
      candidates.push(join(env.USERPROFILE, 'scoop', 'shims', exe))
    }
    return candidates
  }

  candidates.push(
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/opt/local/bin',
    '/usr/local/git/bin',
    '/snap/bin',
    '/run/current-system/sw/bin',
    '/Applications/Xcode.app/Contents/Developer/usr/bin',
    '/Library/Developer/CommandLineTools/usr/bin',
  )
  const home = (() => {
    try { return homedir() } catch { return '' }
  })()
  if (home !== '') candidates.push(join(home, '.nix-profile', 'bin'), join(home, '.local', 'bin'))
  return candidates.map((dir) => join(dir, name))
}

/**
 * Search order for a program: override, environment, PATH, known locations.
 * @param {string} name - program name, e.g. `git`.
 * @returns {string[]} absolute candidate paths, in the order they are tried.
 */
export function candidatesFor(name) {
  const result = []
  const seen = new Set()
  const push = (path) => {
    if (typeof path !== 'string' || path === '') return
    const key = IS_WINDOWS ? path.toLowerCase() : path
    if (seen.has(key)) return
    seen.add(key)
    result.push(path)
  }

  const override = overrides.get(name)
  if (override !== undefined) push(override)

  const fromEnv = process.env[`DSH_IDEA_${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`]
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') push(fromEnv.trim())

  for (const dir of pathDirectories()) {
    for (const suffix of suffixes()) push(join(dir, `${name}${suffix}`))
  }
  for (const path of knownExecutables(name)) push(path)
  return result
}

/**
 * Resolve a program to the absolute path it will be executed from.
 *
 * Returns `null` when every candidate misses; the caller decides whether that is
 * a warning (the Git view) or an error (a command that needs git right now).
 * @param {string} name - program name, e.g. `git`.
 * @param {{ refresh?: boolean }} [options] - `refresh` ignores the memo.
 * @returns {string | null} absolute executable path, or `null`.
 */
export function resolveExecutable(name, options = {}) {
  if (options.refresh === true) memo.delete(name)
  if (memo.has(name)) return memo.get(name)
  let found = null
  for (const candidate of candidatesFor(name)) {
    if (usable(candidate)) {
      found = candidate
      break
    }
  }
  memo.set(name, found)
  return found
}

/**
 * Where a lookup looked, for messages that have to explain a miss.
 * @param {string} name - program name, e.g. `git`.
 * @returns {{ override: string | null, env: string | null, places: string[] }} the search plan.
 */
export function describeSearch(name) {
  const env = process.env[`DSH_IDEA_${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`]
  return {
    override: overrides.get(name) ?? null,
    env: typeof env === 'string' && env.trim() !== '' ? env.trim() : null,
    places: [...pathDirectories(), ...knownExecutables(name)],
  }
}
