/**
 * Checks the search shortcut against the real client-shortcuts rules.
 *
 * `ctx.shortcuts.register` throws for four reasons (duplicate id, reserved
 * combination, browser-unsupported Web binding, overlap with another command).
 * Two of them shipped as real failures before:
 *
 * - `web:linux` with primary+shift is rejected by `bindingIssue` →
 *   `unsupported-browser`, and one bad profile rejects the whole command.
 * - primary+KeyN (plain Ctrl+N) collides with the built-in `session.new`
 *   command, which owns Ctrl+N on every desktop profile and ⌘⌥N on the Web.
 *
 * The predicates below are copied from
 * `@deepseek-ai/dsh-client-shortcuts/lib/client.js` (`bindingIssue`,
 * `isWebBindingAllowed`). They are deliberately duplicated: the package exposes
 * no test seam, and a silent rule change should fail this script, not the app.
 */

import { readFileSync } from 'node:fs'

/** Web bindings the browser runtime accepts (`isWebBindingAllowed`). */
function isWebBindingAllowed(binding, platform) {
  if (binding.secondCode !== undefined) return false
  if (platform === 'windows' || platform === 'macos') {
    if (binding.modifiers.length >= 3) return true
    const primary = platform === 'macos' ? 'meta' : 'control'
    if (binding.modifiers.length === 1
      && (['Comma', 'Backslash'].includes(binding.code) && binding.modifiers[0] === primary
        || binding.code === 'Backquote' && binding.modifiers[0] === 'control')) return true
    if (binding.modifiers.length === 2
      && binding.modifiers.includes(primary)
      && (binding.modifiers.includes('alt') || binding.modifiers.includes('shift'))) return true
  }
  // The remaining Web profiles (linux) only allow these three spellings.
  const allowed = [
    { code: 'Slash', modifiers: ['primary'] },
    { code: 'Comma', modifiers: ['primary', 'shift'] },
    { code: 'Period', modifiers: ['primary', 'shift'] },
  ]
  return allowed.some((candidate) => key(candidate, platform) === key(binding, platform))
}

/** Expand `primary` into the device modifier, as `normalizeBinding` does. */
function normalize(binding, platform) {
  const primary = platform === 'macos' ? 'meta' : 'control'
  return {
    ...binding,
    modifiers: binding.modifiers.map((value) => (value === 'primary' ? primary : value)),
  }
}

/** Stable spelling of one binding with `primary` expanded for the platform. */
function key(binding, platform) {
  const primary = platform === 'macos' ? 'meta' : 'control'
  const modifiers = binding.modifiers.map((value) => (value === 'primary' ? primary : value)).sort()
  return `${modifiers.join('+')}+${binding.code}`
}

