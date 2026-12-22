import type * as Y from 'yjs'
import { Note, notes, onNames, textOf } from './sync'

/** Names are equal if they differ only in case or in how accents are composed. */
export const nameKey = (s: string) => s.normalize('NFC').toLowerCase()
export const stem = (path: string) => path.replace(/\.md$/i, '')
export const baseName = (path: string) => stem(path).split('/').pop()!

let byName: Map<string, Note[]> | undefined
onNames.add(() => { byName = undefined })

/** Finds the note a link means, by the same rule as `Names` in vault-md: a whole path or the end of one, the shortest wins. */
export function findNote(target: string): Note | undefined {
  byName ??= Map.groupBy(notes.values(), n => nameKey(n.path).split('/').pop()!)
  const wanted = nameKey(`${stem(target.trim())}.md`)
  return byName.get(wanted.split('/').pop()!)
    ?.map(note => ({ note, key: nameKey(note.path) })).filter(({ key }) => `/${key}`.endsWith(`/${wanted}`))
    .sort((a, b) => a.key.length - b.key.length || (a.key < b.key ? -1 : 1))[0]?.note
}

export function getNote(target: string): Y.Text | undefined {
  const note = findNote(target)
  return note?.loaded ? textOf(note) : undefined
}
