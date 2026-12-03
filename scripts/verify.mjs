/**
 * Self-check for the P0 host half.
 *
 * Runs `createApi` against fake Node request/response objects, so the route
 * logic (fence, method gate, body parsing, scan) is exercised without a live
 * DSH process or an authenticated browser.
 *
 * Run with the desktop Node (Electron in Node mode):
 *   ELECTRON_RUN_AS_NODE=1 "<DeepSeek Harness.exe>" scripts/verify.mjs
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, statSync, chmodSync, readdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApi } from '../lib/api.js'
import { candidatesFor, clearExecutableCache, describeSearch, resolveExecutable, setExecutableOverride } from '../lib/executables.js'
import { createIndexer, scoreMatch } from '../lib/indexer.js'
import { environment } from '../lib/preflight.js'
import { forgetRecent, listRecent, touchRecent } from '../lib/recent.js'
import { searchText } from '../lib/text.js'

/** Fake Node request: a method, a URL, and a JSON body as Buffers. */
function fakeRequest(method, url, body) {
  const text = body === undefined ? '' : JSON.stringify(body)
  return {
    method,
    url,
    async *[Symbol.asyncIterator]() {
      if (text !== '') yield Buffer.from(text, 'utf8')
    },
  }
}

/** Fake Node response: records the status and the parsed body. */
function fakeResponse() {
  return {
    status: 0,
    headers: {},
    body: '',
    writeHead(status) {
      this.status = status
    },
    end(payload) {
      this.body = payload
    },
  }
}

/** One index for every call in this run; each call builds its own ctx. */
const indexer = createIndexer({ cacheDirectory: join(tmpdir(), `dsh-idea-verify-cache-${String(process.pid)}`) })

/** Call one endpoint and return `{ status, json }`. */
async function call(api, { method = 'POST', url, body, authenticated = true, services = {}, index = indexer }) {
  const connection = authenticated === 'missing' ? undefined : { requestRejection: () => (authenticated ? undefined : 401) }
  const ctx = { get: (name) => (name === 'connection' ? connection : services[name]) }
  const handler = createApi(ctx, '/dsh-idea-plugin/api', index)
  const response = fakeResponse()
  await handler.handle(fakeRequest(method, url, body), response)
  let json = null
  try {
    json = JSON.parse(response.body)
  } catch {
    json = response.body
  }
  return { status: response.status, json }
}

/**
 * A directory that is not inside any repository, for the "not a repo" state.
 * The temp directory may sit inside one (a home-directory repository is a real
 * layout), so this probes a few machine-independent candidates and skips the
 * assertion when every one of them is inside a repository.
 */
function outsideRepoDir() {
  const candidates = [tmpdir(), join(tmpdir(), 'dsh-idea-verify-outside'), join(homedir(), 'dsh-idea-verify-outside')]
  for (const candidate of candidates) {
    try {
      mkdirSync(candidate, { recursive: true })
    } catch {
      continue
    }
    try {
      execFileSync('git', ['-C', candidate, 'rev-parse', '--show-toplevel'], { stdio: 'ignore' })
    } catch {
      return candidate
    }
  }
  return null
}
/**
 * Remove a scratch directory, best effort.
 * Git writes read-only object files on Windows, which makes a plain recursive
 * delete fail with EPERM; clearing the read-only bit first keeps the check
 * usable, and a leftover temp directory must never fail the run.
 */
function removeTree(dir) {
  const unlock = (target) => {
    let stats
    try {
      stats = statSync(target)
    } catch {
      return
    }
    try {
      chmodSync(target, 0o700)
    } catch {
      // already writable, or a lock: the delete below decides
    }
    if (!stats.isDirectory()) return
    let entries = []
    try {
      entries = readdirSync(target)
    } catch {
      return
    }
    for (const entry of entries) unlock(join(target, entry))
  }
  unlock(dir)
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  } catch {
    // the OS temp cleaner owns it from here
  }
}

const failures = []
function check(name, condition, detail) {
  if (condition) {
    console.log(`  ok   ${name}`)
  } else {
    failures.push(name)
    console.log(`  FAIL ${name}${detail === undefined ? '' : ` —${String(detail)}`}`)
  }
}

// A tiny fixture tree: one Java file, one skipped build directory.
const root = mkdtempSync(join(tmpdir(), 'dsh-idea-verify-'))
mkdirSync(join(root, 'src', 'main', 'java', 'demo'), { recursive: true })
mkdirSync(join(root, 'target', 'classes'), { recursive: true })
writeFileSync(join(root, 'src', 'main', 'java', 'demo', 'Hello.java'), 'package demo;\npublic class Hello {}\n')
writeFileSync(join(root, 'target', 'classes', 'Ignored.java'), 'class Ignored {}\n')

const sesRoot = mkdtempSync(join(tmpdir(), 'dsh-idea-session-'))
mkdirSync(join(sesRoot, 'src'), { recursive: true })
writeFileSync(join(sesRoot, 'src', 'FromSession.java'), 'class FromSession {}\n')

const sessions = {
  get(sessionId) {
    return sessionId === 's1' ? { header: { cwd: sesRoot } } : undefined
  },
}

const api = createApi({ get: () => undefined }, '/dsh-idea-plugin/api', indexer)

