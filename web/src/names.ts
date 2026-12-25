import { known } from './index'
import { fold } from './fold'
import { stem } from './notes'
import { fitsFolded } from './search'
import { ownSetting, setOwn } from './own'
import { place } from './place'
import { Note, notes, onMove, onVault } from './sync'

// Which notes somebody means who types a few letters.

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

/** Without the open one: there one is already. */
export const recentNotes = (): Note[] => { const open = place().note; return recent.map(id => notes.get(id)).filter(n => n !== undefined).filter(n => n.id !== open) }

/** The paths as they are compared. */
const folded = new Map<Note, string>()
onMove.add(note => { folded.delete(note) })
function foldedPath(note: Note): string {
  let path = folded.get(note)
  if (path === undefined) folded.set(note, path = fold(stem(note.path)).text)
  return path
}

export interface Fit { note: Note; score: number; alias?: string }
/** All notes that fit, in no order. */
export function fittingNotes(input: string): Fit[] {
  const found: Fit[] = []
  const typed = fold(input.trim()).text, open = place().note
  for (const note of notes.values()) {
    const { score, alias } = fitsFolded(typed, foldedPath(note), known.get(note)?.aliases)
    if (!score) continue
    // The open one is not what somebody is looking for.
    const place = note.id === open ? -1 : recent.indexOf(note.id)
    found.push({ note, alias, score: score + (place < 0 ? 0 : 10 - place / 3) })
  }
  return found
}
/** The best of them. `title` decides between those that fit equally well. */
export const bestOf = <T extends { score: number; title: string }>(found: T[]): T[] =>
  found.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title, 'de')).slice(0, MOST)
