import type * as Y from 'yjs'
import { byName } from './match'
import { baseName, nameKey, pathOf, stem } from './paths'
import { Note, notes, onMove, sync, textOf } from './sync'

export * from './paths'

/** What `place` reads. */
export const address = (id: string, to?: string | number) => `#${sync.vault}/${id}${to === undefined || to === '' ? '' : `:${typeof to === 'number' ? to : encodeURIComponent(`#${to}`)}`}`

// --- All names, always as they are now. A change costs only what the notes with the old and the new name cost.

interface Name { path: string; key: string; last: string; title: string; /** Its place in `allNotes`. */ rank: number }
const names = new Map<Note, Name>()
/** By the last part of the path, in small letters and with its ending. */
const sameLast = new Map<string, Set<Note>>()
const lastPart = (key: string) => key.slice(key.lastIndexOf('/') + 1)
/** What was asked for before. Large pages ask for the same names again and again. */
const answers = new Map<string, Note | undefined>()
/** Those answers, by the last part of the name: only notes of that name can change them. */
const asked = new Map<string, string[]>()
/** Come, gone or renamed since the names were brought up to date, and since they were sorted. */
const moved = new Set<Note>(), unsorted = new Set<Note>()
onMove.add(note => { moved.add(note) })

function settle() {
  if (!moved.size) return
  const forget = (last: string) => { for (const target of asked.get(last) ?? []) answers.delete(target); asked.delete(last) }
  for (const note of moved) {
    unsorted.add(note)
    const old = names.get(note)
    if (old) {
      const same = sameLast.get(old.last)!
      same.delete(note)
      if (!same.size) sameLast.delete(old.last)
      names.delete(note)
      forget(old.last)
    }
    if (notes.get(note.id) !== note) continue
    const { path } = note, key = nameKey(path), last = lastPart(key)
    names.set(note, { path, key, last, title: baseName(path), rank: 0 })
    const same = sameLast.get(last)
    if (same) same.add(note)
    else sameLast.set(last, new Set([note]))
    forget(last)
  }
  moved.clear()
}

/** The best of those that fit: the shortest path wins. */
function best(last: string, fits: (key: string) => boolean): Note | undefined {
  settle()
  let found: Note | undefined, name: Name | undefined
  for (const note of sameLast.get(last) ?? []) {
    const other = names.get(note)!
    if (fits(other.key) && (!name || (other.key.length - name.key.length || (other.key < name.key ? -1 : other.key > name.key ? 1 : note.nth - found!.nth)) < 0)) [found, name] = [note, other]
  }
  return found
}
const endingWith = (wanted: string) => best(lastPart(wanted), key => `/${key}`.endsWith(`/${wanted}`))

/** Finds the note a link means, by the same rule as `Names` in vault-md: a whole path or the end of one, the shortest wins. */
export function findNote(target: string): Note | undefined {
  settle()
  if (answers.has(target)) return answers.get(target)
  const wanted = nameKey(pathOf(target.trim()))
  const note = endingWith(wanted), last = lastPart(wanted)
  answers.set(target, note)
  const before = asked.get(last)
  if (before) before.push(target)
  else asked.set(last, [target])
  return note
}
/** Two names can only mean the same note if this is the same. */
export const lastName = (target: string) => lastPart(nameKey(pathOf(target.trim())))
/** The note with exactly this path, however its letters are written. */
export const noteAt = (path: string): Note | undefined => { const wanted = nameKey(path); return best(lastPart(wanted), key => key === wanted) }
/** The shortest way to write a link to this note. */
export function linkToNote(note: Note): string {
  const parts = stem(note.path).split('/')
  for (let n = parts.length - 1; n > 0; n--) {
    const short = parts.slice(n).join('/')
    if (endingWith(nameKey(pathOf(short))) === note) return short
  }
  return parts.join('/')
}

let sorted: readonly Note[] = []
const order = (a: Note, b: Note) => {
  const [x, y] = [names.get(a)!, names.get(b)!]
  return byName.compare(x.title, y.title) || byName.compare(x.path, y.path) || a.nth - b.nth
}
/** All notes in the order of their titles. The same array as long as nothing has moved. */
export function allNotes(): readonly Note[] {
  settle()
  if (!unsorted.size) return sorted
  const rest = sorted.filter(note => !unsorted.has(note))
  const out: Note[] = []
  let at = 0
  for (const note of [...unsorted].filter(note => names.has(note)).sort(order)) {
    let low = at, high = rest.length
    while (low < high) {
      const middle = low + high >> 1
      if (order(rest[middle], note) < 0) low = middle + 1
      else high = middle
    }
    while (at < low) out.push(rest[at++])
    out.push(note)
  }
  while (at < rest.length) out.push(rest[at++])
  unsorted.clear()
  out.forEach((note, i) => { names.get(note)!.rank = i })
  return sorted = out
}
export function byTitle(a: Note, b: Note): number {
  allNotes()
  const x = names.get(a), y = names.get(b)
  // One that was just deleted may still be on the screen.
  return x && y ? x.rank - y.rank : byName.compare(baseName(a.path), baseName(b.path)) || byName.compare(a.path, b.path)
}

/** Whether a new note may have this path, by the same rules as `check_path` in vault-md. */
export function allowedPath(path: string): boolean {
  const parts = path.split('/')
  const [name, ...folders] = parts.toReversed()
  return /\.(md|base)$/.test(path) && [...path].length <= 200 && !/[<>:"\\|?*#^[\]\p{Cc}]/u.test(path) && !/\s\.(md|base)$/.test(path)
    && !folders.some(folder => /\.(md|base)$/i.test(folder)) && !/^\.(md|base)$/.test(name) && parts.every(part => {
      const [start] = part.split('.')
      return part && new TextEncoder().encode(part).length <= 255 && !/^[.\s]|[.\s]$/.test(part)
        && !/^(CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(COM|LPT)[1-9¹²³])$/i.test(start.trimEnd()) && !([...start].length <= 8 && /~\d+$/.test(start))
    })
}

export function getNote(target: string): Y.Text | undefined {
  const note = findNote(target)
  return note?.loaded ? textOf(note) : undefined
}
