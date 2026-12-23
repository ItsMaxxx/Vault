import { PartialParse, Tree } from '@lezer/common'
import { fold, Folded } from './fold'
import { findLinks, frontMatter, Link } from './links'
import { obsidianMarkdown, walk } from './markdown'
import { findNote, isBase, nameKey } from './notes'
import { isListKey, Kind, Property, readProperties, Simple, valuesOf } from './properties'
import { insideLink } from './render'
import { Note, notes, onNames, onText, textNow } from './sync'
import { propertyAliases, tagName } from './tags'
import { Hit } from './views'

// Knows the text, links and tags of all notes, also without a connection: every device has all of them.

export interface Place extends Link {
  /** The line around it, without marks. */
  line: string
}
export interface Tag extends Hit { name: string }
export interface Content {
  text: string
  /** The text as it is compared when searching. */
  folded: Folded
  links: Place[]
  tags: Tag[]
  aliases: string[]
  properties: Property[]
}
/** As it was a moment ago. */
export const known = new Map<Note, Content>()
/** Read again, but not before this time. */
const stale = new Map<Note, number>()
/** Looking for tags in a large note takes longer than the page may stand still, so it is done in pieces. */
let reading: { note: Note; text: string; parse?: PartialParse } | undefined
/** Called when texts have been read again, or links lead somewhere else. */
export const onIndex = new Set<() => void>()

let timer = 0, timerAt = 0
function later(ms: number) {
  const at = performance.now() + ms
  if (timer && timerAt <= at) return
  clearTimeout(timer)
  timer = window.setTimeout(work, ms)
  timerAt = at
}
/** The first note whose time has come. */
function due(now: number): Note | undefined {
  for (const [note, at] of stale) if (at <= now) return note
}

/** Reads a few notes at a time, so that the page can answer in between. */
function work() {
  timer = 0
  const begin = performance.now()
  const busy = () => performance.now() < begin + 8
  while (busy()) {
    if (!reading) {
      const note = due(begin)
      if (!note) break
      stale.delete(note)
      if (notes.get(note.id) !== note) continue
      const text = textNow(note)
      reading = { note, text, parse: !isBase(note.path) && mayHaveTags(text) ? obsidianMarkdown.language.parser.startParse(text) : undefined }
    }
    const { note, text, parse } = reading
    let tree: Tree | null = null
    while (parse && !(tree = parse.advance()) && busy());
    if (parse && !tree) break
    reading = undefined
    if (notes.get(note.id) === note) known.set(note, read(text, tree, isBase(note.path)))
    news = true
  }
  const next = Math.min(...stale.values())
  if (reading || next <= begin) return later(10)
  if (stale.size) later(next - begin)
  if (news) { news = false; for (const f of onIndex) f() }
}
let news = false

onText.add(note => {
  if (!note.loaded) return
  // Somebody who is writing in a very large note must not wait for this all the time.
  if (!stale.has(note)) stale.set(note, performance.now() + 400 + (known.get(note)?.text.length ?? 0) / 400)
  later(400)
})
onNames.add(() => {
  for (const note of known.keys()) if (notes.get(note.id) !== note) known.delete(note)
  for (const note of notes.values()) if (note.loaded && !known.has(note)) stale.set(note, 0)
  // Links may lead somewhere else, even if no text has changed.
  news = true
  later(50)
})

