/**
 * dsh-idea-plugin host half.
 *
 * Mounts one `webServer` prefix route carrying the plugin's JSON API and nothing
 * else: all UI lives in the browser half, all filesystem work happens here.
 *
 * Two framework details drive the shape of this file (same reasons as `dsh-ide`):
 *
 * - **Service readiness.** `webServer` is provided *asynchronously*, so a plain
 *   `ctx.get('webServer')` inside `apply` reads `undefined` and the route is
 *   never mounted. Declaring it in this plugin's own `inject` is the other
 *   extreme: the Electron desktop composition disables that row outright, so the
 *   plugin would sit PENDING forever there. `ctx.inject(deps, callback)` is the
 *   documented middle path.
 * - **Effect ownership.** Everything registered inside that callback belongs to
 *   *the callback's* fiber, so it must be `scope.effect(...)`.
 */
import { createApi } from './api.js'
import { setExecutableOverride } from './executables.js'
import { createIndexer } from './indexer.js'
import { environment } from './preflight.js'

/** Plugin identity for the cordis row. */
export const name = 'dsh-idea-plugin'

/**
 * Route prefix for the JSON API.
 *
 * A build-time constant mirrored by `client.js`. It is deliberately not a
 * `Config` field: the browser half cannot read host config, so a patch that
 * moved one half would silently desync them.
 */
export const API_PREFIX = '/dsh-idea-plugin/api'

/**
 * Start the index for every session workspace, so the first launch of the
 * plugin begins the build on its own (IDEA indexes the project on open, not on
 * the first search). The sessions seam is read defensively: the listing method
 * has differed between DSH releases, and a missing one must not break `apply`.
 * @param {any} ctx
 * @param {{ start: (root: string) => Promise<unknown> }} indexer
 * @param {any} scope
 */
async function warmWorkspaces(ctx, indexer, scope) {
  const sessions = scope.get('sessions') ?? ctx.get('sessions')
  if (sessions === undefined) return
  const list = typeof sessions.list === 'function'
    ? () => sessions.list()
    : typeof sessions.entries === 'function'
      ? () => Array.from(sessions.entries())
      : null
  if (list === null) return
  // Only the current project is indexed on enable, like an IDE opening one
  // project: indexing every historical workspace would start several heavy
  // builds at once.
  const items = list() ?? []
  const latest = items[items.length - 1]
  const header = latest?.header ?? latest
  if (typeof header?.cwd === 'string' && header.cwd !== '') void indexer.start(header.cwd).catch(() => {})
}

/**
 * Mount the host half.
 * @param {any} ctx - host context.
 * @param {{ gitPath?: string }} [config] - row config from `cordis.patch.yml`.
 */
export function apply(ctx, config) {
  // A pinned git wins over every other lookup (`executables.js`): the one knob a
  // user needs when the host's PATH does not show the git their terminal uses.
  setExecutableOverride('git', config?.gitPath)
  ctx.inject(['fs', 'webServer'], (scope) => {
    const webServer = scope.get('webServer')
    if (webServer === undefined) {
      ctx.logger?.warn(`[${name}] no webServer service: the browser half cannot reach this host half`)
      return
    }
    if (scope.get('connection') === undefined) {
      ctx.logger?.warn(`[${name}] no connection service: the API route will refuse every request (no authentication available)`)
    }
    const indexer = createIndexer()
    const api = createApi(ctx, API_PREFIX, indexer)
    scope.effect(() => webServer.register({
      kind: 'prefix',
      path: API_PREFIX,
      handler: (request, response) => api.handle(request, response),
    }), `${name}: api route`)
    // Disabling or reloading the plugin must stop the recursive watchers and the
    // fallback pollers; otherwise every reload leaves a fresh set behind.
    scope.effect(() => () => indexer.dispose(), `${name}: indexer lifetime`)
    // Say up front what this install is missing, so a broken environment shows in
    // the log at enable time instead of surfacing as an empty panel later.
    void environment(ctx, indexer).then((report) => {
      for (const check of report.checks) {
        if (check.status === 'ok') continue
        const detail = Object.entries(check.data).map(([key, value]) => `${key}=${String(value)}`).join(' ')
        ctx.logger?.warn(`[${name}] environment: ${check.id} (${check.status})${detail === '' ? '' : ` ${detail}`}${check.fix === undefined ? '' : ` → ${check.fix}`}`)
      }
      if (report.ok) ctx.logger?.info(`[${name}] environment ok (node ${report.node}, ${report.platform})`)
    }).catch((cause) => ctx.logger?.warn(`[${name}] preflight failed: ${String(cause)}`))
    // IDEA behaviour: enabling the plugin starts indexing what it indexed last
    // time, in the background, before anyone opens the panel. `warm()` covers the
    // roots of the previous run and `warmWorkspaces()` the project open right now;
    // they can name the same root, and the indexer's per-root single-flight makes
    // that one reconcile rather than two walks.
    void indexer.warm().catch((cause) => ctx.logger?.warn(`[${name}] warm index failed: ${String(cause)}`))
    void warmWorkspaces(ctx, indexer, scope).catch((cause) => ctx.logger?.warn(`[${name}] warm workspace failed: ${String(cause)}`))
    ctx.logger?.info(`[${name}] api mounted at ${API_PREFIX}`)
  })
}

