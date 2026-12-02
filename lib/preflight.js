/**
 * Environment preflight.
 *
 * The plugin ships one runtime dependency (`java-parser`) and needs one external
 * tool (`git`, only for the Git view). Everything else — the Host, its right
 * sidebar, its `fs`/`webServer`/`connection` services — is what DSH already is.
 * The question a new user actually asks is therefore "did the install put
 * everything here?", and the useful answer is a list they can read in the panel,
 * not a silent empty view later.
 *
 * Nothing here installs anything. Auto-installing a system package from a
 * code-search plugin would mean a network round trip and usually elevation,
 * running an installer the user did not ask for; the panel shows the exact
 * command for the platform instead. What can be repaired without side effects —
 * a missing cache directory — is created here.
 *
 * Each check returns a stable `id` and a `data` bag rather than prose: the panel
 * localises the wording, so a Chinese UI does not show English diagnostics.
 */
import { promises as fs } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { HAS_JAVA_PARSER } from './indexer.js'
import { describeSearch, resolveExecutable } from './executables.js'

const execFileAsync = promisify(execFile)

/**
 * @typedef {object} Check
 * @property {string} id - locale key suffix, e.g. `git`.
 * @property {'ok'|'warn'|'fail'} status
 * @property {boolean} required - whether the feature is unusable without it.
 * @property {Record<string, string|number>} data - values the locale fills in.
 * @property {string} [fix] - command the user can run; not localised.
 */

/** Whether a host service is present, so a missing feature is explained up front. */
function service(ctx, name) {
  const present = ctx?.get?.(name) !== undefined
  return { id: `service_${name}`, status: present ? 'ok' : 'fail', required: true, data: { name } }
}

/** Is the cache directory usable? A broken one silently disables persistence. */
async function cache(directory) {
  try {
    await fs.mkdir(directory, { recursive: true })
    const probe = `${directory}/.write-probe`
    await fs.writeFile(probe, 'ok', 'utf8')
    await fs.rm(probe, { force: true })
    return { id: 'cache', status: 'ok', required: false, data: { dir: directory } }
  } catch (error) {
    return {
      id: 'cache',
      status: 'warn',
      required: false,
      data: { dir: directory, reason: String(error?.message ?? error) },
    }
  }
}

/**
 * Is `git` reachable, which version, and from where? Only the Git view needs it.
 *
 * The path matters as much as the version: when a user says "git works in my
 * terminal", the panel has to be able to show that the host resolved a different
 * executable — or none, because it searched `override`, `DSH_IDEA_GIT`, PATH and
 * the platform's install folders.
 */
async function git() {
  const binary = resolveExecutable('git')
  if (binary !== null) {
    try {
      const { stdout } = await execFileAsync(binary, ['--version'], { timeout: 5000, windowsHide: true, encoding: 'utf8' })
      return { id: 'git', status: 'ok', required: false, data: { version: stdout.trim(), path: binary } }
    } catch {
      // Found but not runnable: fall through to the warning, the panel can say
      // which path it tried.
      return {
        id: 'git_broken',
        status: 'warn',
        required: false,
        data: { path: binary },
        fix: platformFix(),
      }
    }
  }
  return { id: 'git', status: 'warn', required: false, data: { searched: describeSearch('git').places.length }, fix: platformFix() }
}

/** The one-line install command for the current platform. */
function platformFix() {
  const platform = process.platform
  return platform === 'win32'
    ? 'winget install --id Git.Git -e --source winget'
    : platform === 'darwin' ? 'brew install git' : 'sudo apt install git'
}

/**
 * Run every check.
 * @param {object} ctx - host context.
 * @param {{ cacheDirectory: string }} options - where the index cache lives.
 * @returns {Promise<{ ok: boolean, checks: Check[], node: string, platform: string }>}
 */
export async function environment(ctx, options) {
  const major = Number(process.versions.node.split('.')[0])
  const recursiveWatch = process.platform === 'win32' || process.platform === 'darwin'
  const checks = [
    major >= 22
      ? { id: 'node', status: 'ok', required: true, data: { version: process.version, platform: `${process.platform}/${process.arch}` } }
      : { id: 'node_old', status: 'fail', required: true, data: { version: process.version } },
    HAS_JAVA_PARSER
      ? { id: 'parser', status: 'ok', required: true, data: {} }
      : { id: 'parser_missing', status: 'warn', required: false, data: {}, fix: 'npm install' },
    service(ctx, 'fs'),
    service(ctx, 'webServer'),
    service(ctx, 'connection'),
    await cache(options.cacheDirectory),
    await git(),
    recursiveWatch
      ? { id: 'watch', status: 'ok', required: false, data: {} }
      : { id: 'watch_poll', status: 'warn', required: false, data: { seconds: 30 } },
  ]
  return {
    ok: checks.every((check) => check.status !== 'fail'),
    checks,
    node: process.version,
    platform: `${process.platform}/${process.arch}`,
  }
}
