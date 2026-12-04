#!/usr/bin/env node
// new-run.mjs — create one run directory for the requirement-delivery skill.
//
//   node new-run.mjs <slug> [--title "…"] [--date YYYYMMDD] [--root <dir>] [--force] [--list]
//
// Copies templates/*.md into <root>/<yyyyMMdd>-<slug>/ and fills {{DATE}}, {{SLUG}}, {{TITLE}}.
// Never overwrites an existing run unless --force is given.

import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SKILL_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const HELP = `用法: node new-run.mjs <slug> [选项]

  <slug>            kebab-case 短名，例如 index-latency
  --title <文本>    这次需求的一句话标题（默认用 slug）
  --date YYYYMMDD   日期前缀（默认今天）
  --root <目录>     落点（默认 <skill>/runs）
  --force           目标已存在时覆盖模板文件
  --list            只列出现有 run，不新建`

const args = process.argv.slice(2)
const options = { title: '', date: '', root: '', force: false, list: false }
const positional = []

for (let at = 0; at < args.length; at += 1) {
  const arg = args[at]
  if (arg === '--force') options.force = true
  else if (arg === '--list') options.list = true
  else if (arg === '--help' || arg === '-h') {
    console.log(HELP)
    process.exit(0)
  } else if (arg === '--title' || arg === '--date' || arg === '--root') {
    const value = args[at + 1]
    if (value === undefined || value.startsWith('--')) fail(`${arg} 需要参数`)
    if (arg === '--title') options.title = value
    if (arg === '--date') options.date = value
    if (arg === '--root') options.root = value
    at += 1
  } else if (arg.startsWith('--')) fail(`未知选项 ${arg}`)
  else positional.push(arg)
}

if (options.date !== '' && !/^\d{8}$/.test(options.date)) fail('--date 需要 8 位数字，例如 20261204')

const runsDir = resolve(options.root === '' ? join(SKILL_DIR, 'runs') : options.root)

if (options.list) {
  const entries = existsSync(runsDir) ? await readdir(runsDir, { withFileTypes: true }) : []
  const runs = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort().reverse()
  console.log(runs.length === 0 ? `${runsDir} 下还没有 run` : runs.join('\n'))
  process.exit(0)
}

const slug = positional[0]
if (slug === undefined) {
  console.error(HELP)
  process.exit(1)
}
if (!SLUG.test(slug)) fail(`slug 必须是 kebab-case（小写字母/数字/连字符）: ${slug}`)
if (positional.length > 1) fail(`多余的参数: ${positional.slice(1).join(' ')}`)

const date = options.date === '' ? stamp(new Date()) : options.date
const target = join(runsDir, `${date}-${slug}`)
const templates = join(SKILL_DIR, 'templates')
const files = (await readdir(templates)).filter((name) => name.endsWith('.md')).sort()

if (files.length === 0) fail(`没有找到模板: ${templates}`)
if (existsSync(target) && !options.force) {
  fail(`已存在: ${target}\n要覆盖模板请加 --force，或换一个 slug`)
}

await mkdir(target, { recursive: true })
const filled = { '{{DATE}}': date, '{{SLUG}}': slug, '{{TITLE}}': options.title === '' ? slug : options.title }

for (const name of files) {
  const source = join(templates, name)
  const body = await readFile(source, 'utf8')
  const text = Object.entries(filled).reduce((text, [key, value]) => text.split(key).join(value), body)
  if (text === body) {
    // Templates that do not mention a placeholder are copied verbatim.
    await copyFile(source, join(target, name))
  } else {
    await writeFile(join(target, name), text)
  }
}

console.log(`已创建 ${target}`)
console.log('')
for (const name of files) console.log(`  ${name}`)
console.log('')
console.log('下一步（第 1 拍）：填 00-goal.md —— 目标一句话、AC-1..n（带证据类型）、非目标、代码地图（file:line）、待问。')
console.log('过拍后再填 01-scope.md；第 3 拍填 02-tests.md；之后才可以派子agent走查（reasoning_effort: high）。')

function stamp(when) {
  const year = String(when.getFullYear())
  const month = String(when.getMonth() + 1).padStart(2, '0')
  const day = String(when.getDate()).padStart(2, '0')
  return `${year}${month}${day}`
}

function fail(message) {
  console.error(message)
  process.exit(1)
}
