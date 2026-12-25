// Finds `[[links]]`, `![[embeds]]` and `[links](to.md)` in a note. The same rules as `links` in vault-md, which renames them:
// both read the examples in crates/vault-md/tests/links.json. Nothing here needs a browser.

export interface Link {
  /** The whole link, with `!` and brackets. */
  from: number
  to: number
  /** The note it means, as `findNote` wants it. Empty for `[[#Heading]]`. */
  name: string
  anchor: string
  embed: boolean
}

/** Fenced blocks whose content a plugin renders as Markdown. */
export const MARKDOWN_BLOCK = /^col(-md)?$/

/** Takes the inside of `[[…]]` apart. `label` is where the text after the pipe begins, or -1. */
export function wikiParts(inner: string) {
  const end = /[#|]/.exec(inner)?.index ?? inner.length
  const pipe = inner.indexOf('|', end)
  // In tables the pipe is written `\|`.
  const stop = pipe < 0 ? inner.length : pipe - Number(inner[pipe - 1] === '\\')
  return { name: withoutDots(inner.slice(0, Math.min(end, stop)).trim()), anchor: inner.slice(end + 1, stop).trim(), label: pipe < 0 ? -1 : pipe + 1 }
}

const withoutDots = (path: string) => path.replace(/^(\/|\.\/|\.\.\/)+/, '')

/** The note and heading in the parentheses of a Markdown link, or null if it leads into the web. */
export function noteTarget(target: string): { name: string; anchor: string } | null {
  const hash = target.indexOf('#')
  const path = hash < 0 ? target : target.slice(0, hash)
  // Names have no colon.
  if (path.includes(':') || path.startsWith('//')) return null
  return { name: decode(withoutDots(path)), anchor: hash < 0 ? '' : decode(target.slice(hash + 1)) }
}
function decode(text: string) {
  // A single `%` is no reason to give up on the others.
  try { return decodeURIComponent(text.replace(/%(?![\da-f]{2})/gi, '%25')) } catch { return text }
}

/** Length of the YAML block at the start, 0 without one. */
export function frontMatter(text: string): number {
  if (!/^---\s*?\n/.test(text)) return 0
  const end = /\n---[^\S\n]*(\n|$)/g
  end.lastIndex = text.indexOf('\n')
  return end.exec(text) ? end.lastIndex : 0
}

/** Whether a text in single quotes is still open at the end of `before`, the start of a line in the YAML block. */
export function inSingleQuotes(before: string): boolean {
  let open = '', ended = '', last = ''
  for (const c of before) {
    const quote = c === "'" || c === '"'
    if (open) {
      if (c === open) { open = ''; ended = c }
    } else {
      // Two of them inside of the text stand for one.
      if (quote && (c === ended || !last || ':-[,{'.includes(last))) open = c
      ended = ''
    }
    if (c.trim()) last = c
  }
  return open === "'"
}

interface Line { quotes: number; indent: number; item: boolean; rest: string }
/** Takes up to `maxQuotes` quote marks and, if wanted, list markers off the start. */
function startOf(line: string, maxQuotes: number, lists: boolean): Line {
  const l = { quotes: 0, indent: 0, item: false, rest: line }
  // Most lines simply begin with a word.
  if (/^[^ \t>*+\-\d]/.test(line)) return l
  while (true) {
    const space = /^[ \t]*/.exec(l.rest)![0]
    for (const c of space) l.indent += c === '\t' ? 4 : 1
    l.rest = l.rest.slice(space.length)
    const marker = lists && /^([-*+]|\d+[.)])(?=[ \t])/.exec(l.rest)?.[0]
    if (l.quotes < maxQuotes && l.rest[0] === '>') {
      l.quotes++
      l.indent = 0
      l.rest = l.rest.slice(1)
    } else if (marker) {
      l.item = true
      l.indent += marker.length
      l.rest = l.rest.slice(marker.length)
    } else return l
  }
}

