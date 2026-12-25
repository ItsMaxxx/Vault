import { PartialParse, Tree } from '@lezer/common'
import { Facts, Place, read, startRead } from './facts'
import { fold, Folded } from './fold'
import { byName } from './match'
import { findNote, isBase, lastName, nameKey } from './notes'
import { isListKey, Kind, Simple, valuesOf } from './properties'
import { Note, notes, onMove, onNames, onText, textNow, undone } from './sync'

// Knows the links, tags and properties of all notes, also without a connection. The text of a note is here too if this device has it, and
// then all of it is read from there. Otherwise the server has said it, see lean.ts. What is asked of all notes together is kept up to
// date with every note, because counting again takes long in a large vault.

export interface Content extends Facts {
  /** Missing if it is not on this device. */
  text?: string
  /** The text as it is compared when searching. */
  folded?: Folded
  /** How many bytes the text has. It is counted only when somebody asks, unless the server has said it. */
  size?: number
  /** Rises in the order of `known`. */
  nth: number
}
/** With its text. */
export type Read = Content & Required<Pick<Content, 'text' | 'folded'>>
/** As it was a moment ago. Only notes that are still there. */
export const known: ReadonlyMap<Note, Content> = new Map<Note, Content>()
/** What is known of a note, if its text belongs to it. */
export const readOf = (note: Note | undefined): Read | undefined => { const content = note && known.get(note); return content?.text === undefined ? undefined : content as Read }
/** How many notes have been read here. */
export let readCount = 0
/** Never read, and changed since then: the time from when on they are read again. */
const unread = new Set<Note>(), stale = new Map<Note, number>()
/** No time in `stale` is earlier. */
let earliest = Infinity
/** Looking for tags in a large note takes longer than the page may stand still, so it is done in pieces. */
let reading: { note: Note; text: string; parse?: PartialParse } | undefined
/** Called when texts have been read again, or links lead somewhere else. */
export const onIndex = new Set<() => void>()

let timer = 0, timerAt = 0
/** When somebody has last done something. */
let used = -Infinity
for (const type of ['keydown', 'pointerdown', 'touchmove', 'wheel']) addEventListener(type, () => { used = performance.now() }, { capture: true, passive: true })
const channel = new MessageChannel()
let posted = false
channel.port1.onmessage = () => { posted = false; work() }
/** Goes on as soon as the page has answered to everything else. A timer waits longer than the work takes, which is right only while somebody uses the page. */
function goOn() {
  if (performance.now() - used < 1000) return later(4)
  clearTimeout(timer)
  timer = 0
  posted = true
  channel.port2.postMessage(0)
}
function later(ms: number) {
  const at = performance.now() + ms
  if (posted || timer && timerAt <= at) return
  clearTimeout(timer)
  timer = window.setTimeout(work, ms)
  timerAt = at
}
/** The next note whose time has come. */
function next(now: number): Note | undefined {
  if (earliest <= now) {
    earliest = Infinity
    for (const [note, at] of stale) {
      if (at > now) { earliest = Math.min(earliest, at); continue }
      stale.delete(note)
      unread.add(note)
    }
  }
  const [note] = unread
  if (note) unread.delete(note)
  return note
}

/** Reads a few notes at a time, so that the page can answer in between. */
function work() {
  timer = 0
  const begin = performance.now()
  const busy = () => performance.now() < begin + 8
  while (busy()) {
    if (!reading) {
      const note = next(begin)
      if (!note) break
      if (!note.loaded) continue
      const text = textNow(note)
      reading = { note, text, parse: startRead(text, isBase(note.path)) }
    }
    const { note, text, parse } = reading
    let tree: Tree | null = null
    while (parse && !(tree = parse.advance()) && busy());
    if (parse && !tree) break
    reading = undefined
    if (notes.get(note.id) === note && note.loaded) learn(note, { text, folded: fold(text), ...read(text, tree, isBase(note.path)), nth: known.get(note)?.nth ?? ++count })
    news = true
  }
  if (reading || unread.size || earliest <= begin) return goOn()
  if (stale.size) later(earliest - begin)
  if (!news) return
  // Who listens may have to look at much. That must not take all the time while one note after the other arrives.
  if (begin < quiet) return later(quiet - begin)
  news = false
  const told = performance.now()
  for (const f of onIndex) f()
  quiet = performance.now() + 5 * (performance.now() - told)
}
let news = false
let quiet = 0
let count = 0

onText.add(note => {
  if (!note.loaded || unread.has(note)) return
  // Somebody who is writing in a very large note must not wait for this all the time.
  if (!stale.has(note)) {
    const at = performance.now() + 400 + (readOf(note)?.text.length ?? 0) / 400
    stale.set(note, at)
    earliest = Math.min(earliest, at)
  }
  later(400)
})
onMove.add(note => {
  if (notes.get(note.id) === note) return
  unread.delete(note)
  stale.delete(note)
  learn(note, undefined)
})
onNames.add(({ names, loaded }) => {
  for (const note of loaded) {
    if (notes.get(note.id) !== note || readOf(note) || reading?.note === note) continue
    stale.delete(note)
    unread.add(note)
  }
  // Links may lead somewhere else, even if no text has changed.
  news ||= names
  later(50)
})

