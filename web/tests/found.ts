import { fold } from '../src/fold'
import { byLine, compareTitles, excerpt, hitsIn, judge, parse, Searched } from '../src/match'

// What the search of the website makes of an example, in the form of crates/vault-md/tests/search.json.

export interface Example { input: string; notes: { path: string; text: string; tags?: [number, number, string][]; aliases?: string[] }[] }

export function found({ input, notes }: Example) {
  const query = parse(input)
  const score = judge(query)
  const all = notes.flatMap(({ path, text, tags = [], aliases = [] }) => {
    const content: Searched = { text, folded: fold(text), tags: tags.map(([from, to, name]) => ({ from, to, name })), aliases }
    const points = score(path, content)
    const hits = (list: { from: number; to: number }[]) => list.map(({ from, to }) => [from, to])
    const lines = () => byLine(text, hitsIn(content, query)).map(line => excerpt(text, line)).map(e => [e.from, e.text, e.before, e.after, hits(e.hits)])
    // As a text, because it must be the same to the last digit.
    return points === undefined ? [] : [{ path, points, score: String(points), lines: lines() }]
  })
  return {
    terms: query.map(terms => terms.map(({ kind, not, text, accents }) => [kind, not, text, accents ?? null])),
    found: all.sort((a, b) => b.points - a.points || compareTitles(a.path, b.path)).map(({ path, score, lines }) => ({ path, score, lines }))
  }
}
