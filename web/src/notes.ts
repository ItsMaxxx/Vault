import type * as Y from 'yjs'
import { Note, notes, onNames, textOf } from './sync'

/** Names are equal if they differ only in case or in how accents are composed. */
export const nameKey = (s: string) => s.normalize('NFC').toLowerCase()
export const stem = (path: string) => path.replace(/\.md$/i, '')
export const baseName = (path: string) => stem(path).split('/').pop()!

let byName: Map<string, Note[]> | undefined
onNames.add(() => { byName = undefined })

/** Finds the note a link means: a name anywhere, or a path or the end of one. The shortest path wins, a full match is always the shortest. */
export function findNote(target: string): Note | undefined {
  byName ??= Map.groupBy(notes.values(), n => nameKey(baseName(n.path)))
  const wanted = nameKey(stem(target.trim()))
  return byName.get(wanted.split('/').pop()!)
    ?.filter(n => `/${nameKey(stem(n.path))}`.endsWith(`/${wanted}`))
    .sort((a, b) => a.path.length - b.path.length || (a.path < b.path ? -1 : 1))[0]
}

export function getNote(target: string): Y.Text | undefined {
  const note = findNote(target)
  return note?.loaded ? textOf(note) : undefined
}