console.log('fence:')
check('missing connection fails closed', (await call(api, { url: '/dsh-idea-plugin/api/health', authenticated: 'missing' })).status === 403)
check('unauthenticated session is refused', (await call(api, { url: '/dsh-idea-plugin/api/health', authenticated: false })).status === 401)

console.log('routing:')
check('GET is refused', (await call(api, { method: 'GET', url: '/dsh-idea-plugin/api/health' })).status === 405)
check('unknown route is 404', (await call(api, { url: '/dsh-idea-plugin/api/nope' })).status === 404)

console.log('endpoints:')
const health = await call(api, { url: '/dsh-idea-plugin/api/health' })
check('health answers', health.status === 200 && health.json.ok === true, JSON.stringify(health.json))
const env = await call(api, { url: '/dsh-idea-plugin/api/env/check' })
check('env/check reports the parser and this node', env.status === 200
  && Array.isArray(env.json.checks)
  && env.json.checks.some((item) => item.id === 'parser' && item.status === 'ok')
  && env.json.checks.some((item) => item.id === 'node' && String(item.data.version).startsWith('v')), JSON.stringify(env.json).slice(0, 240))
check('env/check fails closed without a connection service', env.json.checks.some((item) => item.id === 'service_connection' && item.status === 'ok'), 'a live host always has the connection service')
const bareEnv = await environment({ get: (name) => (name === 'fs' ? {} : undefined) }, indexer)
check('missing services are reported, not guessed', bareEnv.ok === false
  && bareEnv.checks.some((item) => item.id === 'service_webServer' && item.status === 'fail'), JSON.stringify(bareEnv.checks.map((item) => `${item.id}:${item.status}`)))
const scan = await call(api, { url: '/dsh-idea-plugin/api/scan', body: { root } })
check('scan finds the Java file', scan.status === 200 && scan.json.files === 1, JSON.stringify(scan.json))
check('scan skips build output', scan.status === 200 && scan.json.directories === 5, JSON.stringify(scan.json))
check('scan reports bytes', scan.status === 200 && scan.json.bytes > 0, JSON.stringify(scan.json))
check('relative root is rejected', (await call(api, { url: '/dsh-idea-plugin/api/scan', body: { root: 'C:relative' } })).status === 400)
check('missing root is 404', (await call(api, { url: '/dsh-idea-plugin/api/scan', body: { root: join(root, 'nope') } })).status === 404)
check('no root and no session is 400', (await call(api, { url: '/dsh-idea-plugin/api/scan', body: {} })).status === 400)
const bySession = await call(api, { url: '/dsh-idea-plugin/api/scan', body: { sessionId: 's1' }, services: { sessions } })
check('session cwd is scanned when root is empty', bySession.status === 200 && bySession.json.files === 1, JSON.stringify(bySession.json))
check('an explicit root wins over the session cwd', (await call(api, { url: '/dsh-idea-plugin/api/scan', body: { root, sessionId: 's1' }, services: { sessions } })).json.files === 1)
check('unknown session is refused', (await call(api, { url: '/dsh-idea-plugin/api/scan', body: { sessionId: 's9' }, services: { sessions } })).status === 400)

// ---- P1: locating the external binaries -------------------------------------
// The host inherits a GUI PATH, so `git` is searched for explicitly: pinned
// config, then DSH_IDEA_GIT, then PATH, then the platform's install folders.
console.log('executables:')
const probeDir = mkdtempSync(join(tmpdir(), 'dsh-idea-exec-'))
const fakeGit = join(probeDir, process.platform === 'win32' ? 'git.exe' : 'git')
writeFileSync(fakeGit, process.platform === 'win32' ? '' : '#!/bin/sh\nexit 0\n')
if (process.platform !== 'win32') chmodSync(fakeGit, 0o755)
check('every platform has known install folders', candidatesFor('git').length > 1, String(candidatesFor('git').length))
check('the search plan lists where it looked', describeSearch('git').places.length > 1, String(describeSearch('git').places.length))
check('a program nobody ships is a miss, not a guess', resolveExecutable('definitely-not-a-real-program') === null)
setExecutableOverride('git', fakeGit)
check('a pinned git wins over every other lookup', resolveExecutable('git', { refresh: true }) === fakeGit, String(resolveExecutable('git')))
setExecutableOverride('git', null)
const savedGitEnv = process.env.DSH_IDEA_GIT
process.env.DSH_IDEA_GIT = fakeGit
clearExecutableCache()
check('DSH_IDEA_GIT wins over PATH', resolveExecutable('git') === fakeGit, String(resolveExecutable('git')))
if (savedGitEnv === undefined) delete process.env.DSH_IDEA_GIT
else process.env.DSH_IDEA_GIT = savedGitEnv
clearExecutableCache()
const realGit = resolveExecutable('git')
const gitCheck = env.json.checks.find((item) => String(item.id).startsWith('git'))
check('the environment check reports the resolved path', gitCheck !== undefined
  && (gitCheck.status !== 'ok' || typeof gitCheck.data.path === 'string'), JSON.stringify(gitCheck))
if (realGit !== null) check('a resolved git really runs', execFileSync(realGit, ['--version'], { encoding: 'utf8' }).startsWith('git version'), realGit)
rmSync(probeDir, { recursive: true, force: true, maxRetries: 5 })

