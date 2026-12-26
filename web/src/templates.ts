import { EditorView } from '@codemirror/view'
import { placeIn, placeNow } from './attach'
import { addProperties, fillIn } from './fill'
import { frontMatter } from './links'
import { allNotes, baseName } from './notes'
import { visibleRange } from './section'
import { fetchText, Note, noteOf, sync, textNow } from './sync'
import { notHere, toast } from './ui'
import { live } from './views'

// Notes in a folder called "Vorlagen" or "Templates" can be put into others.

let all: readonly Note[] = [], found: Note[] = []
export function templates(): Note[] {
  const now = allNotes()
  if (now !== all) found = now.filter(n => /(^|\/)(vorlagen?|templates?)\//i.test(n.path))
  all = now
  return found
}

/** Puts a template at this place. Its properties go to the top of the note. */
export async function insertTemplate(view: EditorView, template: Note, from: number, to: number) {
  if (!template.loaded) {
    if (!sync.lean) return toast('Diese Vorlage wird noch geladen.')
    const place = placeIn(view, from, to), typed = view.state.sliceDoc(from, to)
    if (!await fetchText(template)) return toast(notHere('Diese Vorlage'))
    const now = place && live.get(view) === place.text && placeNow(place)
    if (!now) return
    // What was typed behind it in the meantime stays.
    from = now.from
    to = view.state.sliceDoc(from, from + typed.length) === typed ? from + typed.length : from
  }
  const text = live.get(view)
  const note = noteOf(text)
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
