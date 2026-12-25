import { result } from './sync'

// What this device knows about notes without having their text. A row for each note would take IndexedDB many seconds to read in a large
// vault, so many of them are stored together as one text. It is all in `meta`, where an older website does not look.

/** `list`: path and times. `facts`: what is written in the note. */
type Kind = 'list' | 'facts'
export const PIECES = { list: 64, facts: 512 }
/** The end of the number of a note is random. */
const pieceOf = (kind: Kind, id: string) => parseInt(id.slice(-4), 16) % PIECES[kind]
export const pieces = (kind: Kind) => IDBKeyRange.bound([kind], [kind, []])

/** The path, the number of the last change, and when it was made and changed. */
export type ListEntry = [path: string, seq: number | null, created: number, edited: number]

/** Changes entries, or removes those without a value. `newer` says that what is stored is to stay. */
export async function repack<T>(meta: IDBObjectStore, kind: Kind, changes: Iterable<[id: string, value: T | undefined]>, newer = (_stored: T, _value: T) => false) {
  await Promise.all([...Map.groupBy(changes, ([id]) => pieceOf(kind, id))].map(async ([n, list]) => {
    const piece: Record<string, T> = JSON.parse(await result<string | undefined>(meta.get([kind, n])) ?? '{}')
    for (const [id, value] of list) {
      if (value === undefined) delete piece[id]
      else if (!piece[id] || !newer(piece[id], value)) piece[id] = value
    }
    meta.put(JSON.stringify(piece), [kind, n])
  }))
}
/** Puts these in the place of everything. Each value is a text already. */
export async function pack(meta: IDBObjectStore, kind: Kind, all: Iterable<[id: string, json: string]>) {
  meta.delete(pieces(kind))
  // One after the other, so that the page can answer in between.
  for (const [n, list] of Map.groupBy(all, ([id]) => pieceOf(kind, id))) await result(meta.put(`{${list.map(([id, json]) => `"${id}":${json}`).join()}}`, [kind, n]))
}
export const unpack = <T>(texts: string[]): [id: string, value: T][] => texts.flatMap(text => Object.entries<T>(JSON.parse(text)))