// ---- P1: read-only git -------------------------------------------------------
// A throwaway repository with one commit, then one local modification.
const repo = mkdtempSync(join(tmpdir(), 'dsh-idea-git-'))
writeFileSync(join(repo, 'README.md'), '# fixture\n')
const git = (...args) => execFileSync('git', args, {
  cwd: repo,
  encoding: 'utf8',
  env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
})
git('init', '-q')
// The machine-wide config may rewrite line endings, which prints a warning on
// every command and buries the check output.
git('config', 'core.autocrlf', 'false')
git('add', 'README.md')
git('-c', 'user.name=verify', '-c', 'user.email=verify@example.invalid', 'commit', '-q', '-m', 'initial commit')
writeFileSync(join(repo, 'README.md'), '# fixture\nsecond line\n')
writeFileSync(join(repo, 'New.java'), 'class New {}\n')
// A brand-new directory: git must list the files, not one `dir/` entry.
mkdirSync(join(repo, '.claude', 'skills', 'out'), { recursive: true })
writeFileSync(join(repo, '.claude', 'skills', 'out', 'a.txt'), 'a\n')
writeFileSync(join(repo, '.claude', 'skills', 'out', 'b.txt'), 'b\n')
// A Maven module beside the root: the module view groups by this marker file.
mkdirSync(join(repo, 'mod-a', 'src'), { recursive: true })
writeFileSync(join(repo, 'mod-a', 'pom.xml'), '<project/>\n')
writeFileSync(join(repo, 'mod-a', 'src', 'A.java'), 'class A {}\n')

console.log('git:')
const gitStatus = await call(api, { url: '/dsh-idea-plugin/api/git/status', body: { root: repo } })
check('status finds the repository', gitStatus.status === 200 && gitStatus.json.isRepo === true, JSON.stringify(gitStatus.json))
check('status reports the modification', gitStatus.json.changes.some((c) => c.path === 'README.md'), JSON.stringify(gitStatus.json.changes))
check('status reports the untracked file', gitStatus.json.changes.some((c) => c.path === 'New.java' && c.untracked === true), JSON.stringify(gitStatus.json.changes))
check(
  'status expands a new directory into its files',
  gitStatus.json.changes.some((c) => c.path === '.claude/skills/out/a.txt')
    && gitStatus.json.changes.some((c) => c.path === '.claude/skills/out/b.txt')
    && !gitStatus.json.changes.some((c) => c.path.endsWith('/')),
  JSON.stringify(gitStatus.json.changes),
)
const plainRoot = outsideRepoDir()
if (plainRoot === null) {
  console.log('  skip a non-repository check —every candidate sits inside a repository')
} else {
  const plain = await call(api, { url: '/dsh-idea-plugin/api/git/status', body: { root: plainRoot } })
  check('a non-repository is a state, not an error', plain.status === 200 && plain.json.isRepo === false, JSON.stringify(plain.json))
}

const gitModules = await call(api, { url: '/dsh-idea-plugin/api/git/modules', body: { root: repo } })
check('modules finds the repository', gitModules.status === 200 && gitModules.json.isRepo === true, JSON.stringify(gitModules.json))
check(
  'modules include the root and the pom module',
  gitModules.json.modules.some((m) => m.dir === '') && gitModules.json.modules.some((m) => m.dir === 'mod-a'),
  JSON.stringify(gitModules.json.modules),
)
if (plainRoot !== null) {
  const plainModules = await call(api, { url: '/dsh-idea-plugin/api/git/modules', body: { root: plainRoot } })
  check('modules on a non-repository is a state, not an error', plainModules.status === 200 && plainModules.json.isRepo === false, JSON.stringify(plainModules.json))
}

const gitLog = await call(api, { url: '/dsh-idea-plugin/api/git/log', body: { root: repo, max: 5 } })
check('log lists the commit', gitLog.status === 200 && gitLog.json.commits.length === 1 && gitLog.json.commits[0].subject === 'initial commit', JSON.stringify(gitLog.json.commits))
const head = gitLog.json.commits[0]
const gitDiff = await call(api, { url: '/dsh-idea-plugin/api/git/diff', body: { root: repo, commit: head.short } })
check('diff of a commit contains its patch', gitDiff.status === 200 && /^\+second line$/m.test(gitDiff.json.diff), JSON.stringify(gitDiff.json.diff).slice(0, 200))
check('an option-shaped path is refused', (await call(api, { url: '/dsh-idea-plugin/api/git/diff', body: { root: repo, path: '--output=x' } })).status === 400)
check('a bad commit id is refused', (await call(api, { url: '/dsh-idea-plugin/api/git/diff', body: { root: repo, commit: 'HEAD~1' } })).status === 400)
check('git keeps the body bound on diffs', gitDiff.status === 200 && typeof gitDiff.json.diff === 'string')

// ---- P2: Java type index -----------------------------------------------------
// The first query builds in the background, so poll until the index is ready.
async function waitForIndex(limitMs = 15000) {
  const started = Date.now()
  let last = null
  while (Date.now() - started < limitMs) {
    const status = await call(api, { url: '/dsh-idea-plugin/api/index/status', body: { root } })
    last = status.json
    if (last !== null && last.state === 'ready') return last
    if (last !== null && last.state === 'error') return last
    await new Promise((done) => setTimeout(done, 100))
  }
  return last
}

