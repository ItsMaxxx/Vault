import type { Read } from './index'
import { accented, fold } from './fold'
import { baseName, nameKey, stem } from './paths'
import { tagAt, tagName } from './tags'
import type { Hit } from './views'

// Which notes fit to what was typed, and what is shown of them. The same rules as `search` in vault-md: both read the examples in
// crates/vault-md/tests/search.json. Nothing here needs a browser.

/** `accents` is there if the word was typed with some. Without them it also finds those with. */
export interface Word { text: string; accents?: string }
export interface Term extends Word { kind: 'text' | 'tag' | 'path' | 'file'; not: boolean }
/** One of these has to fit, with everything in it. */
export type Query = Term[][]
/** What is searched in of a note. The text may be on the server only. */
export type Searched = Pick<Read, 'aliases' | 'tags'> & Partial<Text>
type Text = Pick<Read, 'text' | 'folded'>
const hasText = (content: Searched): content is Searched & Text => content.text !== undefined

export const byName = new Intl.Collator('de', { numeric: true })
/** The order of notes, by their paths. */
export const compareTitles = (a: string, b: string) => byName.compare(baseName(a), baseName(b)) || byName.compare(a, b)

export const wordOf = (source: string): Word => ({ text: fold(source).text, accents: accented(source) })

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
export function places({ text, folded }: Text, word: Word, most = Infinity, from = 0, to = Infinity): Hit[] {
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
export const tagged = ({ tags }: Pick<Read, 'tags'>, wanted: string) => tags.filter(tag => { const key = nameKey(tag.name); return key === wanted || key.startsWith(`${wanted}/`) })

/** The start of the line this place is in. */
const lineAt = (text: string, at: number) => at ? text.lastIndexOf('\n', at - 1) + 1 : 0

/** How well one term fits, 0 if not at all. A name counts more than a heading, and that more than the text. */
function rate(path: string, content: Searched, term: Term, namesOnly: boolean): number {
  if (term.kind === 'tag') return tagged(content, term.text).length ? 1 : 0
  path = stem(path)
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
  if (namesOnly || !hasText(content)) return score
  const found = places(content, term, 50)
  if (!found.length) return score
  const inHeading = found.some(({ from }) => /^#{1,6}\s/.test(content.text.slice(lineAt(content.text, from), from)))
  return score + Math.log(1 + found.length) + (inHeading ? 4 : 0)
}

/** A single letter is in every text. It only means something beside other words, as in "Vitamin C". */
export const onlyLetters = (query: Query) => query.every(terms => terms.every(t => t.kind === 'text' && t.text.length < 2))

/** Gives every note its score, or nothing if it does not fit. */
export function judge(query: Query): (path: string, content: Searched) => number | undefined {
  const namesOnly = onlyLetters(query)
  return (path, content) => {
    let best = -1
    for (const terms of query) {
      let sum = 0
      for (const term of terms) {
        const score = rate(path, content, term, namesOnly)
        // Nobody here can say that a word is not in it.
        const open = term.not && term.kind === 'text' && !namesOnly && !hasText(content)
        if (term.not ? score || open : !score) { sum = -1; break }
        sum += score
      }
      best = Math.max(best, sum)
    }
    // The last digits of a logarithm are different in every browser, and must not decide about the order.
    return best >= 0 ? Math.round(best * 1e6) / 1e6 : undefined
  }
}

/** What to mark in the text of a note that was found. */
export function hitsIn(content: Searched, query: Query): Hit[] {
  if (onlyLetters(query) || !hasText(content)) return []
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

/** What the list shows of a line in which something was found. */
export interface Excerpt {
  /** Where `text` begins in the note. */
  from: number
  text: string
  /** Something of the line is left out before or behind it. */
  before: boolean
  after: boolean
  /** Everything that was found in the line, as places in the note. It may be outside of `text`. */
  hits: Hit[]
}
/** All hits in one line are one entry. */
export function byLine(text: string, hits: Hit[]): Hit[][] {
  const out: Hit[][] = []
  let end = -1
  for (const hit of hits) {
    if (hit.from <= end) { out.at(-1)!.push(hit); continue }
    out.push([hit])
    const newline = text.indexOf('\n', hit.from)
    end = newline < 0 ? text.length : newline
  }
  return out
}
export function excerpt(text: string, hits: Hit[]): Excerpt {
  const start = lineAt(text, hits[0].from)
  const newline = text.indexOf('\n', hits[0].from)
  const end = newline < 0 ? text.length : newline
  let from = Math.max(start, hits[0].from - 60), to = Math.min(end, Math.max(hits[0].from + 160, hits[0].to))
  // Not between the halves of an emoji.
  if (/[\udc00-\udfff]/.test(text[from] ?? '')) from++
  if (/[\udc00-\udfff]/.test(text[to] ?? '')) to++
  return { from, text: text.slice(from, to), before: from > start, after: to < end, hits }
}
