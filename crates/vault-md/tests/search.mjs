// The search of the website, for whoever wants to compare. Reads JSON from standard input and writes JSON.
// Usage: node search.mjs <web folder> signs | found | order
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const [web, what] = process.argv.slice(2)
const { runnerImport } = await import(pathToFileURL(createRequire(join(resolve(web), 'package.json')).resolve('vite')))
const load = async file => (await runnerImport(join(resolve(web), file), { root: web, configFile: false, logLevel: 'error' })).module
const input = async () => { let all = ''; for await (const piece of process.stdin.setEncoding('utf8')) all += piece; return JSON.parse(all) }

if (what === 'signs') {
  // Every sign there is, if folding changes it. Those that this version of Unicode does not know yet are left out.
  const { accented, fold } = await load('src/fold.ts')
  const signs = {}, unknown = []
  for (let code = 0; code <= 0x10ffff; code++) {
    if (code >= 0xd800 && code < 0xe000) continue
    const sign = String.fromCodePoint(code)
    if (/\p{Cn}/u.test(sign)) unknown.push(code)
    const { text, origin } = fold(`${sign}x`), marked = accented(sign)
    if (text !== `${sign}x` || marked !== undefined || /\s/.test(sign)) signs[code] = [text, origin(text.length - 1), marked ?? null, /\s/.test(sign)]
  }
  process.stdout.write(JSON.stringify({ unicode: process.versions.unicode, signs, unknown }))
} else if (what === 'found') {
  const { found } = await load('tests/found.ts')
  process.stdout.write(JSON.stringify((await input()).map(found)))
} else {
  const { compareTitles } = await load('src/match.ts')
  process.stdout.write(JSON.stringify((await input()).map(([a, b]) => Math.sign(compareTitles(a, b)))))
}