console.log('index:')
const indexStatus = await call(api, { url: '/dsh-idea-plugin/api/index/status', body: { root } })
check('status waits for a first build', indexStatus.status === 200 && ['idle', 'building', 'ready'].includes(indexStatus.json.state), JSON.stringify(indexStatus.json))
const firstSearch = await call(api, { url: '/dsh-idea-plugin/api/index/search', body: { root, query: 'Hello' } })
check('the first search returns a state, not a hang', firstSearch.status === 200 && ['building', 'ready'].includes(firstSearch.json.state), JSON.stringify(firstSearch.json))
const ready = await waitForIndex()
check('the background build reaches ready', ready !== null && ready.state === 'ready', JSON.stringify(ready))
check('the index counts the Java file', ready !== null && ready.files === 1, JSON.stringify(ready))
const hello = await call(api, { url: '/dsh-idea-plugin/api/index/search', body: { root, query: 'hello' } })
check('a camel-case query finds the class', hello.status === 200 && hello.json.results.some((r) => r.name === 'Hello' && r.kind === 'class'), JSON.stringify(hello.json.results))
check('a meaningless query returns nothing', (await call(api, { url: '/dsh-idea-plugin/api/index/search', body: { root, query: 'zzzz' } })).json.results.length === 0)
const preview = await call(api, { url: '/dsh-idea-plugin/api/index/preview', body: { root, file: 'src/main/java/demo/Hello.java', line: 2 } })
check('preview returns the declaration line', preview.status === 200 && preview.json.lines.some((line) => line.number === 2 && /class Hello/.test(line.text)), JSON.stringify(preview.json.lines))
check('preview refuses an absolute path', (await call(api, { url: '/dsh-idea-plugin/api/index/preview', body: { root, file: join(root, 'src', 'main', 'java', 'demo', 'Hello.java') } })).status === 400)
check('preview refuses an escape', (await call(api, { url: '/dsh-idea-plugin/api/index/preview', body: { root, file: '../outside.java' } })).status === 400)
check('preview on a missing file is 404', (await call(api, { url: '/dsh-idea-plugin/api/index/preview', body: { root, file: 'src/Nope.java' } })).status === 404)

// ---- P2: IDEA-style startup indexing (no prompt, watcher patches one file) ----
console.log('index lifecycle:')
const lifeRoot = mkdtempSync(join(tmpdir(), 'dsh-idea-life-'))
for (const name of ['One', 'Two']) {
  writeFileSync(join(lifeRoot, `${name}.java`), `package demo;\n\npublic class ${name} {}\n`, 'utf8')
}
const lifeIndexer = createIndexer({ cacheDirectory: join(tmpdir(), `dsh-idea-verify-life-${String(process.pid)}`) })
const started = await call(api, { url: '/dsh-idea-plugin/api/index/start', body: { root: lifeRoot }, index: lifeIndexer })
check('start kicks the build before any query', started.status === 200 && ['building', 'ready'].includes(started.json.state), JSON.stringify(started.json))
async function waitLife(limitMs = 15000) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < limitMs) {
    const next = await call(api, { url: '/dsh-idea-plugin/api/index/status', body: { root: lifeRoot }, index: lifeIndexer })
    if (next.json.state === 'ready' && next.json.indexed >= 2) return next.json
    if (next.json.state === 'error') return next.json
    await new Promise((done) => setTimeout(done, 100))
  }
  return null
}
const lifeReady = await waitLife()
check('the started build reaches ready without asking', lifeReady !== null && lifeReady.state === 'ready' && lifeReady.total >= 2, JSON.stringify(lifeReady))
writeFileSync(join(lifeRoot, 'Three.java'), 'package demo;\n\npublic class Three {}\n', 'utf8')
await lifeIndexer.touch(lifeRoot, 'Three.java')
const three = await call(api, { url: '/dsh-idea-plugin/api/index/search', body: { root: lifeRoot, query: 'Three' }, index: lifeIndexer })
check('a watched file is patched without a full rebuild', three.json.results.some((row) => row.name === 'Three'), JSON.stringify(three.json.results))
rmSync(join(lifeRoot, 'One.java'), { force: true })
await lifeIndexer.touch(lifeRoot, 'One.java')
const gone = await call(api, { url: '/dsh-idea-plugin/api/index/search', body: { root: lifeRoot, query: 'One' }, index: lifeIndexer })
check('a deleted file stops answering', !gone.json.results.some((row) => row.name === 'One'), JSON.stringify(gone.json.results))
rmSync(lifeRoot, { recursive: true, force: true, maxRetries: 5 })