/** Takes over what the server says about notes whose text is not here. */
export function learnFacts(list: Iterable<[Note, Facts & { size: number }]>) {
  for (const [note, { links, tags, aliases, properties, size }] of list) {
    if (!note.loaded && notes.get(note.id) === note) learn(note, { links, tags, aliases, properties, size, nth: known.get(note)?.nth ?? ++count })
  }
  news = true
  later(0)
}
/** Its text is no longer on this device. What it says is known all the same. */
export function forgetText(note: Note) {
  unread.delete(note)
  stale.delete(note)
  if (reading?.note === note) reading = undefined
  const content = readOf(note)
  if (content) learn(note, { ...content, text: undefined, folded: undefined, size: sizeOf(content) })
}
/** The text has been read as it is now. */
export const upToDate = (note: Note) => readOf(note) !== undefined && !unread.has(note) && !stale.has(note)
export const sizeOf = (content: Content) => content.size ??= new Blob([content.text!]).size

// --- What all notes together say

/** Takes over what a note says now, or that it is gone. */
function learn(note: Note, now: Content | undefined) {
  const all = known as Map<Note, Content>
  const before = all.get(note)
  if (now) all.set(note, now)
  else all.delete(note)
  readCount += Number(now?.text !== undefined) - Number(before?.text !== undefined)
  // Most changes are only in the text.
  const other = (list: (c: Content) => unknown[]) => !before || !now ? list((before ?? now)!).length > 0 : JSON.stringify(list(before)) !== JSON.stringify(list(now))
  if (!before && !now) return
  if (other(c => c.links.map(l => [l.name, l.embed]))) {
    for (const name of linkedNames(before)) {
      const from = linking.get(name)!
      from.delete(note)
      if (!from.size) linking.delete(name)
    }
    for (const name of linkedNames(now)) {
      const from = linking.get(name)
      if (from) from.add(note)
      else linking.set(name, new Set([note]))
    }
  }
  if (other(c => c.tags.map(t => t.name))) { countTags(before, -1); countTags(now, 1); tagList = undefined }
  if (other(c => c.properties)) properties = undefined
}

/** Before the name of something that is embedded. No name has it. */
const EMBED = '\n'
/** The notes with a link to something of this name, see `lastName`. Those that embed it are there once more. */
const linking = new Map<string, Set<Note>>()
const linkedNames = (content: Content | undefined) => new Set(content?.links.filter(l => l.name).flatMap(l => l.embed ? [lastName(l.name), EMBED + lastName(l.name)] : lastName(l.name)))
/** The links of a note by `lastName`, as soon as somebody asks for them. A note with a list of all others has thousands. */
const byLast = new WeakMap<Content, Map<string, Place[]>>()
/** All notes with links that lead to this path, as far as `leads` says so. */
export function linkingTo(path: string, leads: (name: string) => boolean): { from: Note; places: Place[] }[] {
  const last = lastName(path), found = []
  for (const from of linking.get(last) ?? []) {
    const content = known.get(from)!
    let links = byLast.get(content)
    if (!links) byLast.set(content, links = Map.groupBy(content.links.filter(l => l.name), l => lastName(l.name)))
    const places = links.get(last)!.filter(l => leads(l.name))
    if (places.length) found.push({ from, places, nth: content.nth })
  }
  return found.sort((a, b) => a.nth - b.nth)
}

/** All places in other notes that lead to this one. Empty while the notes are still being read for the first time. */
export const linksTo = (note: Note) => linkingTo(note.path, name => findNote(name) === note).filter(({ from }) => from !== note)
/** All other notes with this one embedded in them. Much less work, because most links are not embeds. */
export const embeddedIn = (note: Note): Note[] =>
  [...linking.get(EMBED + lastName(note.path)) ?? []].filter(from => from !== note && known.get(from)!.links.some(l => l.embed && l.name && findNote(l.name) === note))
/** What all notes say is known. */
export const allRead = () => !unread.size && !stale.size && !reading && (known.size === notes.size || !undone.unloaded.size)

export interface TagCount { key: string; name: string; count: number }
/** How often a tag is written in which way, and in how many notes it is. */
const tagged = new Map<string, { names: Map<string, number>; notes: number }>()
function countTags(content: Content | undefined, by: 1 | -1) {
  const own = new Set<string>()
  for (const { name } of content?.tags ?? []) {
    for (let end = name.indexOf('/'); ; end = name.indexOf('/', end + 1)) {
      const part = end < 0 ? name : name.slice(0, end)
      const key = nameKey(part)
      let tag = tagged.get(key)
      if (!tag) tagged.set(key, tag = { names: new Map(), notes: 0 })
      const times = (tag.names.get(part) ?? 0) + by
      if (times) tag.names.set(part, times)
      else tag.names.delete(part)
      own.add(key)
      if (end < 0) break
    }
  }
  for (const key of own) if (!(tagged.get(key)!.notes += by)) tagged.delete(key)
}
let tagList: readonly TagCount[] | undefined
/** All tags with the number of their notes. `Tee/Grün` also counts for `Tee`. */
export function allTags(): readonly TagCount[] {
  // The way it is written most often stands for all.
  return tagList ??= [...tagged].map(([key, { names, notes }]) => ({ key, name: [...names].reduce((a, b) => b[1] > a[1] || b[1] === a[1] && b[0] < a[0] ? b : a)[0], count: notes }))
    .sort((a, b) => order(a.key, b.key) || (a.key < b.key ? -1 : 1))
}

export interface KnownProperty { name: string; count: number; kind?: Kind; values: Map<string, { value: Simple; count: number }> }
let properties: Map<string, KnownProperty> | undefined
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

function order(a: string, b: string): number {
  const [x, y] = [a.split('/'), b.split('/')]
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const way = byName.compare(x[i], y[i])
    if (way) return way
  }
  return x.length - y.length
}
