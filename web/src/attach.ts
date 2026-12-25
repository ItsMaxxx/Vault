import { EditorView } from '@codemirror/view'
import * as Y from 'yjs'
import { add, linked, linkTo, MAX_SIZE } from './files'
import { isPicture } from './pictures'
import { noteOf } from './sync'
import { button, drop, el, info, showInfo, toast } from './ui'
import { live } from './views'

// Puts pictures and other files into a note: pasted, dropped, chosen or just photographed.

/** A selection in a note that stays where it is while something else changes the text. */
export interface Place { view: EditorView; text: Y.Text; from: Y.RelativePosition; to: Y.RelativePosition }
export function placeIn(view: EditorView, from: number, to = from): Place | undefined {
  const text = live.get(view)
  if (!text || view.state.readOnly) return
  const relative = (at: number) => Y.createRelativePositionFromTypeIndex(text, Math.min(at, text.length))
  return { view, text, from: relative(from), to: relative(to) }
}

export function placeNow({ text, from, to }: Place): { from: number; to: number } | undefined {
  const index = (at: Y.RelativePosition) => Y.createAbsolutePositionFromRelativePosition(at, text.doc!)?.index
  const now = { from: index(from), to: index(to) }
  if (now.from !== undefined && now.to !== undefined) return now as { from: number; to: number }
}

const two = (n: number) => String(n).padStart(2, '0')
/** As Obsidian names what has no name of its own. */
function pastedName(type: string) {
  const d = new Date()
  const time = [d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()].map(two).join('')
  const ending = type.split('/')[1]?.replace('jpeg', 'jpg').replace(/\+.*/, '').replace(/[^\w]/g, '') || 'png'
  return `Pasted image ${d.getFullYear()}${time}.${ending}`
}

async function insertFiles(list: File[], place: Place | undefined, pasted = false) {
  if (!place) return toast('Hier lässt sich nichts einfügen.')
  const note = noteOf(place.text)
  if (!note) return toast('Diese Notiz gibt es nicht mehr.')
  const wrong = (why: string, files: File[]) => { if (files.length) toast(`${why}: ${files.map(f => f.name).join(', ')}`) }
  const markdown = list.filter(f => /\.(md|base)$/i.test(f.name))
  const large = list.filter(f => f.size > MAX_SIZE)
  wrong('Notizen lassen sich nicht als Anhang einfügen', markdown)
  wrong('Größer als 100 MB, nicht eingefügt', large)
  for (const file of list) {
    if (markdown.includes(file) || large.includes(file)) continue
    // Cameras and the clipboard call everything the same.
    const nameless = file.type.startsWith('image/') && (pasted || /^image\.\w+$/i.test(file.name))
    let added
    try {
      // What was chosen may change or vanish on the device before it has been sent.
      const copy = new Blob([await file.arrayBuffer()], { type: file.type })
      added = await add(copy, nameless ? pastedName(file.type) : file.name, note)
    } catch (error) {
      console.warn(error)
      wrong('Lässt sich nicht lesen', [file])
      continue
    }
    const link = `${isPicture(added.path) ? '!' : ''}[[${linkTo(added.path)}]]`
    const at = write(place, link)
    if (at === undefined) return toast('Diese Stelle gibt es nicht mehr. Die Datei selbst ist trotzdem im Vault.')
    await linked(added.id, note, at)
  }
}

/** Writes at the place, which then lies behind it. Returns where it begins. */
export function write(place: Place, link: string): number | undefined {
  const { view, text } = place
  const now = placeNow(place)
  if (!now) return
  const { from, to } = now
  // Several files stand below each other.
  const before = text.toString().slice(0, from)
  const insert = before.endsWith(']]') && place.from === place.to ? `\n${link}` : link
  const at = from + insert.length - link.length
  if (live.get(view) === text && !view.state.readOnly) {
    view.dispatch({ changes: { from, to, insert }, selection: { anchor: from + insert.length }, userEvent: 'input.paste', scrollIntoView: true })
  } else text.doc!.transact(() => { text.delete(from, to - from); text.insert(from, insert) }, 'files')
  // The section that is shown may not allow it.
  if (text.toString().slice(at, at + link.length) !== link) return
  place.from = place.to = Y.createRelativePositionFromTypeIndex(text, from + insert.length)
  return at
}

const filesOf = (data: DataTransfer | null) => [...data?.files ?? []]
export const attachFiles = EditorView.domEventHandlers({
  paste(event, view) {
    const list = filesOf(event.clipboardData)
    // Word and Excel add a picture of the text that was copied.
    if (!list.length || event.clipboardData!.getData('text/plain').trim()) return false
    const { from, to } = view.state.selection.main
    insertFiles(list, placeIn(view, from, to), true)
    event.preventDefault()
    return true
  },
  drop(event, view) {
    const list = filesOf(event.dataTransfer)
    if (!list.length) return false
    insertFiles(list, placeIn(view, view.posAtCoords({ x: event.clientX, y: event.clientY }, false)))
    event.preventDefault()
    return true
  }
})
// Beside an editor the browser would leave the page and open the file.
for (const type of ['dragover', 'drop'] as const) {
  addEventListener(type, e => {
    if (!e.dataTransfer?.types.includes('Files') || e.defaultPrevented) return
    e.preventDefault()
    if (type === 'dragover' && !(e.target as Element).closest?.('.cm-content')) e.dataTransfer.dropEffect = 'none'
  })
}

/** Lets somebody choose what to insert here. */
export function chooseFiles(view: EditorView, from: number, to = from) {
  const place = placeIn(view, from, to)
  const choose = (accept: string, camera = false) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = accept
    input.multiple = !camera
    if (camera) input.capture = 'environment'
    input.onchange = () => insertFiles([...input.files ?? []], place)
    // Without it Safari may forget the input before something is chosen.
    input.hidden = true
    document.body.append(input)
    input.oncancel = () => input.remove()
    input.click()
    setTimeout(() => input.remove(), 10 * 60_000)
  }
  if (!matchMedia('(pointer: coarse)').matches) return choose('')
  const option = (text: string, accept: string, camera?: boolean) => button(text, () => { choose(accept, camera); drop(info) })
  showInfo('Einfügen', el('div', 'choices', option('Foto aufnehmen', 'image/*', true), option('Bild auswählen', 'image/*'), option('Andere Datei', '')))
}

/** The editor with the cursor. `EditorView.findFromDOM` would take the first embed in it, or any editor if none has the focus. */
export function activeEditor(): EditorView | undefined {
  for (const [view] of live) if (view.contentDOM === document.activeElement) return view
}

/** Makes this button insert something where the cursor is, or else at the end of what `page` returns. */
export function attachButton(b: HTMLElement, page: () => EditorView | undefined) {
  // The cursor and the keyboard of a phone stay.
  b.onmousedown = e => e.preventDefault()
  b.onclick = () => {
    const outer = page()
    if (!outer) return
    const active = activeEditor()
    if (active && outer.dom.contains(active.dom)) chooseFiles(active, active.state.selection.main.from, active.state.selection.main.to)
    else chooseFiles(outer, outer.state.doc.length)
  }
}
