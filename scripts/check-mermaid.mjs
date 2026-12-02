// Render every ```mermaid block in a markdown file through mermaid.ink and report
// whether the server could parse it. Usage: node scripts/check-mermaid.mjs <file>
import { readFileSync } from 'node:fs'

const file = process.argv[2] ?? 'README.md'
const text = readFileSync(file, 'utf8')
const blocks = [...text.matchAll(/```mermaid\r?\n([\s\S]*?)```/g)].map((m) => m[1])

if (blocks.length === 0) {
  console.log('no mermaid blocks in', file)
  process.exit(1)
}

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_')

for (const [at, block] of blocks.entries()) {
  const first = block.trim().split('\n')[0]
  let verdict = 'unknown'
  let detail = ''
  try {
    const reply = await fetch(`https://mermaid.ink/svg/${b64(block)}`, { redirect: 'follow' })
    const body = await reply.text()
    // Mermaid's stylesheet mentions `.error-icon` in every diagram, so only the
    // rendered error graphic itself counts as a failure.
    if (/Syntax error in text|Parse error on line|aria-roledescription="error"/i.test(body)) {
      verdict = 'FAIL'
      const message = body.match(/Parse error on line[\s\S]{0,400}|Syntax error in text[\s\S]{0,200}/)
      detail = message ? message[0].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : body.slice(0, 300)
    } else if (reply.ok && body.includes('<svg')) {
      verdict = 'ok'
    } else {
      verdict = `http ${reply.status}`
      detail = body.slice(0, 200)
    }
  } catch (cause) {
    verdict = 'network'
    detail = String(cause && cause.message ? cause.message : cause)
  }
  console.log(`${verdict.padEnd(8)} block ${at + 1} (${first}) ${detail}`)
}
