import { readFile } from 'node:fs/promises'
import { createContext, runInContext } from 'node:vm'
import { read, startRead } from '../src/facts'
import { insideLink, obsidianMarkdown, walk } from '../src/markdown'
import { tagName } from '../src/tags'
import { expect, test } from './fixture'
import { randomNotes } from './random'

const facts = (text: string, base = false) => {
  const parse = startRead(text, base)
  let tree = null
  while (parse && !(tree = parse.advance()));
  return read(text, tree, base)
}

test.beforeEach(({}, { project }) => test.skip(project.name === 'phone'))

test('the index knows exactly the tags that the editor draws, although it reads less', () => {
  let found = 0
  for (const text of randomNotes(10_000)) {
    const drawn: object[] = []
    walk(obsidianMarkdown.language.parser.parse(text), 0, text.length, ({ name, from, to, node }) => {
      if (name === 'Tag' && !insideLink(node)) drawn.push({ from, to, name: tagName(text.slice(from, to)) })
    }, (from, to) => text.slice(from, to))
    expect(JSON.stringify(facts(text).tags), text).toBe(JSON.stringify(drawn))
    found += drawn.length
  }
  expect(found).toBeGreaterThan(3000)
})

test('what the server runs needs no browser, finds the same, and is not kept on the devices', async () => {
  const context = createContext({})
  runInContext(await readFile('dist-test/server/facts.js', 'utf8'), context)
  const own = (path: string, text: string): string => runInContext('facts', context)(path, text)
  for (const text of randomNotes(3000, 6)) expect(own('a.md', text), text).toBe(JSON.stringify(facts(text)))
  expect(own('Tee.BASE', '#a [[b]]')).toBe('{"links":[],"tags":[],"aliases":[],"properties":[]}')
  const worker = await readFile('dist-test/sw.js', 'utf8')
  expect(worker).toContain('/assets/index-')
  expect(worker).not.toContain('facts.js')
})
