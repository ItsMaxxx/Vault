import { isMap, isScalar, isSeq, parse, parseDocument, Scalar } from 'yaml'
import { frontMatter } from './links'
import { tagName } from './tags'

// Reads the properties at the top of a note, and says what has to be written where to change one. Everything else in the block stays
// as it was written: comments, order, quotes. Nothing here needs a browser.

/** What a value is taken for. `raw` is something the panel cannot edit, like a list in a list. */
export type Kind = 'text' | 'list' | 'number' | 'checkbox' | 'date' | 'datetime' | 'raw'
export type Simple = string | number | boolean | null
interface Item { from: number; to: number; value: Simple }
export interface Property {
  key: string
  /** The lines that belong to it, with the last line break. */
  from: number
  to: number
  /** Behind the name, and behind the colon. */
  nameTo: number
  colonTo: number
  /** Where the value is written, with its quotes. */
  at: number
  end: number
  value: Simple | Simple[]
  /** Nothing for an empty value, which may become anything. */
  kind?: Kind
  /** How the value is quoted. */
  style: Style
  items?: Item[]
  /** `[a, b]` in one line. */
  flow: boolean
}
type Style = 'plain' | 'single' | 'double' | 'literal'
export interface Change { from: number; to: number; insert: string }

const DATE = /^\d{4}-\d\d-\d\d$/
const DATETIME = /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d(:\d\d(\.\d+)?)?$/
/** These always have several values. */
export const isListKey = (key: string) => /^(tags?|alias(es)?|cssclass(es)?)$/i.test(key)
export const isTagKey = (key: string) => /^tags?$/i.test(key)

const styles: Record<string, Style> = { QUOTE_SINGLE: 'single', QUOTE_DOUBLE: 'double', BLOCK_LITERAL: 'literal' }

/** Without quotes YAML takes `[[Tee]]` for a list in a list, but everybody means a link. */
const bareLink = (source: string) => /^\[\[[^[\]\n]+\]\]$/.test(source) ? source : undefined

/** Where the YAML itself begins and ends, or nothing if the note has none. */
export function yamlRange(text: string): { from: number; to: number } | undefined {
  const end = frontMatter(text)
  return end ? { from: text.indexOf('\n') + 1, to: text.lastIndexOf('\n---', end - 4) + 1 } : undefined
}

/** All properties in the order of the note. Nothing if there is no block, or if it cannot be read: then only its text can be shown. */
export function readProperties(text: string): Property[] | undefined {
  const range = yamlRange(text)
  if (!range) return
  const { from: start } = range
  const yaml = text.slice(start, range.to)
  const doc = parseDocument(yaml, { uniqueKeys: false, logLevel: 'silent' })
  if (doc.errors.length) return
  if (doc.contents === null) return []
  if (!isMap(doc.contents) || doc.contents.flow) return
  const out: Property[] = []
  for (const { key, value } of doc.contents.items) {
    if (!isScalar(key) || key.value === null || !key.range) return
    const from = key.range[0]
    // `? key` on a line of its own.
    if (from && yaml[from - 1] !== '\n' || yaml[from] === undefined) return
    const nameTo = key.range[1]
    const colonTo = yaml.indexOf(':', nameTo) + 1
    const found = { key: String(key.value), from, nameTo, colonTo, at: colonTo, end: colonTo, value: null, style: 'plain', flow: false } as Omit<Property, 'to'>
    const node = value as { range?: [number, number, number]; anchor?: string; tag?: string } | null
    if (node?.range) {
      found.at = node.range[0]
      // The line break behind a list or a longer text is not part of it.
      found.end = node.range[1] - Number(node.range[1] > node.range[0] && yaml[node.range[1] - 1] === '\n')
      const source = yaml.slice(found.at, found.end)
      const link = bareLink(source)
      if (link) { found.value = link; found.kind = 'text' }
      else if (isScalar(value) && !node.anchor && !node.tag) {
        found.style = styles[(value as Scalar).type ?? ''] ?? 'plain'
        found.value = value.value as Simple
        found.kind = kindOf(found.value, found.style)
      } else if (isSeq(value) && !node.anchor && !node.tag) {
        found.flow = Boolean(value.flow)
        const items = value.items.map(item => {
          const { range, anchor, tag } = item as typeof node
          if (!range || anchor || tag) return
          const link = bareLink(yaml.slice(range[0], range[1]))
          return link || isScalar(item) ? { from: range[0], to: range[1], value: link ?? (item as Scalar).value as Simple } : undefined
        })
        found.kind = items.every(i => i !== undefined) ? 'list' : 'raw'
        if (found.kind === 'list') { found.items = items as Item[]; found.value = found.items.map(i => i.value) }
      } else found.kind = 'raw'
    }
    const newline = yaml.indexOf('\n', found.end)
    out.push({ ...found, to: newline < 0 ? yaml.length : newline + 1 })
  }
  for (const p of out) {
    for (const at of ['from', 'to', 'nameTo', 'colonTo', 'at', 'end'] as const) p[at] += start
    for (const item of p.items ?? []) { item.from += start; item.to += start }
  }
  return out
}
function kindOf(value: Simple, style: Style): Kind | undefined {
  if (value === null) return
  if (typeof value === 'number') return 'number'
  if (typeof value === 'boolean') return 'checkbox'
  // In quotes it was meant as a text.
  return style !== 'plain' ? 'text' : DATE.test(value) ? 'date' : DATETIME.test(value) ? 'datetime' : 'text'
}