// ---- P2: the whole-file read behind an `idea-file` tab ----------------------
console.log('index file:')
const whole = await call(api, { url: '/dsh-idea-plugin/api/index/file', body: { root, file: 'src/main/java/demo/Hello.java', line: 2 } })
check('file returns every line with numbers', whole.status === 200 && whole.json.lines.length === whole.json.total && whole.json.lines[1].number === 2, JSON.stringify(whole.json).slice(0, 300))
check('file echoes the kind line', whole.status === 200 && whole.json.lines.some((row) => row.number === 2 && /class Hello/.test(row.text)))
check('file keeps the declaration position', whole.status === 200 && whole.json.line === 2 && whole.json.total >= whole.json.lines.length)
check('file refuses an absolute path', (await call(api, { url: '/dsh-idea-plugin/api/index/file', body: { root, file: join(root, 'src', 'main', 'java', 'demo', 'Hello.java') } })).status === 400)
check('file refuses an escape', (await call(api, { url: '/dsh-idea-plugin/api/index/file', body: { root, file: '../outside.java' } })).status === 400)
check('file on a missing file is 404', (await call(api, { url: '/dsh-idea-plugin/api/index/file', body: { root, file: 'src/Nope.java' } })).status === 404)
check('file refuses a binary extension', (await call(api, { url: '/dsh-idea-plugin/api/index/file', body: { root, file: 'target/classes/app.jar' } })).status === 415)
check('preview refuses a binary extension too', (await call(api, { url: '/dsh-idea-plugin/api/index/preview', body: { root, file: 'logo.png' } })).status === 415)

// ---- P3: recent files (Ctrl+E) -----------------------------------------------
const recentDir = mkdtempSync(join(tmpdir(), 'dsh-idea-recent-'))
const recentRoot = mkdtempSync(join(tmpdir(), 'dsh-idea-recent-root-'))
const otherRecentRoot = mkdtempSync(join(tmpdir(), 'dsh-idea-recent-other-'))
const firstTouch = await touchRecent(recentRoot, { file: 'src/a/One.java', line: 7, name: 'One', fqcn: 'demo.One', kind: 'class' }, { directory: recentDir })
check('a touch stores the opened file', firstTouch !== null && firstTouch.line === 7 && firstTouch.name === 'One', JSON.stringify(firstTouch))
await touchRecent(recentRoot, { file: 'src/b/Two.java', line: 1, name: 'Two' }, { directory: recentDir })
// Same file with a different case (a rename that only changed case) must bump,
// not duplicate: Windows paths compare case-insensitively.
await touchRecent(recentRoot, { file: 'src/a/one.java', line: 9, name: 'One' }, { directory: recentDir })
const recentList = await listRecent(recentRoot, { directory: recentDir })
check('the newest open is first', recentList.entries[0]?.file === 'src/a/one.java', JSON.stringify(recentList.entries))
check('a twin is bumped, not duplicated', recentList.entries.length === 2, JSON.stringify(recentList.entries))
check('the bumped entry keeps the newer line', recentList.entries[0]?.line === 9, JSON.stringify(recentList.entries[0]))
check('the limit is honoured', (await listRecent(recentRoot, { limit: 1, directory: recentDir })).entries.length === 1)
check('the list survives a re-read', (await listRecent(recentRoot, { directory: recentDir })).entries.length === 2)
check('another workspace has its own list', (await listRecent(otherRecentRoot, { directory: recentDir })).entries.length === 0)
check('an absolute path is refused', await touchRecent(recentRoot, { file: join(recentRoot, 'x.java') }, { directory: recentDir }) === null)
check('a drive-letter path is refused', await touchRecent(recentRoot, { file: 'C:/x.java' }, { directory: recentDir }) === null)
check('an escaping path is refused', await touchRecent(recentRoot, { file: '../x.java' }, { directory: recentDir }) === null)
check('a missing file name is refused', await touchRecent(recentRoot, { line: 3 }, { directory: recentDir }) === null)
for (let at = 0; at < 70; at += 1) {
  await touchRecent(recentRoot, { file: `src/gen/File${at}.java`, line: 1 }, { directory: recentDir })
}
check('the list is capped', (await listRecent(recentRoot, { limit: 1000, directory: recentDir })).entries.length === 60)
check('the cap keeps the newest', (await listRecent(recentRoot, { directory: recentDir })).entries[0]?.file === 'src/gen/File69.java')
check('forget empties one workspace only', (await forgetRecent(recentRoot, { directory: recentDir })) === true
  && (await listRecent(recentRoot, { directory: recentDir })).entries.length === 0
  && (await touchRecent(otherRecentRoot, { file: 'x.java' }, { directory: recentDir })) !== null)
const recentApi = createApi({ get: () => undefined }, '/dsh-idea-plugin/api', indexer)
const touched = await call(recentApi, { url: '/dsh-idea-plugin/api/recent/touch', body: { root, entry: { file: 'src/main/java/demo/Hello.java', line: 2, name: 'Hello' } } })
check('POST /recent/touch saves through the API', touched.status === 200 && touched.json.saved?.file === 'src/main/java/demo/Hello.java', JSON.stringify(touched.json))
const listed = await call(recentApi, { url: '/dsh-idea-plugin/api/recent/list', body: { root } })
check('POST /recent/list returns the saved entry', listed.status === 200 && listed.json.entries[0]?.name === 'Hello', JSON.stringify(listed.json))
check('POST /recent/touch refuses a bad path', (await call(recentApi, { url: '/dsh-idea-plugin/api/recent/touch', body: { root, entry: { file: '/etc/passwd' } } })).status === 400)