interface Fence { mark: string; quotes: number; indent: number; markdown: boolean }
function openFence(line: string): Fence | undefined {
  if (!line.includes('```') && !line.includes('~~~')) return
  const { quotes, indent, rest } = startOf(line, Infinity, true)
  const mark = /^(`{3,}|~{3,})/.exec(rest)?.[0]
  // ```x``` on one line is inline code.
  if (!mark || mark[0] === '`' && rest.includes('`', mark.length)) return
  return { mark, quotes, indent, markdown: MARKDOWN_BLOCK.test(rest.slice(mark.length).trim().split(/\s/)[0]) }
}
/** The quote around it may be over; then this line is already something else. */
function endsFence(fence: Fence, line: string): 'closed' | 'left' | undefined {
  const { quotes, indent, rest } = startOf(line, fence.quotes, false)
  if (quotes < fence.quotes) return 'left'
  const text = rest.trimEnd()
  if (text.length >= fence.mark.length && indent < fence.indent + 4 && text === fence.mark[0].repeat(text.length)) return 'closed'
}

export function findLinks(text: string): Link[] {
  const out: Link[] = []
  if (!text.includes('[[') && !text.includes('](')) return out
  let at = frontMatter(text)
  scan(text, 0, at, false, out)
  for (const link of out) {
    if (link.name.includes("''") && inSingleQuotes(text.slice(text.lastIndexOf('\n', link.from) + 1, link.from))) link.name = link.name.replaceAll("''", "'")
  }
  const fences: Fence[] = []
  // Inline code may span lines, but not blocks.
  let from = at, to = at, quotesBefore = 0
  const flush = (next: number) => { scan(text, from, to, true, out); from = to = next }
  while (at < text.length) {
    const start = at
    const newline = text.indexOf('\n', at)
    at = newline < 0 ? text.length : newline + 1
    const line = text.slice(start, at)
    // The outermost fence decides first: its content is cut out before anyone looks inside.
    let closed = false
    for (const [i, fence] of fences.entries()) {
      const end = endsFence(fence, line)
      if (!end) continue
      fences.length = i
      closed = end === 'closed'
      break
    }
    const last = fences.at(-1)
    const inCode = last !== undefined && !last.markdown
    const opened = closed || inCode ? undefined : openFence(line)
    if (closed || inCode || opened) {
      flush(at)
      if (opened) fences.push({ ...opened, markdown: opened.markdown && fences.length < 16 })
      continue
    }
    const { quotes, item, rest } = startOf(line, Infinity, true)
    const alone = !rest.trim() || rest[0] === '#' || rest[0] === '|'
    if (alone || item || quotes !== quotesBefore) flush(start)
    to = at
    quotesBefore = quotes
    if (alone) flush(at)
  }
  flush(at)
  return out
}

/** Where something may begin. Stepping over all other signs one by one takes most of the time in a slower engine like that of the server. */
const SIGN = /[\\`[\]]|!(?=\[\[)/g
const WIKI_END = /\n|\[\[|\]\]/g
/** The first place from `at` on, or `to`. */
function next(sign: RegExp, text: string, at: number, to: number) {
  sign.lastIndex = at
  return Math.min(sign.exec(text)?.index ?? to, to)
}

/** Finds the links in one block. */
function scan(text: string, from: number, to: number, inlineCode: boolean, out: Link[]) {
  const block = text.slice(from, to)
  if (!block.includes('[[') && !block.includes('](')) return
  // Where the last run of each length starts. Runs that are never closed would otherwise each be searched for up to the end.
  const last = new Map<number, number>()
  const ticks = (at: number) => { let n = at; while (n < to && text[n] === '`') n++; return n - at }
  for (let at = block.indexOf('`'); at >= 0; at = block.indexOf('`', at)) {
    const n = ticks(from + at)
    last.set(n, from + at)
    at += n
  }
  /** Open `[` with the place where the link would begin. */
  const brackets: number[] = []
  let i = from
  while ((i = next(SIGN, text, i, to)) < to) {
    const c = text[i]
    const embed = text.startsWith('![[', i)
    const open = i + Number(embed)
    if (c === '\\') i += 2
    else if (c === '`' && inlineCode) {
      const n = ticks(i)
      i += n
      if ((last.get(n) ?? -1) < i) continue
      for (let found = -1; found !== n; i += Math.max(found, 1)) found = ticks(i)
    } else if (text.startsWith('[[', open) && text[open + 2] !== '[') {
      const start = open + 2
      // Stopping at the next `[[` finds the inner link and keeps long lines fast.
      const end = start < to ? next(WIKI_END, text, start, to) : start
      if (end + 1 < to && text[end] === ']') {
        if (end > start) {
          const { name, anchor } = wikiParts(text.slice(start, end))
          out.push({ from: i, to: end + 2, name, anchor, embed })
        }
        i = end + 2
      } else i = start
    } else {
      i++
      if (c === '[') brackets.push(i - 1 > from && text[i - 2] === '!' ? i - 2 : i - 1)
      else if (c === ']' && brackets.length) {
        const begin = brackets.pop()!
        const found = destination(text, i, to)
        if (!found) continue
        const target = noteTarget(found.target)
        if (target) out.push({ from: begin, to: found.end, ...target, embed: text[begin] === '!' })
        i = found.end
      }
    }
  }
}

/** Reads `(target "title")`. */
function destination(text: string, at: number, stop: number): { target: string; end: number } | undefined {
  if (at >= stop || text[at] !== '(') return
  const space = (at: number) => { while (at < stop && (text[at] === ' ' || text[at] === '\t')) at++; return at }
  let from = space(at + 1), to: number, end: number
  if (from < stop && text[from] === '<') {
    to = ++from
    while (to < stop && !'<>\n'.includes(text[to])) to++
    if (to >= stop || text[to] !== '>') return
    end = to + 1
  } else {
    let open = 0
    for (to = from; to < stop && !/[ \t\n\f\r]/.test(text[to]); to++) {
      if (text[to] === '(' && ++open > 32) return
      if (text[to] === ')' && --open < 0) break
    }
    end = to
  }
  const after = space(end)
  if (after > end && after < stop && (text[after] === '"' || text[after] === "'")) {
    end = after + 1
    while (end < stop && text[end] !== text[after] && text[end] !== '\n') end++
    if (end >= stop || text[end] !== text[after]) return
    end++
  }
  end = space(end)
  if (end >= stop || text[end] !== ')' || to === from) return
  return { target: text.slice(from, to), end: end + 1 }
}