/** The single values of a property that is shown as a list. `tags: a, b` in one line are two. */
export function valuesOf(p: Property): Simple[] {
  if (Array.isArray(p.value)) return p.value
  if (p.value === null) return []
  if (typeof p.value !== 'string') return [p.value]
  const parts = isTagKey(p.key) ? p.value.split(/[\s,]+/) : /^alias/i.test(p.key) ? p.value.split(',') : [p.value]
  return parts.map(s => s.trim()).filter(Boolean)
}
/** As one sees it: numbers with a comma. */
export const shownNumber = (n: number) => n.toLocaleString('de', { useGrouping: false, maximumFractionDigits: 15 })
export const shownValue = (value: Simple) => value === null ? '' : typeof value === 'number' ? shownNumber(value) : typeof value === 'boolean' ? value ? 'ja' : 'nein' : value
export function toNumber(text: string): number | undefined {
  const n = text.trim().replace(',', '.')
  return /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(n) ? Number(n) : undefined
}

// --- Writing

/** Only what is different, so that two people can write in one value at the same time. */
function change(text: string, from: number, to: number, insert: string): Change[] {
  while (from < to && insert && text[from] === insert[0]) { from++; insert = insert.slice(1) }
  while (from < to && insert && text[to - 1] === insert.at(-1)) { to--; insert = insert.slice(0, -1) }
  // Never between the halves of an emoji.
  if (/[\udc00-\udfff]/.test(text[from] ?? '') && /[\ud800-\udbff]/.test(text[from - 1] ?? '')) { from--; insert = text[from] + insert }
  if (/[\udc00-\udfff]/.test(text[to] ?? '') && /[\ud800-\udbff]/.test(text[to - 1] ?? '')) { insert += text[to]; to++ }
  return from === to && !insert ? [] : [{ from, to, insert }]
}

