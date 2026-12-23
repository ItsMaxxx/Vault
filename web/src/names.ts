import { known } from './index'
import { nameKey, pathOf, stem } from './notes'
import { fitsName } from './search'
import { ownSetting, setOwn } from './own'
import { place } from './place'
import { Note, notes, onVault } from './sync'

// Which notes somebody means who types a few letters, and how a link names a note.

/** So many are remembered and offered. */
export const MOST = 30

/** The notes opened last on this device, the newest first. Only their numbers, never a name. */
let recent: string[] = []
onVault.add(() => { try { recent = JSON.parse(ownSetting('recent') ?? '[]') } catch {} })
export function remember(id: string) {
  if (recent[0] === id) return
  recent = [id, ...recent.filter(r => r !== id)].slice(0, MOST)
  setOwn('recent', JSON.stringify(recent))
}

const isOpen = (id: string) => place().note === id
/** Without the open one: there one is already. */
export const recentNotes = (): Note[] => recent.map(id => notes.get(id)).filter(n => n !== undefined).filter(n => !isOpen(n.id))

export interface Fit { note: Note; score: number; alias?: string }
/** All notes that fit, in no order. */
export function fittingNotes(input: string): Fit[] {
  const found: Fit[] = []
  for (const note of notes.values()) {
    const { score, alias } = fitsName(input, stem(note.path), known.get(note)?.aliases)
    // The open one is not what somebody is looking for.
    const place = isOpen(note.id) ? -1 : recent.indexOf(note.id)
    if (score) found.push({ note, alias, score: score + (place < 0 ? 0 : 10 - place / 3) })
  }
  return found
}

/** The shortest way to write a link to this note. By the same rule as `findNote`, but also right for a note that was just made. */
export function linkToNote(note: Note): string {
  const parts = stem(note.path).split('/')
  for (let n = parts.length - 1; n > 0; n--) {
    const short = parts.slice(n).join('/')
    const wanted = `/${nameKey(pathOf(short))}`
    const [first] = [...notes.values()].map(other => ({ other, key: nameKey(other.path) })).filter(({ key }) => `/${key}`.endsWith(wanted))
      .sort((a, b) => a.key.length - b.key.length || (a.key < b.key ? -1 : 1))
    if (first?.other === note) return short
  }
  return parts.join('/')
}
