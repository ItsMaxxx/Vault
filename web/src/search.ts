import { accented, fold, Folded } from './fold'
import { Content, known } from './index'
import { baseName, findNote, isBase, nameKey, stem } from './notes'
import { isFile } from './render'
import { embedIn, findSection, MAX_DEPTH } from './section'
import { Note } from './sync'
import { tagAt, tagName } from './tags'
import { Hit } from './views'

// Searches the notes on this device. What can be written into the field: docs/speichern-und-abgleich.md, "Suchen".

/** `accents` is there if the word was typed with some. Without them it also finds those with. */
interface Word { text: string; accents?: string }
interface Term extends Word { kind: 'text' | 'tag' | 'path' | 'file'; not: boolean }
/** One of these has to fit, with everything in it. */
type Query = Term[][]
export interface Found { note: Note; score: number }

const byName = new Intl.Collator('de', { numeric: true })
export const byTitle = (a: Note, b: Note) => byName.compare(baseName(a.path), baseName(b.path)) || byName.compare(a.path, b.path)

const wordOf = (source: string): Word => ({ text: fold(source).text, accents: accented(source) })

export function parse(input: string): Query {
  const query: Query = [[]]
  for (const [, minus, prefix, quoted, word] of input.matchAll(/(-?)(?:(tag|path|file):)?(?:["„“”«»]([^"„“”«»]*)["„“”«»]?|(\S+))/gi)) {
    if (word === 'OR' && !minus && !prefix) { query.push([]); continue }
    const source = quoted ?? word
    const isTag = prefix?.toLowerCase() === 'tag' || !prefix && word !== undefined && tagAt(word, 0) === word
    const term = isTag ? { text: nameKey(tagName(source)) } : wordOf(source)
    if (term.text) query.at(-1)!.push({ kind: isTag ? 'tag' : (prefix?.toLowerCase() ?? 'text') as Term['kind'], not: Boolean(minus), ...term })
  }
  return query.filter(terms => terms.length)
}

/** Where a word is in a text, at most `most` times. */
function places({ text, folded }: { text: string; folded: Folded }, word: Word, most = Infinity, from = 0, to = Infinity): Hit[] {
  const out: Hit[] = []
  const { length } = word.text
  // Only an accent without a letter.
  if (!length) return out
  for (let at = folded.text.indexOf(word.text); at >= 0 && out.length < most;) {
    const hit = { from: folded.origin(at), to: folded.origin(at + length) }
    if (hit.to > to) break
    const fits = hit.from >= from && hit.to > hit.from && (!word.accents || accented(text.slice(hit.from, hit.to)) === word.accents)
    if (fits) out.push(hit)
    at = folded.text.indexOf(word.text, at + (fits ? length : 1))
  }
  return out
}
const inside = (text: string, word: Word) => places({ text, folded: fold(text) }, word, 1)[0]
const tagged = ({ tags }: Content, wanted: string) => tags.filter(tag => { const key = nameKey(tag.name); return key === wanted || key.startsWith(`${wanted}/`) })

/** How well one term fits, 0 if not at all. A name counts more than a heading, and that more than the text. */
function rate(note: Note, content: Content, term: Term, namesOnly: boolean): number {
  if (term.kind === 'tag') return tagged(content, term.text).length ? 1 : 0
  const path = stem(note.path)
  const name = baseName(path)
  const inName = inside(name, term)
  if (term.kind === 'file') return inName ? 1 : 0
  if (term.kind === 'path') return inside(path, term) ? 1 : 0
  let score = 0
  if (inName) score += inName.from ? 8 : inName.to === name.length ? 40 : 16
  else if (inside(path, term)) score += 2
  for (const alias of content.aliases) {
    const hit = inside(alias, term)
    if (hit) { score += hit.to - hit.from === alias.length ? 20 : 6; break }
  }
  if (namesOnly) return score
  const found = places(content, term, 50)
  if (!found.length) return score
  const inHeading = found.some(({ from }) => /^#{1,6}\s/.test(content.text.slice(content.text.lastIndexOf('\n', from - 1) + 1, from)))
  return score + Math.log(1 + found.length) + (inHeading ? 4 : 0)
}

/** A single letter is in every text. It only means something beside other words, as in "Vitamin C". */
const onlyLetters = (query: Query) => query.every(terms => terms.every(t => t.kind === 'text' && t.text.length < 2))

/** All notes that fit, the best first. */
export function search(query: Query): Found[] {
  const namesOnly = onlyLetters(query)
  const out: Found[] = []
  for (const [note, content] of known) {
    let best = -1
    for (const terms of query) {
      let sum = 0
      for (const term of terms) {
        const score = rate(note, content, term, namesOnly)
        if (term.not ? score : !score) { sum = -1; break }
        sum += score
      }
      best = Math.max(best, sum)
    }
    if (best >= 0) out.push({ note, score: best })
  }
  return out.sort((a, b) => b.score - a.score || byTitle(a.note, b.note))
}

/** What to mark in the text of a note that was found. */
export function hitsIn(note: Note, query: Query): Hit[] {
  const content = known.get(note)
  if (!content || onlyLetters(query)) return []
  return merged(query.flat().filter(t => !t.not).flatMap(t => t.kind === 'text' ? places(content, t) : t.kind === 'tag' ? tagged(content, t.text) : []))
}
/** What to mark in the name of a note, counted from its start. */
export function hitsInName(name: string, query: Query): Hit[] {
  return merged(query.flat().filter(t => !t.not && (t.kind === 'text' || t.kind === 'file')).flatMap(t => inside(name, t) ?? []))
}
function merged(hits: Hit[]): Hit[] {
  const out: Hit[] = []
  for (const { from, to } of hits.sort((a, b) => a.from - b.from)) {
    const last = out.at(-1)
    if (last && from < last.to) last.to = Math.max(last.to, to)
    else out.push({ from, to })
  }
  return out
}

// --- In one page, with the notes embedded in it

export interface Part extends Hit {
  note: Note
  /** The ends of the lines with the embeds that lead to it, from the page inwards. */
  steps: number[]
}
/** The page itself and everything that is embedded in it, each part once. */
export function partsOf(page: Note): Part[] {
  const out: Part[] = []
  const visit = (note: Note, from: number, to: number, steps: number[], trail: Note[]) => {
    const text = known.get(note)?.text
    if (text === undefined) return
    if (!out.some(p => p.note === note && p.from <= from && p.to >= to)) out.push({ note, from, to, steps })
    let at = text.lastIndexOf('\n', from - 1) + 1
    for (const line of text.slice(at, to).split('\n')) {
      const end = at + line.length
      at = end + 1
      const target = embedIn(line)
      if (!target) continue
      const [name, ...rest] = target.split('#')
      const inner = findNote(name)
      const content = inner && known.get(inner)
      // A table of notes shows other notes, but not its own text.
      if (!content || isBase(inner.path) || isFile(name) || trail.includes(inner) || trail.length > MAX_DEPTH) continue
      const range = rest.length ? findSection(content.text, rest.join('#')) : { from: 0, to: content.text.length }
      if (range) visit(inner, range.from, range.to, [...steps, end], [...trail, inner])
    }
  }
  visit(page, 0, known.get(page)?.text.length ?? 0, [], [page])
  return out
}
/** Exactly what was typed, like the search of a browser. Only a tag is looked for as a tag. */
export function hitsInPart({ note, from, to }: Part, input: string): Hit[] {
  const content = known.get(note)!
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
export function fitsName(input: string, path: string, aliases: string[] = []): { score: number; alias?: string } {
  const typed = fold(input.trim()).text
  const whole = fold(path).text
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