/** Whether YAML reads this as the same text without quotes. */
function isPlain(value: string, flow: boolean): boolean {
  if (/^[\s\-?:,[\]{}#&*!|>'"%@`]|[\s:]$|:\s|\s#|[\p{Cc}\u2028\u2029]/u.test(value) || flow && /[,[\]{}]/.test(value)) return false
  try { return parse(value, { logLevel: 'silent' }) === value } catch { return false }
}
function scalar(value: Simple, style: Style = 'plain', flow = false): string {
  if (value === null) return ''
  if (typeof value !== 'string') return String(value)
  if (style === 'single' && !/\p{Cc}/u.test(value)) return `'${value.replaceAll("'", "''")}'`
  return (style === 'plain' || style === 'literal') && isPlain(value, flow) ? value : JSON.stringify(value)
}

/** Everything behind the colon. A comment there stays, but needs a space before it. */
function behindColon(text: string, p: Property, raw: string): Change[] {
  const space = text.slice(p.colonTo, p.at)
  const insert = !raw ? '' : raw.startsWith('\n') ? raw : (/^[ \t]+$/.test(space) ? space : ' ') + raw
  return change(text, p.colonTo, p.end, insert && text[p.end] === '#' ? `${insert} ` : insert)
}

/** Gives a property another value. `kind` is what it is shown as. */
export function setValue(text: string, p: Property, value: Simple, kind: Kind): Change[] {
  // Quotes that were only there because the text before needed them.
  if (p.style === 'double' && typeof p.value === 'string' && (DATE.test(p.value) || DATETIME.test(p.value) || !isPlain(p.value, false))) p = { ...p, style: 'plain' }
  if (typeof value === 'string' && kind === 'text') {
    if (value.includes('\n') && !/^\s|\n$|[^\P{Cc}\n]/u.test(value)) {
      const head = /^\|[+-]?(?=\n)/.exec(text.slice(p.at, p.end))?.[0] ?? '|-'
      return behindColon(text, p, `${head}\n${value.replace(/^(?=.)/gm, '  ')}`)
    }
    // Otherwise it would be shown as a date from now on.
    if (p.style !== 'single' && (DATE.test(value) || DATETIME.test(value))) return behindColon(text, p, JSON.stringify(value))
    return behindColon(text, p, value ? scalar(value, p.style) : '')
  }
  return behindColon(text, p, scalar(value))
}

/** What a list consists of from now on: a number is the value that was there, anything else is new. */
export type Entry = number | { value: Simple }
export function setList(text: string, p: Property, entries: Entry[]): Change[] {
  if (!entries.length) return behindColon(text, p, '[]')
  const values = valuesOf(p)
  const items = p.items?.length ? p.items : undefined
  const raw = (e: Entry, flow = false) => typeof e !== 'number' ? scalar(e.value, 'plain', flow) || 'null' : items ? text.slice(items[e].from, items[e].to) : scalar(values[e], 'plain', flow)
  if (!items) return behindColon(text, p, entries.map(e => `\n  - ${raw(e)}`).join(''))
  if (p.flow) return change(text, p.at, p.end, `[${entries.map(e => raw(e, true)).join(', ')}]`)
  // Line by line, with the comments between them.
  const begins = items.map(i => text.lastIndexOf('\n', i.from - 1) + 1)
  const line = (i: number) => text.slice(begins[i], begins[i + 1] ?? p.to)
  const mark = /^[ \t]*-[ \t]+/.exec(line(0))?.[0] ?? '  - '
  return change(text, begins[0], p.to, entries.map(e => typeof e === 'number' ? line(e) : `${mark}${raw(e)}\n`).join(''))
}

/** Why a property cannot have this name, or nothing. */
export function wrongName(name: string, others: readonly Property[]): string | undefined {
  if (!/^[^\s#>|`$*[\]!\-"'&{}?%@,:][^:#\p{Cc}]*$/u.test(name)) return 'So kann eine Eigenschaft nicht heißen. Nicht erlaubt sind zum Beispiel : und #.'
  if (others.some(p => p.key.toLowerCase() === name.toLowerCase())) return `„${name}“ gibt es in dieser Notiz schon.`
}
export const renameProperty = (text: string, p: Property, name: string) => change(text, p.from, p.nameTo, scalar(name))
export function addProperty(text: string, name: string, kind?: Kind): Change[] {
  const row = `${scalar(name)}:${kind === 'checkbox' ? ' false' : ''}\n`
  const range = yamlRange(text)
  return [range ? { from: range.to, to: range.to, insert: row } : { from: 0, to: 0, insert: `---\n${row}---\n` }]
}
/** Without any properties the block has no use. */
export const removeProperty = (text: string, p: Property, all: readonly Property[]): Change[] =>
  [all.length > 1 ? { from: p.from, to: p.to, insert: '' } : { from: 0, to: frontMatter(text), insert: '' }]

/** The same value as another kind, or nothing if that makes no sense. */
export function convert(p: Property, kind: Kind): Simple | Simple[] | undefined {
  const values = valuesOf(p)
  if (kind === 'list') return values
  if (values.length > 1 && kind !== 'text') return
  const text = values.map(shownValue).join(', ').trim()
  if (!text) return kind === 'checkbox' ? false : null
  if (kind === 'text') return text
  if (kind === 'number') return toNumber(text)
  if (kind === 'checkbox') return /^(ja|true|yes|x|1)$/i.test(text) ? true : /^(nein|false|no|0)$/i.test(text) ? false : undefined
  const [, day, month, year] = /^(\d{1,2})\.(\d{1,2})\.(\d{4})/.exec(text) ?? []
  const date = year ? `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}` : /^\d{4}-\d\d-\d\d/.exec(text)?.[0]
  if (!date || Number.isNaN(Date.parse(date))) return
  return kind === 'date' ? date : `${date}T${/\d\d:\d\d/.exec(text)?.[0] ?? '00:00'}`
}
/** Writes a value of another kind. */
export function setKind(text: string, p: Property, kind: Kind, value: Simple | Simple[]): Change[] {
  if (Array.isArray(value)) return p.items ? [] : value.length ? behindColon(text, p, value.map(v => `\n  - ${scalar(v)}`).join('')) : behindColon(text, p, '[]')
  return setValue(text, { ...p, style: 'plain' }, value, kind)
}
/** A tag as it is written into the list, without what tags cannot have. */
export const asTags = (text: string) => text.split(/[\s,]+/).map(tagName).filter(Boolean)
