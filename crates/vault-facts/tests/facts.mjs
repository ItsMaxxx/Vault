// What the website finds in notes, for whoever wants to compare. Writes a list of [path, text, facts].
// Usage: node facts.mjs <web folder> <script> <number of random notes> [folder with notes]
import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createContext, runInContext } from 'node:vm'

const [web, script, count, folder] = process.argv.slice(2)
const { runnerImport } = await import(pathToFileURL(createRequire(join(resolve(web), 'package.json')).resolve('vite')))
const load = async file => (await runnerImport(join(resolve(web), file), { root: web, configFile: false, logLevel: 'error' })).module
const { read, startRead } = await load('src/facts.ts')
const { randomNotes } = await load('tests/random.ts')
const context = createContext({})
runInContext(readFileSync(script, 'utf8'), context)

const notes = randomNotes(Number(count), Number(process.env.FIRST ?? 7)).map((text, i) => [`${i}.md`, text])
if (folder) for (const path of readdirSync(folder, { recursive: true })) {
  if (/\.(md|base)$/.test(path)) notes.push([path, readFileSync(join(folder, path), 'utf8').replace(/^\ufeff/, '').replaceAll('\r\n', '\n')])
}
process.stdout.write(JSON.stringify(notes.map(([path, text]) => {
  // As index.ts does it in the browser.
  const base = path.endsWith('.base'), parse = startRead(text, base)
  let tree = null
  while (parse && !(tree = parse.advance()));
  const facts = JSON.stringify(read(text, tree, base))
  if (context.facts(path, text) !== facts) throw new Error('The built script is not the one of these sources. Build the website for the tests again.')
  return [path, text, facts]
})))