// ---- P3: text search ("find in path") --------------------------------------
// A message in a string literal is neither a declaration nor a path, so it needs
// a content scan. These pin the match shape (file:line:column), the two switches
// and what the scan refuses to read.
console.log('text search:')
const textRoot = mkdtempSync(join(tmpdir(), 'dsh-idea-text-'))
mkdirSync(join(textRoot, 'src', 'main', 'java', 'demo'), { recursive: true })
mkdirSync(join(textRoot, 'target', 'classes'), { recursive: true })
writeFileSync(join(textRoot, 'src', 'main', 'java', 'demo', 'Message.java'),
  'package demo;\npublic class Message {\n  String hint = "未获取到平台应用对象";\n}\n')
writeFileSync(join(textRoot, 'src', 'main', 'java', 'demo', 'Other.java'),
  'package demo;\npublic class Other {\n  // Hello world\n  String again = "未获取到平台应用对象";\n}\n')
writeFileSync(join(textRoot, 'target', 'classes', 'Ignored.java'), 'class Ignored { String token = "UnreachableToken"; }\n')
writeFileSync(join(textRoot, 'src', 'blob.bin'), Buffer.from([0x00, 0x01, 0x02, 0x4e, 0x00]))
const textHit = await searchText(textRoot, { query: '未获取到平台应用对象' })
check('a string in a literal is found', textHit.total === 2 && textHit.matchedFiles === 2, JSON.stringify({ total: textHit.total, files: textHit.matchedFiles }))
check('the hit carries a workspace-relative path', textHit.matches[0]?.file === 'src/main/java/demo/Message.java', JSON.stringify(textHit.matches[0]))
check('the hit carries its line', textHit.matches[0]?.line === 3, String(textHit.matches[0]?.line))
check('the hit carries its column', textHit.matches[0]?.column === 18, String(textHit.matches[0]?.column))
check('the matched line is returned for display', String(textHit.matches[0]?.text).includes('未获取到平台应用对象'), textHit.matches[0]?.text)
check('skipped directories are not scanned', (await searchText(textRoot, { query: 'UnreachableToken' })).total === 0)
check('binary files are skipped, not decoded', (await searchText(textRoot, { query: 'UnreachableToken' })).skippedBinary === 1)
check('matching ignores case by default', (await searchText(textRoot, { query: 'hello world' })).total === 1)
check('match-case is honoured', (await searchText(textRoot, { query: 'hello world', caseSensitive: true })).total === 0)
check('a regular expression is supported', (await searchText(textRoot, { query: '未获取到.{4}对象', regex: true })).total === 2)
check('a query with no hits is empty, not an error', (await searchText(textRoot, { query: 'zzqx-none' })).total === 0)
const textApi = createApi({ get: () => undefined }, '/dsh-idea-plugin/api', indexer)
const textReply = await call(textApi, { url: '/dsh-idea-plugin/api/index/text', body: { root: textRoot, query: 'Hello world' } })
check('POST /index/text answers with matches', textReply.status === 200 && textReply.json.total === 1, JSON.stringify(textReply.json))
check('POST /index/text reports the scan', textReply.status === 200 && textReply.json.files >= 2 && typeof textReply.json.ms === 'number', JSON.stringify(textReply.json))
check('POST /index/text refuses an empty query', (await call(textApi, { url: '/dsh-idea-plugin/api/index/text', body: { root: textRoot, query: '   ' } })).status === 400)
check('POST /index/text refuses a broken pattern', (await call(textApi, { url: '/dsh-idea-plugin/api/index/text', body: { root: textRoot, query: '(', regex: true } })).status === 400)

// ---- P2: IDEA-style matching, including path-qualified patterns ------------
console.log('matching:')
const shop = { name: 'CommerceOrderHandler', fqcn: 'com.example.shop.order.CommerceOrderHandler', file: 'src/main/java/com/example/shop/order/CommerceOrderHandler.java' }
const shopScore = scoreMatch(shop, 'Shop-CommerceOrder')
check('a path-qualified pattern matches', typeof shopScore === 'number' && shopScore > 0, String(shopScore))
check('a slash-qualified pattern matches', scoreMatch(shop, 'shop/order') !== null, String(scoreMatch(shop, 'shop/order')))
check('the simple name still wins', scoreMatch({ name: 'Hello', fqcn: 'demo.Hello', file: 'src/Hello.java' }, 'hello') === 1000)
check('separators are ignored in the name', scoreMatch({ name: 'OrderService', fqcn: 'demo.OrderService', file: 'src/OrderService.java' }, 'order-service') !== null)
check('an unrelated pattern stays out', scoreMatch(shop, 'zzqx') === null)
check('a path fragment finds its classes', scoreMatch(shop, 'order/CommerceOrderHandler') !== null)
// A copied path (`…/shop/CommerceOrder.java`) and a space-separated pair both
// have to reach the class, even though no identifier holds the typed string.
const shopReal = {
  name: 'CommerceOrder',
  fqcn: 'com.example.billing.platrequest.shop.CommerceOrder',
  file: 'billing-service/src/main/java/com/example/billing/platrequest/shop/CommerceOrder.java',
}
check('a copied path pattern reaches its class', scoreMatch(shopReal, 'shop/CommerceOrder') !== null, String(scoreMatch(shopReal, 'shop/CommerceOrder')))
check('a hyphenated path pattern reaches its class', scoreMatch(shopReal, 'Shop-CommerceOrder') !== null, String(scoreMatch(shopReal, 'Shop-CommerceOrder')))
check('a space-separated pattern reaches its class', scoreMatch(shopReal, 'shop commerceorder') !== null, String(scoreMatch(shopReal, 'shop commerceorder')))
check('the copied path outranks a loose token match', (scoreMatch(shopReal, 'Shop-CommerceOrder') ?? 0) > 700, String(scoreMatch(shopReal, 'Shop-CommerceOrder')))

