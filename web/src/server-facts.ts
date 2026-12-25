import { read, startRead } from './facts'
import { isBase } from './paths'

// What the server runs to know the links, tags and properties of all notes: this file with everything it needs becomes
// `server/facts.js`. There is no browser around it, and no Intl.

/** Links, tags, aliases and properties of a note as JSON. */
function facts(path: string, text: string): string {
  const base = isBase(path)
  const parse = startRead(text, base)
  let tree = null
  while (parse && !(tree = parse.advance()));
  return JSON.stringify(read(text, tree, base))
}
Object.assign(globalThis, { facts })