function read(text: string, tree: Tree | null, base: boolean): Content {
  // What stands there is the definition of a table, not a text with links and tags.
  if (base) return { text, folded: fold(text), links: [], tags: [], aliases: [], properties: [] }
  const top = frontMatter(text)
  return {
    text, folded: fold(text), links: readLinks(text, top), tags: tree ? readTags(text, tree) : [],
    aliases: propertyAliases(text.slice(0, top)), properties: top ? readProperties(text) ?? [] : []
  }
}
/** Most notes have none, then there is nothing to parse. A tag may also begin a cell or a quote. */
const mayHaveTags = (text: string) => /(^|[\s|>])#[^\s#]/.test(text) || /^tags?\s*:/im.test(text.slice(0, frontMatter(text)))
/** What the editor shows as a tag, and nothing else. */
function readTags(text: string, tree: Tree): Tag[] {
  const out: Tag[] = []
  walk(tree, 0, text.length, ({ name, from, to, node }) => {
    if (name === 'Tag' && !insideLink(node)) out.push({ from, to, name: tagName(text.slice(from, to)) })
  }, (from, to) => text.slice(from, to))
  return out
}
function readLinks(text: string, properties: number): Place[] {
  return findLinks(text).map(link => {
    const from = text.lastIndexOf('\n', link.from - 1) + 1
    const end = text.indexOf('\n', link.to)
    // Below a property only its name says what the link is there for.
    const property = link.from < properties && /(?:^|\n)([^\s:#-][^:\n]*:)[^\n]*(?:\n[ \t-][^\n]*)*$/.exec(text.slice(0, link.to))?.[1]
    const before = text.slice(Math.max(from, link.from - 80), link.from)
    const after = text.slice(link.to, Math.min(end < 0 ? text.length : end, link.to + 120))
    const line = property ? `${property} ${plain(text.slice(link.from, link.to))}`
      : `${link.from - 80 > from ? '…' : ''}${plain(before + text.slice(link.from, link.to) + after)}${link.to + 120 < end ? '…' : ''}`
    return { ...link, line }
  })
}
/** Without the marks of Markdown. */
export function plain(text: string) {
  return text.replace(/!?\[\[(?:[^\]|]*?\\?\|)?([^\]]*)\]\]/g, '$1').replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^[\s>]*(?:[-*+] (?:\[.\] )?|\d+[.)] |#+ )?/, '').replace(/<\/?\w+[^>]*>|\*\*|==|~~|`|\\(?=[|*_])/g, ' ').replace(/\s*\|\s*/g, ' · ').replace(/\s+/g, ' ').replace(/^[ ·]+|[ ·]+$/g, '')
}

/** All places in other notes that lead to this one. Empty while the notes are still being read for the first time. */
export function linksTo(note: Note): { from: Note; places: Place[] }[] {
  const found = []
  for (const [from, { links }] of known) {
    if (from === note) continue
    const places = links.filter(l => l.name && findNote(l.name) === note)
    if (places.length) found.push({ from, places })
  }
  return found
}
/** All notes are here and have been read. */
export const allRead = () => stale.size === 0 && !reading && [...notes.values()].every(note => note.loaded)

export interface TagCount { key: string; name: string; count: number }
/** All tags with the number of their notes. `Tee/Grün` also counts for `Tee`. */
export function allTags(): TagCount[] {
  const found = new Map<string, { names: Map<string, number>; notes: Set<Note> }>()
  for (const [note, { tags }] of known) {
    for (const { name } of tags) {
      for (let end = name.indexOf('/'); ; end = name.indexOf('/', end + 1)) {
        const part = end < 0 ? name : name.slice(0, end)
        const key = nameKey(part)
        let tag = found.get(key)
        if (!tag) found.set(key, tag = { names: new Map(), notes: new Set() })
        tag.names.set(part, (tag.names.get(part) ?? 0) + 1)
        tag.notes.add(note)
        if (end < 0) break
      }
    }
  }
  // The way it is written most often stands for all.
  return [...found].map(([key, { names, notes }]) => ({ key, name: [...names].reduce((a, b) => b[1] > a[1] ? b : a)[0], count: notes.size }))
    .sort((a, b) => order(a.key, b.key))
}

export interface KnownProperty { name: string; count: number; kind?: Kind; values: Map<string, { value: Simple; count: number }> }
let properties: Map<string, KnownProperty> | undefined
onIndex.add(() => { properties = undefined })
/** All names of properties in small letters, with what they are used for in most notes. */
export function allProperties(): Map<string, KnownProperty> {
  if (properties) return properties
  properties = new Map()
  const kinds = new Map<KnownProperty, Map<Kind, number>>()
  for (const { properties: found } of known.values()) {
    for (const p of found) {
      const key = p.key.toLowerCase()
      let all = properties.get(key)
      if (!all) { properties.set(key, all = { name: p.key, count: 0, values: new Map() }); kinds.set(all, new Map()) }
      all.count++
      if (p.kind && p.kind !== 'raw') kinds.get(all)!.set(p.kind, (kinds.get(all)!.get(p.kind) ?? 0) + 1)
      for (const value of valuesOf(p)) {
        const text = String(value)
        const seen = all.values.get(text)
        if (seen) seen.count++
        else if (value !== null && value !== '') all.values.set(text, { value, count: 1 })
      }
    }
  }
  for (const [all, counts] of kinds) if (counts.size) all.kind = [...counts].reduce((a, b) => b[1] > a[1] ? b : a)[0]
  for (const [key, all] of properties) if (isListKey(key)) all.kind = 'list'
  return properties
}

export const alphabet = new Intl.Collator('de', { numeric: true })
function order(a: string, b: string): number {
  const [x, y] = [a.split('/'), b.split('/')]
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const way = alphabet.compare(x[i], y[i])
    if (way) return way
  }
  return x.length - y.length
}
