import { hasPage, searchFor, startSearch } from './finder'
import { fileName, files, onFiles } from './files'
import { known, onIndex } from './index'
import { address, allowedPath, baseName, folderOf, nameKey, stem } from './notes'
import { byTitle, fitsName } from './search'
import { notes, onNames, ready } from './sync'
import { $, dialogOpen, drop, el, openDialog, storage, uncover } from './ui'
import { settings } from './views'

// Opens a note by a few letters of its name.

const dialog = $<HTMLDialogElement>('quick')
const field = $<HTMLInputElement>('quick-input')
const list = $('quick-list')
const MOST = 30

/** The notes opened last on this device, the newest first. Only their numbers, never a name. */
let recent: string[] = []
try { recent = JSON.parse(storage(() => localStorage.getItem('recent')) ?? '[]') } catch {}
export function remember(id: string) {
  if (recent[0] === id) return
  recent = [id, ...recent.filter(r => r !== id)].slice(0, MOST)
  storage(() => localStorage.setItem('recent', JSON.stringify(recent)))
}

const isOpen = (id: string) => location.hash.startsWith(`#${id}`)

interface Entry { title: string; below: string; href?: string; run: () => void }
let shown: Entry[] = []
let chosen = 0

function entriesFor(input: string): Entry[] {
  const note = (id: string, path: string, alias = ''): Entry => ({
    title: baseName(path), below: [folderOf(path), alias && `auch: ${alias}`].filter(Boolean).join(' · '),
    href: address(id), run: () => { settings.openNote(id) }
  })
  if (!input) {
    // The open one is where one is already.
    const before = recent.map(id => notes.get(id)).filter(n => n !== undefined).filter(n => !isOpen(n.id))
    return (before.length ? before : [...notes.values()].sort(byTitle)).slice(0, MOST).map(n => note(n.id, n.path))
  }
  const found: { score: number; entry: Entry }[] = []
  for (const n of notes.values()) {
    const { score, alias } = fitsName(input, stem(n.path), known.get(n)?.aliases)
    // The open one is not what somebody is looking for.
    const place = isOpen(n.id) ? -1 : recent.indexOf(n.id)
    if (score) found.push({ score: score + (place < 0 ? 0 : 10 - place / 3), entry: note(n.id, n.path, alias) })
  }
  for (const { path } of files.values()) {
    const { score } = fitsName(input, path)
    // Whoever looks for a name means a note first.
    if (score) found.push({ score: score / 2, entry: { title: fileName(path), below: [folderOf(path), 'Anhang'].filter(Boolean).join(' · '), run: () => settings.openFile({ name: path, anchor: '' }) } })
  }
  const out = found.sort((a, b) => b.score - a.score || a.entry.title.localeCompare(b.entry.title, 'de')).slice(0, MOST).map(f => f.entry)
  out.push({ title: `„${input}“ in allen Texten suchen`, below: '', run: () => { searchFor(input) } })
  if (mayAdd(input)) out.push({ title: `„${stem(input)}“ neu anlegen`, below: '', run: () => { settings.addNote(stem(input)) } })
  return out
}
function mayAdd(input: string) {
  const path = `${stem(input)}.md`
  return ready() && allowedPath(path) && ![...notes.values()].some(n => nameKey(n.path) === nameKey(path))
}

let drawn = ''
/** `stay`: something has changed elsewhere, and what was chosen stays chosen. */
function show(stay = false) {
  const before = shown[chosen]
  const key = (e: Entry) => e.href ?? e.title + e.below
  shown = entriesFor(field.value.trim())
  const now = JSON.stringify(shown)
  if (stay && now === drawn) return
  drawn = now
  list.replaceChildren(...shown.map((entry, i) => {
    const a = el('a', '', el('span', '', entry.title), el('span', 'muted', entry.below))
    a.id = `quick-${i}`
    a.role = 'option'
    a.tabIndex = -1
    if (entry.href) a.href = entry.href
    a.onclick = e => {
      if (entry.href && (e.ctrlKey || e.metaKey || e.shiftKey)) return
      e.preventDefault()
      open(entry)
    }
    return a
  }))
  choose(stay && before ? Math.max(0, shown.findIndex(e => key(e) === key(before))) : 0)
}
const refresh = () => { if (dialog.open) show(true) }
onNames.add(refresh)
onFiles.add(refresh)
onIndex.add(refresh)
function choose(i: number) {
  chosen = Math.max(0, Math.min(i, shown.length - 1))
  for (const [n, a] of [...list.children].entries()) a.ariaSelected = String(n === chosen)
  field.setAttribute('aria-activedescendant', shown.length ? `quick-${chosen}` : '')
  list.children[chosen]?.scrollIntoView({ block: 'nearest' })
}
async function open(entry: Entry | undefined) {
  if (!entry) return
  await uncover(0)
  entry.run()
}

export function openQuick() {
  if (dialog.open) return field.select()
  if (dialogOpen()) return
  field.value = ''
  show()
  openDialog(dialog)
  field.focus()
}
field.oninput = () => show()
field.onkeydown = e => {
  if (e.isComposing) return
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') choose(chosen + (e.key === 'ArrowDown' ? 1 : -1))
  else if (e.key === 'Enter' && e.shiftKey && mayAdd(field.value.trim())) { const name = stem(field.value.trim()); open({ title: '', below: '', run: () => { settings.addNote(name) } }) }
  else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && shown[chosen]?.href) window.open(`/${shown[chosen].href}`, '_blank')
  else if (e.key === 'Enter') open(shown[chosen])
  else return
  e.preventDefault()
}
$('quick-form').onsubmit = e => { e.preventDefault(); open(shown[chosen]) }
$('quick-close').onclick = () => drop(dialog)
$('quick-open').onclick = openQuick

// Like in Obsidian. The page draws only what is on the screen, so the search of the browser would miss the rest.
const APPLE = /Mac|iP(hone|ad|od)/.test(navigator.platform)
addEventListener('keydown', e => {
  if (!(APPLE ? e.metaKey : e.ctrlKey) || e.altKey || e.defaultPrevented) return
  const key = e.key.toLowerCase()
  if (key === 'o' && !e.shiftKey) { e.preventDefault(); openQuick() }
  else if (key === 'f' && !dialogOpen()) {
    const onPage = !e.shiftKey
    if (onPage && !hasPage()) return
    // Asked for once more, the browser may search itself.
    if (onPage && document.activeElement === $('filter') && $<HTMLInputElement>('only').checked) return
    e.preventDefault()
    startSearch(onPage)
  }
})
