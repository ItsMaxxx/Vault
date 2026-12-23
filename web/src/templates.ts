import { EditorView } from '@codemirror/view'
import { addProperties, fillIn } from './fill'
import { frontMatter } from './links'
import { baseName } from './notes'
import { byTitle } from './search'
import { visibleRange } from './section'
import { Note, notes, textNow } from './sync'
import { toast } from './ui'
import { live } from './views'

// Notes in a folder called "Vorlagen" or "Templates" can be put into others.

export const templates = (): Note[] => [...notes.values()].filter(n => n.path.split('/').slice(0, -1).some(folder => /^(vorlagen?|templates?)$/i.test(folder))).sort(byTitle)

/** Puts a template at this place. Its properties go to the top of the note. */
export function insertTemplate(view: EditorView, template: Note, from: number, to: number) {
  if (!template.loaded) return toast('Diese Vorlage wird noch geladen.')
  const text = live.get(view)
  const note = [...notes.values()].find(n => n.text === text)
  const filled = fillIn(textNow(template), note ? baseName(note.path) : '', new Date())
  const length = frontMatter(filled)
  const body = filled.slice(length).replace(/\n$/, '')
  const yaml = filled.slice(filled.indexOf('\n') + 1, filled.lastIndexOf('\n---', length - 4) + 1).trimEnd()
  const doc = view.state.doc.toString()
  const properties = length ? addProperties(doc, yaml) : undefined
  const shown = view.state.field(visibleRange, false)
  // Only a section of the note is open, and its top lies outside.
  const reachable = !properties || !shown || properties.from >= shown.from
  if (!reachable) toast('Die Eigenschaften der Vorlage fehlen: Von hier aus ist nur dieser Abschnitt der Notiz änderbar.')
  // Behind the block at the top if the cursor is still before it.
  const top = frontMatter(doc)
  if (from < top) from = to = top
  const changes = view.state.changes([...properties && reachable ? [properties] : [], { from, to, insert: body }])
  view.dispatch({ changes, selection: { anchor: changes.mapPos(to, 1) }, userEvent: 'input.complete', scrollIntoView: true })
}