/** Why a binding is rejected, or null when it is acceptable (`bindingIssue`). */
function bindingIssue(binding, runtime, platform) {
  const { code, modifiers } = binding
  if (runtime === 'desktop' && (platform === 'windows' || platform === 'macos')) return null
  if (binding.secondCode !== undefined) return 'unsupported-key'
  if (modifiers.length === 0 || modifiers.every((modifier) => modifier === 'shift')) return 'modifier-required'
  if ((platform === 'windows' || platform === 'macos') && modifiers.length >= 3) return null
  if (runtime === 'web' && (platform === 'windows' || platform === 'macos') && isWebBindingAllowed(binding, platform)) return null
  const primary = modifiers.includes(platform === 'macos' ? 'meta' : 'control')
  if (['Escape', 'Tab', 'Space', 'Backspace', 'Delete', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(code)
    || code === 'Enter' && !modifiers.includes('alt')
    || primary && ['KeyC', 'KeyV', 'KeyX', 'KeyZ', 'KeyY', 'KeyQ', 'KeyH'].includes(code)
    || primary && code === 'KeyA' && !modifiers.includes('shift')
    || platform !== 'macos' && (modifiers.includes('meta') || modifiers.includes('alt') && ['F4', 'F2'].includes(code))
    || platform === 'macos' && modifiers.includes('control') && modifiers.includes('meta')
    || platform === 'macos' && modifiers.includes('alt') && !primary) return 'reserved'
  if (runtime === 'web' && !isWebBindingAllowed(binding, platform)) return 'unsupported-browser'
  return null
}

/** The declaration `client.js` registers, duplicated here so the check is honest. */
const defaults = {
  'desktop:windows': { code: 'KeyN', modifiers: ['primary', 'shift'] },
  'desktop:macos': { code: 'KeyN', modifiers: ['primary', 'shift'] },
  'desktop:linux': { code: 'KeyN', modifiers: ['primary', 'shift'] },
  'web:windows': { code: 'KeyN', modifiers: ['primary', 'shift'] },
  'web:macos': { code: 'KeyN', modifiers: ['primary', 'shift'] },
}

/**
 * Chords the shipped commands already own (`session.new`, in
 * `@deepseek-ai/dsh-client-ui-workspace/lib/client.js`: KeyN with desktop
 * `['primary']` and the Web `['primary', 'alt']`).
 */
const ownedChords = [
  { runtime: 'desktop', platform: 'windows', binding: { code: 'KeyN', modifiers: ['primary'] } },
  { runtime: 'desktop', platform: 'macos', binding: { code: 'KeyN', modifiers: ['primary'] } },
  { runtime: 'desktop', platform: 'linux', binding: { code: 'KeyN', modifiers: ['primary'] } },
  { runtime: 'web', platform: 'windows', binding: { code: 'KeyN', modifiers: ['primary', 'alt'] } },
  { runtime: 'web', platform: 'macos', binding: { code: 'KeyN', modifiers: ['primary', 'alt'] } },
]

let failures = 0
function check(label, condition, detail = '') {
  if (condition) {
    console.log(`  ok  ${label}`)
    return
  }
  failures += 1
  console.log(`  FAIL ${label}${detail === '' ? '' : ` — ${detail}`}`)
}

console.log('search shortcut vs client-shortcuts rules')
for (const platform of ['windows', 'macos', 'linux']) {
  const desktop = defaults[`desktop:${platform}`]
  check(`desktop:${platform} registers`, bindingIssue(normalize(desktop, platform), 'desktop', platform) === null, String(bindingIssue(normalize(desktop, platform), 'desktop', platform)))
  const web = defaults[`web:${platform}`]
  if (web === undefined) {
    check(`web:${platform} stays unbound (omitted is legal)`, true)
    continue
  }
  check(`web:${platform} is a supported browser binding`, bindingIssue(normalize(web, platform), 'web', platform) === null, String(bindingIssue(normalize(web, platform), 'web', platform)))
}

// Regression guard: the first version bound web:linux and lost the whole command.
check('regression: web:linux primary+shift is rejected by the browser rules',
  isWebBindingAllowed(normalize({ code: 'KeyN', modifiers: ['primary', 'shift'] }, 'linux'), 'linux') === false)
check('regression: web:windows primary+shift is accepted',
  isWebBindingAllowed(normalize({ code: 'KeyN', modifiers: ['primary', 'shift'] }, 'windows'), 'windows') === true)

// The collision that shipped second: plain Ctrl+N belongs to `session.new`.
for (const owned of ownedChords) {
  const mine = defaults[`${owned.runtime}:${owned.platform}`]
  if (mine === undefined) continue
  check(`no collision with session.new on ${owned.runtime}:${owned.platform}`,
    key(normalize(mine, owned.platform), owned.platform) !== key(normalize(owned.binding, owned.platform), owned.platform),
    `${key(normalize(mine, owned.platform), owned.platform)} is taken`)
}

// Keep the copy honest: the declaration must still be the one in client.js.
const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
check('client.js still declares Ctrl+Shift+N on desktop',
  /'desktop:windows': \{ code: 'KeyN', modifiers: \['primary', 'shift'\] \}/.test(source))

// Ctrl+Shift+F ("find in path") follows the same rules. The Web table is limited
// to the browser-approved spellings, so only windows and macos carry it: a
// primary+shift KeyF on web:linux would reject the command on that profile.
const textDefaults = {
  'desktop:windows': { code: 'KeyF', modifiers: ['primary', 'shift'] },
  'desktop:macos': { code: 'KeyF', modifiers: ['primary', 'shift'] },
  'desktop:linux': { code: 'KeyF', modifiers: ['primary', 'shift'] },
  'web:windows': { code: 'KeyF', modifiers: ['primary', 'shift'] },
  'web:macos': { code: 'KeyF', modifiers: ['primary', 'shift'] },
}
for (const platform of ['windows', 'macos', 'linux']) {
  const desktop = textDefaults[`desktop:${platform}`]
  check(`text: desktop:${platform} registers`, bindingIssue(normalize(desktop, platform), 'desktop', platform) === null, String(bindingIssue(normalize(desktop, platform), 'desktop', platform)))
  const web = textDefaults[`web:${platform}`]
  if (web === undefined) {
    check(`text: web:${platform} stays unbound (omitted is legal)`, true)
    continue
  }
  check(`text: web:${platform} is a supported browser binding`, bindingIssue(normalize(web, platform), 'web', platform) === null, String(bindingIssue(normalize(web, platform), 'web', platform)))
}
check('text: client.js still declares Ctrl+Shift+F on desktop',
  /'desktop:windows': \{ code: 'KeyF', modifiers: \['primary', 'shift'\] \}/.test(source))

if (failures > 0) {
  console.log(`\n${failures} check(s) failed`)
  process.exitCode = 1
} else {
  console.log('\nall shortcut checks passed')
}
