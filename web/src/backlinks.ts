import { findLinks, frontMatter, Link } from './links'
import { findNote } from './notes'
import { Note, notes, onNames, onText, textNow } from './sync'

// Knows the links in all notes, also without a connection: every device has all of them.

export interface Place extends Link {
  /** The line around it, without marks. */
  line: string
}
const known = new Map<Note, Place[]>()
/** Read again soon. */
const stale = new Set<Note>()
/** Called when links have changed or lead somewhere else. */
export const onLinks = new Set<() => void>()

let timer = 0
function later(ms: number) { timer ||= window.setTimeout(work, ms) }

/** Reads a few notes at a time, so that the page can answer in between. */
function work() {
  timer = 0
  const end = performance.now() + 8
  for (const note of stale) {
    stale.delete(note)
    if (notes.get(note.id) === note) known.set(note, read(textNow(note)))
    if (performance.now() > end) break
  }
  if (stale.size) later(10)
  else for (const f of onLinks) f()
}

onText.add(note => { if (note.loaded) { stale.add(note); later(400) } })
onNames.add(() => {
  for (const note of known.keys()) if (notes.get(note.id) !== note) known.delete(note)
  for (const note of notes.values()) if (note.loaded && !known.has(note)) stale.add(note)
  later(50)
})

function read(text: string): Place[] {
  const properties = frontMatter(text)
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
function plain(text: string) {
  return text.replace(/!?\[\[(?:[^\]|]*?\\?\|)?([^\]]*)\]\]/g, '$1').replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^[\s>]*(?:[-*+] (?:\[.\] )?|\d+[.)] |#+ )?/, '').replace(/<\/?\w+[^>]*>|\*\*|==|~~|`|\\(?=[|*_])/g, ' ').replace(/\s*\|\s*/g, ' · ').replace(/\s+/g, ' ').replace(/^[ ·]+|[ ·]+$/g, '')
}

/** All places in other notes that lead to this one. Empty while the notes are still being read for the first time. */
export function linksTo(note: Note): { from: Note; places: Place[] }[] {
  const found = []
  for (const [from, links] of known) {
    if (from === note) continue
    const places = links.filter(l => l.name && findNote(l.name) === note)
    if (places.length) found.push({ from, places })
  }
  return found
}
/** All notes are here and have been read. */
export const allRead = () => stale.size === 0 && [...notes.values()].every(note => note.loaded)
