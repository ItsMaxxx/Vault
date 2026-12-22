import { EditorView } from '@codemirror/view'
import { createEditor, destroyEditor, live, settings } from './editor'
import { getNote, pages } from './notes'
import { findSection, guard, sectionOnly, unguarded } from './section'

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const noteSelect = $<HTMLSelectElement>('note')
const modeSelect = $<HTMLSelectElement>('mode')
const status = $('status')
const sheet = $<HTMLDialogElement>('sheet')

let page: EditorView | undefined
let sheetView: EditorView | undefined
let openedIn = 0

function open(name: string) {
  if (page) destroyEditor(page)
  $('editor').replaceChildren()
  // A narrow touch screen edits embeds in a sheet, everything else in place.
  const phone = matchMedia('(pointer: coarse) and (max-width: 600px)').matches
  settings.mode = modeSelect.value === 'auto' ? (phone ? 'sheet' : 'inline') : modeSelect.value as 'inline' | 'sheet'
  const start = performance.now()
  page = createEditor({ parent: $('editor'), name, text: getNote(name)!, place: name })
  requestAnimationFrame(() => setTimeout(() => { openedIn = Math.round(performance.now() - start); check() }))
}

settings.openSheet = target => {
  const [name, ...rest] = target.split('#')
  const text = getNote(name)!
  const range = rest.length ? findSection(text.toString(), rest.join('#')) : null
  $('sheet-title').textContent = target
  sheet.showModal()
  sheetView = createEditor({ parent: $('sheet-editor'), name, text, place: `sheet>${target}`, extra: range ? sectionOnly(range) : [] })
  sheetView.focus()
}
$('sheet-close').onclick = () => sheet.close()
sheet.addEventListener('close', () => { if (sheetView) destroyEditor(sheetView); sheetView = undefined })

/** Compares every open editor with the shared text. */
function check() {
  let wrong = 0
  for (const [view, text] of live) if (view.state.doc.toString() !== text.toString()) wrong++
  const bad = wrong > 0 || guard.breaches > 0
  status.className = bad ? 'bad' : ''
  status.textContent = bad
    ? `Fehler: ${wrong} Editoren abweichend, ${guard.breaches} Änderungen außerhalb des Abschnitts`
    : `Alles gleich · geöffnet in ${openedIn} ms`
}
setInterval(check, 1000)

for (const p of pages) noteSelect.add(new Option(p, p))
noteSelect.value = 'Koffein und Schlaf'
noteSelect.onchange = () => open(noteSelect.value)
modeSelect.onchange = () => open(noteSelect.value)
open(noteSelect.value)

if (import.meta.env.DEV) Object.assign(window, { vault: { live, getNote, guard, unguarded, check, open } })
