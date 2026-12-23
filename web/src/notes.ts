import type * as Y from 'yjs'
import { Note, notes, onNames, textOf } from './sync'

/** Names are equal if they differ only in case or in how accents are composed. */
export const nameKey = (s: string) => s.normalize('NFC').toLowerCase()
export const stem = (path: string) => path.replace(/\.md$/i, '')
/** A table made of notes, as Obsidian calls it. It is kept like a note, but its name always shows what it is. */
export const isBase = (path: string) => /\.base$/i.test(path)
/** The path that belongs to the name somebody has typed. */
export const pathOf = (name: string) => isBase(name) ? name.replace(/\.base$/i, '.base') : `${stem(name)}.md`
export const baseName = (path: string) => stem(path).split('/').pop()!
export const folderOf = (path: string) => path.split('/').slice(0, -1).join(' / ')
/**
 * The address names the open note and, after a colon, the place in it that a link leads to: `#<id>:#Heading` or `#<id>:<position>`.
 * So the back button, a reload and another tab know it as well.
 */
export const address = (id: string, to?: string | number) => `#${id}${to === undefined || to === '' ? '' : `:${typeof to === 'number' ? to : encodeURIComponent(`#${to}`)}`}`

let byName: Map<string, Note[]> | undefined
/** What was asked for before. Large pages ask for the same names again and again. */
const answers = new Map<string, Note | undefined>()
onNames.add(() => { byName = undefined; answers.clear() })

/** Finds the note a link means, by the same rule as `Names` in vault-md: a whole path or the end of one, the shortest wins. */
export function findNote(target: string): Note | undefined {
  // Notes that appear, change their path or go are announced a moment later.
  if (byName && answers.has(target)) return answers.get(target)
  const note = search(target)
  answers.set(target, note)
  return note
}
function search(target: string): Note | undefined {
  byName ??= Map.groupBy(notes.values(), n => nameKey(n.path).split('/').pop()!)
  const wanted = nameKey(pathOf(target.trim()))
  return byName.get(wanted.split('/').pop()!)
    ?.map(note => ({ note, key: nameKey(note.path) })).filter(({ key }) => `/${key}`.endsWith(`/${wanted}`))
    .sort((a, b) => a.key.length - b.key.length || (a.key < b.key ? -1 : 1))[0]?.note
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