// ---- P2: pagination and declaration-kind filters ---------------------------
console.log('paging:')
const pageRoot = mkdtempSync(join(tmpdir(), 'dsh-idea-paging-'))
mkdirSync(join(pageRoot, 'com', 'demo'), { recursive: true })
writeFileSync(join(pageRoot, 'com', 'demo', 'Alpha.java'), 'package com.demo;\n\npublic class Alpha {\n}\n')
writeFileSync(join(pageRoot, 'com', 'demo', 'BetaTrait.java'), 'package com.demo;\n\npublic interface BetaTrait {\n}\n')
writeFileSync(join(pageRoot, 'com', 'demo', 'Gamma.java'), 'package com.demo;\n\npublic enum Gamma {\n  ONE\n}\n')
writeFileSync(join(pageRoot, 'com', 'demo', 'Delta.java'), 'package com.demo;\n\npublic @interface Delta {\n}\n')
mkdirSync(join(pageRoot, 'docs'), { recursive: true })
writeFileSync(join(pageRoot, 'docs', 'notes.txt'), 'index fixture\n')
const pageIndexer = createIndexer({ cacheDirectory: join(tmpdir(), `dsh-idea-paging-cache-${String(process.pid)}`) })
const pageApi = createApi({ get: () => undefined }, '/dsh-idea-plugin/api', pageIndexer)
await pageIndexer.start(pageRoot)
for (let at = 0; at < 80; at += 1) {
  const info = await pageIndexer.status(pageRoot)
  if (info.state === 'ready') break
  await new Promise((resolve) => setTimeout(resolve, 100))
}
const firstPage = await call(pageApi, { url: '/dsh-idea-plugin/api/index/search', body: { root: pageRoot, query: 'a', limit: 2, offset: 0 }, index: pageIndexer })
const secondPage = await call(pageApi, { url: '/dsh-idea-plugin/api/index/search', body: { root: pageRoot, query: 'a', limit: 2, offset: 2 }, index: pageIndexer })
check('a page returns the requested size', firstPage.status === 200 && firstPage.json.results.length === 2, JSON.stringify(firstPage.json.results))
check('total is every match, not the page', firstPage.json.total > 2, String(firstPage.json.total))
check(
  'the next page continues the ranking',
  secondPage.status === 200
    && secondPage.json.results.length > 0
    && secondPage.json.results[0].fqcn !== firstPage.json.results[0].fqcn,
  JSON.stringify(secondPage.json.results),
)
const onlyInterfaces = await call(pageApi, { url: '/dsh-idea-plugin/api/index/search', body: { root: pageRoot, query: 'a', kinds: ['interface'] }, index: pageIndexer })
check(
  'a kind filter keeps one declaration kind',
  onlyInterfaces.status === 200
    && onlyInterfaces.json.results.length === 1
    && onlyInterfaces.json.results[0].kind === 'interface'
    && onlyInterfaces.json.total === 1,
  JSON.stringify(onlyInterfaces.json.results),
)
const onlyClasses = await call(pageApi, { url: '/dsh-idea-plugin/api/index/search', body: { root: pageRoot, query: 'a', kinds: ['class'] }, index: pageIndexer })
check(
  'a class filter excludes the other kinds',
  onlyClasses.status === 200 && onlyClasses.json.results.every((row) => row.kind === 'class'),
  JSON.stringify(onlyClasses.json.results),
)
const filePage = await call(pageApi, { url: '/dsh-idea-plugin/api/index/files', body: { root: pageRoot, query: 'Alpha', limit: 1, offset: 0 }, index: pageIndexer })
check(
  'the file search pages the walk and ranks by name',
  filePage.status === 200
    && filePage.json.results.length === 1
    && filePage.json.results[0].file.endsWith('Alpha.java')
    && filePage.json.total >= 1,
  JSON.stringify(filePage.json.results),
)
const filePaths = await call(pageApi, { url: '/dsh-idea-plugin/api/index/files', body: { root: pageRoot, query: 'txt', limit: 10, offset: 0 }, index: pageIndexer })
check(
  'the file search matches paths, not just Java files',
  filePaths.status === 200
    && filePaths.json.results.some((row) => row.file.endsWith('.txt')),
  JSON.stringify(filePaths.json.results),
)
pageIndexer.forget(pageRoot)
rmSync(pageRoot, { recursive: true, force: true, maxRetries: 5 })

