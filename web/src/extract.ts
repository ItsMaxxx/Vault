import { EditorView, keymap } from '@codemirror/view'
import * as Y from 'yjs'
import { placeIn, write } from './attach'
import { plain } from './index'
import { findLinks, frontMatter } from './links'
import { linkToNote } from './names'
import { allowedPath, baseName, nameKey, pathOf, stem } from './notes'
import { findSection } from './section'
import { create, Note, notes, ready, textOf } from './sync'
import { askName, toast } from './ui'
import { live } from './views'

// Makes a note of its own from what is selected. In its place stands the new note, embedded or as a link.

/** The first line, without what a name must not have. */
function nameFor(text: string): string {
  const [line = ''] = text.split('\n').map(plain).filter(Boolean)
  const words = line.replace(/[<>:"/\\|?*#^[\]\p{Cc}]/gu, ' ').replace(/\s+/g, ' ').trim()
  const short = words.length > 60 ? words.slice(0, 60).replace(/\s\S*$/, '') : words
  return short.replace(/^[.\s]+|[.\s]+$/g, '')
}

/** A link such as `[[#Heading]]` means the note it is in. Those whose heading stays behind get its name. */
function withOwnLinks(text: string, whole: string, source: Note): string {
  let out = '', at = 0
  for (const link of findLinks(text)) {
    if (link.name || !link.anchor || findSection(text, link.anchor) || !findSection(whole, link.anchor)) continue
    const wiki = /^!?\[\[/.test(text.slice(link.from, link.to))
    const hash = text.indexOf('#', wiki ? link.from : text.lastIndexOf('](', link.to))
    if (hash < 0 || hash > link.to) continue
    out += text.slice(at, hash) + (wiki ? linkToNote(source) : encodeURIComponent(linkToNote(source)).replace(/[()]/g, c => c === '(' ? '%28' : '%29'))
    at = hash
  }
  return out + text.slice(at)
}

export async function extract(view: EditorView) {
  const text = live.get(view)
  const { doc, selection: { main } } = view.state
  if (!text || view.state.readOnly) return
  if (main.empty || !view.state.sliceDoc(main.from, main.to).trim()) return toast('Markiere zuerst den Text, aus dem eine eigene Notiz werden soll.')
  if (!ready()) return toast('Beim allerersten Mal braucht Vault eine Verbindung zum Server.')
  if (main.from < frontMatter(doc.toString())) return toast('Die Eigenschaften oben in der Notiz lassen sich nicht herauslösen. Markiere erst den Text darunter.')
  let { from, to } = main
  const first = doc.lineAt(from), last = doc.lineAt(to)
  // Up to the start of a line means up to the end of the one before.
  if (to === last.from) to--
  const indent = /^[ \t]*/.exec(first.text)![0]
  const lines = from <= first.from + indent.length && to === doc.lineAt(to).to
  if (lines) from = first.from
  const source = [...notes.values()].find(n => n.text === text)
  const place = placeIn(view, from, to)
  if (!source || !place) return

  const folder = source.path.split('/').slice(0, -1).map(part => `${part}/`).join('')
  const name = await askName('Auswahl als neue Notiz', 'Anlegen', folder + nameFor(view.state.sliceDoc(from, to)), name =>
    !allowedPath(pathOf(name)) ? 'So kann eine Notiz nicht heißen. Nicht erlaubt sind zum Beispiel : ? * " < > | # ^ [ ]'
      : [...notes.values()].some(n => nameKey(n.path) === nameKey(pathOf(name))) ? 'Eine Notiz mit diesem Namen gibt es schon.' : undefined)
  if (!name) return

  // It may have been changed elsewhere in the meantime.
  const index = (at: Y.RelativePosition) => Y.createAbsolutePositionFromRelativePosition(at, text.doc!)?.index
  const start = index(place.from), end = index(place.to)
  if (notes.get(source.id) !== source || start === undefined || end === undefined || start >= end) return toast('Diese Stelle gibt es nicht mehr. Es wurde nichts geändert.')
  const whole = text.toString()
  const content = withOwnLinks(whole.slice(start, end), whole, source)
  // First the new note, so that the text is never nowhere.
  const note = create(pathOf(name))
  textOf(note).insert(0, `${lines && indent ? content.replaceAll(`\n${indent}`, '\n').slice(indent.length) : content}\n`)
  const bullet = /^(?:[-*+]|\d+[.)])[ \t]+/.exec(content.slice(indent.length))?.[0] ?? ''
  // Only a line that begins with it shows an embed. Below another point of a list it would end the list.
  const link = lines && !indent ? `![[${linkToNote(note)}]]` : `${lines ? indent + bullet : ''}[[${linkToNote(note)}]]`
  if (write(place, link) === undefined) return toast(`„${baseName(note.path)}“ ist angelegt, aber hier ließ sich der Text nicht ersetzen.`)
  toast(`„${stem(name)}“ ist jetzt eine eigene Notiz.`)
}
export const extractKey = keymap.of([{ key: 'Mod-Shift-x', run: view => { extract(view); return true } }])
