import { fold } from './fold'
import { known, readOf } from './index'
import { judge, places, Query, tagged, wordOf } from './match'
import { byTitle, findNote, isBase, nameKey } from './notes'
import { isFile } from './render'
import { embedIn, findSection, MAX_DEPTH } from './section'
import { Note } from './sync'
import { tagAt, tagName } from './tags'
import { Hit } from './views'

// Searches the notes on this device. What can be written into the field: docs/speichern-und-abgleich.md, "Suchen".

export interface Found { note: Note; score: number }

/** All notes that fit, the best first. */
export function search(query: Query): Found[] {
  const score = judge(query)
  const out: Found[] = []
  for (const [note, content] of known) {
    const found = score(note.path, content)
    if (found !== undefined) out.push({ note, score: found })
  }
  return out.sort(byScore)
}
export const byScore = (a: Found, b: Found) => b.score - a.score || byTitle(a.note, b.note)

// --- In one page, with the notes embedded in it

export interface Part extends Hit {
  note: Note
  /** The ends of the lines with the embeds that lead to it, from the page inwards. */
  steps: number[]
}
/** The page itself and everything that is embedded in it, each part once. `absent` gets those whose text is not here. */
export function partsOf(page: Note, absent = new Set<Note>()): Part[] {
  const out: Part[] = []
  const visit = (note: Note, from: number, to: number, steps: number[], trail: Note[]) => {
    const text = readOf(note)?.text
    if (text === undefined) return void absent.add(note)
    if (!out.some(p => p.note === note && p.from <= from && p.to >= to)) out.push({ note, from, to, steps })
    let at = text.lastIndexOf('\n', from - 1) + 1
    for (const line of text.slice(at, to).split('\n')) {
      const end = at + line.length
      at = end + 1
      const target = embedIn(line)
      if (!target) continue
      const [name, ...rest] = target.split('#')
      const inner = findNote(name)
      // A table of notes shows other notes, but not its own text.
      if (!inner || isBase(inner.path) || isFile(name) || trail.includes(inner) || trail.length > MAX_DEPTH) continue
      const text = readOf(inner)?.text
      if (text === undefined) { absent.add(inner); continue }
      const range = rest.length ? findSection(text, rest.join('#')) : { from: 0, to: text.length }
      if (range) visit(inner, range.from, range.to, [...steps, end], [...trail, inner])
    }
  }
  visit(page, 0, readOf(page)?.text.length ?? 0, [], [page])
  return out
}
/** Exactly what was typed, like the search of a browser. Only a tag is looked for as a tag. */
export function hitsInPart({ note, from, to }: Part, input: string): Hit[] {
  const content = readOf(note)!
  if (tagAt(input, 0) === input) return tagged(content, nameKey(tagName(input))).filter(t => t.from >= from && t.to <= to)
  return places(content, wordOf(input), Infinity, from, to)
}

// --- Names, also with letters left out

/** How well a word fits to a name, 0 if not at all. Both are folded. */
function fits(word: string, name: string): number {
  const starts = (at: number) => at === 0 || !/[\p{L}\p{N}]/u.test(name[at - 1])
  let inside = 0
  for (let at = name.indexOf(word); at >= 0; at = name.indexOf(word, at + 1)) {
    if (at === 0) return name === word ? 120 : 100
    if (starts(at)) return 80
    inside = 60
  }
  if (inside || word.length < 2) return inside
  const inOrder = (jump: boolean) => {
    let at = -1, gaps = 0
    for (const c of word) {
      let next = name.indexOf(c, at + 1)
      // The start of a word is what people mean when they leave letters out.
      if (jump || at < 0) for (let n = next; n >= 0 && next !== at + 1; n = name.indexOf(c, n + 1)) if (starts(n)) { next = n; break }
      if (next < 0 || at < 0 && !starts(next)) return 0
      if (next !== at + 1 && !starts(next)) gaps++
      at = next
    }
    return gaps * 2 > word.length ? 0 : 40 - 5 * gaps
  }
  return Math.max(inOrder(true), inOrder(false), 0)
}

/** How well what was typed fits to a note or file. `alias` is the one that fits better than the name. */
export const fitsName = (input: string, path: string, aliases?: string[]) => fitsFolded(fold(input.trim()).text, fold(path).text, aliases)
/** The same for what is folded already. */
export function fitsFolded(typed: string, whole: string, aliases: string[] = []): { score: number; alias?: string } {
  const name = whole.split('/').pop()!
  const others = aliases.map(alias => ({ alias, text: fold(alias).text }))
  let score = 0, alias: string | undefined
  for (const word of typed.split(/\s+/)) {
    let best = Math.max(fits(word, name), fits(word, whole) * .5)
    for (const other of others) {
      const value = fits(word, other.text) * .9
      if (value > best) { best = value; alias = other.alias }
    }
    if (!best) return { score: 0 }
    score += best
  }
  if (name === typed) score += 200
  else if (others.some(o => o.text === typed)) score += 150
  return { score: score - name.length / 100, alias }
}