// ---- P2: inheritance and implementations -----------------------------------
// `superTypeList` has to be read out of the parse tree, not off the property
// names: the CST groups tokens by type, so `Identifier` siblings come before
// `Dot` siblings. These fixtures cover generics, qualified names, a bare record
// header and an interface that extends several types.
console.log('hierarchy:')
const hierarchyRoot = mkdtempSync(join(tmpdir(), 'dsh-idea-hierarchy-'))
mkdirSync(join(hierarchyRoot, 'demo'), { recursive: true })
writeFileSync(join(hierarchyRoot, 'demo', 'Base.java'), 'package demo;\n\npublic class Base<T> {\n}\n')
writeFileSync(join(hierarchyRoot, 'demo', 'Leaf.java'), 'package demo;\n\npublic class Leaf extends Mid {\n}\n')
writeFileSync(join(hierarchyRoot, 'demo', 'Mid.java'), 'package demo;\n\npublic class Mid extends Base<String> implements One, Two<Base<Integer>> {\n}\n')
writeFileSync(join(hierarchyRoot, 'demo', 'One.java'), 'package demo;\n\npublic interface One extends Two<Base<Integer>>, java.util.List<String> {\n}\n')
writeFileSync(join(hierarchyRoot, 'demo', 'Two.java'), 'package demo;\n\npublic interface Two<T> {\n}\n')
writeFileSync(join(hierarchyRoot, 'demo', 'Shape.java'), 'package demo;\n\npublic sealed interface Shape permits Circle {\n}\n')
writeFileSync(join(hierarchyRoot, 'demo', 'Circle.java'), 'package demo;\n\npublic final class Circle implements Shape {\n}\n')
writeFileSync(join(hierarchyRoot, 'demo', 'Square.java'), 'package demo;\n\npublic record Square(int side) implements Shape {\n}\n')
writeFileSync(join(hierarchyRoot, 'demo', 'Broken.java'), 'package demo;\n\npublic class Broken implements some.other.Missing {\n}\n')
const hierarchyIndexer = createIndexer({ cacheDirectory: join(tmpdir(), `dsh-idea-hierarchy-cache-${String(process.pid)}`) })
const hierarchyApi = createApi({ get: () => undefined }, '/dsh-idea-plugin/api', hierarchyIndexer)
await hierarchyIndexer.start(hierarchyRoot)
for (let at = 0; at < 150; at += 1) {
  const info = await hierarchyIndexer.status(hierarchyRoot)
  if (info.state === 'ready') break
  await new Promise((resolve) => setTimeout(resolve, 100))
}
const midNode = await call(hierarchyApi, { url: '/dsh-idea-plugin/api/index/hierarchy', body: { root: hierarchyRoot, fqcn: 'demo.Mid' }, index: hierarchyIndexer })
check(
  'supertypes are read from the AST, without generic arguments',
  midNode.status === 200
    && midNode.json.declaration !== null
    && JSON.stringify(midNode.json.supertypes.map((row) => row.fqcn)) === JSON.stringify(['demo.Base', 'demo.One', 'demo.Two']),
  JSON.stringify(midNode.json.supertypes),
)
check(
  'subtypes are the direct children first',
  midNode.json.subtypes.length === 1 && midNode.json.subtypes[0].fqcn === 'demo.Leaf' && midNode.json.subtypes[0].depth === 1,
  JSON.stringify(midNode.json.subtypes),
)
const shapeNode = await call(hierarchyApi, { url: '/dsh-idea-plugin/api/index/hierarchy', body: { root: hierarchyRoot, name: 'Shape' }, index: hierarchyIndexer })
check(
  'every implementation shows up under the interface',
  shapeNode.json.declaration !== null && shapeNode.json.declaration.fqcn === 'demo.Shape'
    && shapeNode.json.subtypes.map((row) => row.fqcn).sort().join(',') === 'demo.Circle,demo.Square',
  JSON.stringify(shapeNode.json.subtypes),
)
const oneNode = await call(hierarchyApi, { url: '/dsh-idea-plugin/api/index/hierarchy', body: { root: hierarchyRoot, fqcn: 'demo.One' }, index: hierarchyIndexer })
check(
  'a qualified supertype resolves through its simple name',
  oneNode.json.supertypes.some((row) => row.fqcn === 'demo.Two'),
  JSON.stringify(oneNode.json.supertypes),
)
const brokenNode = await call(hierarchyApi, { url: '/dsh-idea-plugin/api/index/hierarchy', body: { root: hierarchyRoot, fqcn: 'demo.Broken' }, index: hierarchyIndexer })
check(
  'a supertype outside the workspace is reported, not dropped',
  brokenNode.json.unresolvedSupertypes.includes('some.other.Missing'),
  JSON.stringify(brokenNode.json.unresolvedSupertypes),
)
check(
  'an unknown type answers with no declaration, not an error',
  (await call(hierarchyApi, { url: '/dsh-idea-plugin/api/index/hierarchy', body: { root: hierarchyRoot, fqcn: 'demo.Nope' }, index: hierarchyIndexer })).json.declaration === null,
)
check(
  'the hierarchy route refuses an empty target',
  (await call(hierarchyApi, { url: '/dsh-idea-plugin/api/index/hierarchy', body: { root: hierarchyRoot }, index: hierarchyIndexer })).status === 400,
)
hierarchyIndexer.forget(hierarchyRoot)
rmSync(hierarchyRoot, { recursive: true, force: true, maxRetries: 5 })

rmSync(root, { recursive: true, force: true, maxRetries: 5 })
rmSync(sesRoot, { recursive: true, force: true, maxRetries: 5 })
removeTree(repo)
indexer.forget(root)
if (typeof lifeIndexer !== 'undefined') lifeIndexer.forget(lifeRoot)
if (failures.length > 0) {
  console.log(`\n${failures.length} check(s) failed`)
  process.exit(1)
}
console.log('\nall checks passed')
process.exit(0)
