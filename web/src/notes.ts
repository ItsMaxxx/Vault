import type * as Y from 'yjs'
import { nameKey, pathOf } from './paths'
import { Note, notes, onNames, sync, textOf } from './sync'

export * from './paths'

/** What `place` reads. */
export const address = (id: string, to?: string | number) => `#${sync.vault}/${id}${to === undefined || to === '' ? '' : `:${typeof to === 'number' ? to : encodeURIComponent(`#${to}`)}`}`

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
