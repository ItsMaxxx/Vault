import { EditorView } from '@codemirror/view'
import { attachButton } from './attach'
import { createEditor, destroyEditor } from './editor'
import { download, fileName, files, keepsAll, keptStatus, leftFiles, setKeepsAll, waitingCount } from './files'
import { noteLink, pageShown, searchFor, showList } from './finder'
import { allRead, linksTo, onIndex } from './index'
import { address, allowedPath, baseName, byTitle, findNote, folderOf, getNote, isBase, noteAt, pathOf, stem } from './notes'
import { NEW_BASE } from './base-view'
import { askProperty, focusText } from './panel'
import { choice, choose, touch } from './lean'
import { remember } from './names'
import './quick'
import { showWords, wordsLater } from './bar'
import * as probe from './probe'
import { showHits } from './reveal'
import { isFile } from './render'
import { findSection, guard, unguarded } from './section'
import { agrees } from './shared'
import { Choice, create, leftovers, named, Note, noteOf, notes, onNames, onVault, onVaults, ready, start, startAgain, sync, textOf, undone, unsentCount, want } from './sync'
import { $, askName, button, count, cover, drop, el, info, layers, lift, notHere, online, showInfo, storage, toast, uncover } from './ui'
import { Hit, live, settings } from './views'
import { followLogin, signIn } from './account'
import { lookForUpdate } from './update'
import { elsewhere, lookElsewhere } from './others'
import { place } from './place'
import { vaultName } from './vaults'
import { ask } from './server'
import { restore } from './trash'
import './history'
import './marks'
import './viewer'

const modeSelect = $<HTMLSelectElement>('mode')
const status = $('status')
const sheet = $<HTMLDialogElement>('sheet')

// --- The open note

const countLater = EditorView.updateListener.of(u => { if (u.docChanged || u.selectionSet) wordsLater() })
let page: { view: EditorView; note: Note } | undefined
let openedIn = 0
const current = () => notes.get(place().note)
function goal(): string | number | undefined {
  try {
    const to = decodeURIComponent(place().goal)
    return to[0] === '#' ? to.slice(1) : /^\d+$/.test(to) ? Number(to) : undefined
  } catch {}
}
/** What was searched for at the place where one is going. */
let sought: { id: string; hits: Hit[] } | undefined
async function go(id: string, to?: string | number, hits?: Hit[]) {
  await uncover(0)
  sought = hits && { id, hits }
  document.body.classList.remove('list')
  const hash = address(id, to)
  // Whoever follows a link wants to see where it leads, not where they were the last time.
  if (hash.includes(':')) { delete places[hash]; if (hash === shownHash) shownHash = '' }
  location.hash = hash
  showPage()
}

settings.openNote = go
settings.openLink = ({ name, anchor, url, tag }, view, aside) => {
  if (tag) return void searchFor(`#${tag}`)
  if (url) return void open(url, '_blank', 'noopener,noreferrer')
  const text = live.get(view)
  const note = name ? findNote(name) : noteOf(text)
  if (note && aside) open(`/${address(note.id, anchor)}`, '_blank')
  else if (note) go(note.id, anchor)
  else if (isFile(name)) settings.openFile({ name, anchor })
  else if (!allowedPath(pathOf(name))) toast(`„${name}“ gibt es nicht, und so kann eine Notiz auch nicht heißen.`)
  else toast(`„${name}“ gibt es noch nicht.`, 'Anlegen', () => { if (ready()) go((findNote(name) ?? make(name)).id) })
}

/** Makes a note. A base begins with a table of all notes, so that there is something to change. */
function make(name: string): Note {
  const note = create(pathOf(name))
  if (isBase(note.path)) textOf(note).insert(0, NEW_BASE)
  return note
}

/** What is at the top of the screen, for each address: a line and how far it is scrolled out, or how far one is below the start of the links. */
const places: Record<string, { line: number; offset: number } | { below: number }> = JSON.parse(storage(() => sessionStorage.getItem('places')) ?? '{}')
/** The address whose place is on the screen. */
let shownHash = ''
const barEnd = () => $('bar').getBoundingClientRect().bottom
const linksStart = () => $('backlinks').getBoundingClientRect().top
addEventListener('scroll', () => {
  if (!page || shownHash !== location.hash) return
  const height = barEnd() - page.view.documentTop
  const line = page.view.lineBlockAtHeight(height)
  if (!scrollY) delete places[shownHash]
  else if (barEnd() > page.view.dom.getBoundingClientRect().bottom && !$('backlinks').hidden) places[shownHash] = { below: barEnd() - linksStart() }
  else places[shownHash] = { line: line.from, offset: height - line.top }
  storage(() => sessionStorage.setItem('places', JSON.stringify(places)))
}, { passive: true })
/** Shows the place where one was, or else the one the address names. */
function arrive({ view }: { view: EditorView }) {
  shownHash = location.hash
  const place = places[shownHash], to = goal(), hits = sought?.id === current()?.id ? sought?.hits : undefined
  sought = undefined
  if (hits) return void showHits(view, hits)
  const show = (at: number, yMargin: number) => view.dispatch({ effects: EditorView.scrollIntoView(Math.min(at, view.state.doc.length), { y: 'start', yMargin }) })
  if (place && 'line' in place) show(place.line, -place.offset)
  else if (place) {
    // The last lines get their real height only when they are on the screen.
    const restore = () => { if (page?.view === view && shownHash === location.hash) scrollBy(0, linksStart() - barEnd() + place.below) }
    restore()
    requestAnimationFrame(() => { restore(); requestAnimationFrame(restore) })
  } else if (to !== undefined && !isBase(page!.note.path)) {
    const at = typeof to === 'number' ? to : findSection(view.state.doc.toString(), to)?.from
    if (at !== undefined) return show(at, 8)
    toast(`„${to}“ gibt es in dieser Notiz nicht.`)
    scrollTo(0, 0)
  } else scrollTo(0, 0)
}
history.scrollRestoration = 'manual'

function showPage(rebuild = false) {
  const note = current()
  sync.open = note?.id ?? ''
  document.title = [note && baseName(note.path), vaultName() || 'Vault'].filter(Boolean).join(' – ')
  $('title').replaceChildren(...note ? [el('span', '', baseName(note.path)), el('span', 'muted', [vaultName(), folderOf(note.path)].filter(Boolean).join(' · '))] : [vaultName() || 'Vault'])
  $('tools').hidden = !note
  $('attach').hidden = $('properties').hidden = !note?.loaded || isBase(note.path)
  if (page && page.note === note && !rebuild) {
    if (shownHash !== location.hash) arrive(page)
    return
  }
  $('backlinks').hidden = true
  if (page) destroyEditor(page.view)
  page = undefined
  $('editor').replaceChildren()
  if (!note?.loaded) {
    pageShown(undefined)
    if (note) void want(note)
    $('editor').append(el('p', 'muted', note && sync.lean && sync.state !== 'connecting' && sync.state !== 'online' ? `${notHere('Diese Notiz')}${sync.state === 'signedout' ? ' Dafür musst du dich wieder anmelden.' : ''}` : !place().note ? 'Wähle eine Notiz aus der Liste oder lege eine neue an.'
      : note || !ready() ? sync.state === 'signedout' ? 'Wird geladen, sobald du angemeldet bist …' : sync.state === 'offline' ? 'Wird geladen, sobald der Server erreichbar ist …' : 'Wird geladen …' : 'Diese Notiz gibt es nicht mehr. Gelöschte Notizen liegen im Papierkorb.'))
    return
  }
  // A narrow touch screen edits embeds in a sheet, everything else in place.
  const phone = matchMedia('(pointer: coarse) and (max-width: 600px)').matches
  settings.mode = modeSelect.value === 'auto' ? (phone ? 'sheet' : 'inline') : modeSelect.value as 'inline' | 'sheet'
  const begin = performance.now()
  const view = goal()
  page = { note, view: createEditor({
    parent: $('editor'), name: baseName(note.path), text: textOf(note), place: note.id, extra: countLater,
    base: isBase(note.path) ? { view: typeof view === 'string' ? view : '' } : undefined
  }) }
  pageShown(page)
  showWords(page.view)
  remember(note.id)
  touch(note)
  showBacklinks()
  arrive(page)
  requestAnimationFrame(() => setTimeout(() => { openedIn = Math.round(performance.now() - begin); showStatus() }))
}
modeSelect.value = storage(() => localStorage.getItem('mode')) ?? 'auto'
modeSelect.onchange = () => { storage(() => localStorage.setItem('mode', modeSelect.value)); showPage(true) }
addEventListener('hashchange', () => {
  // Also the back button, or a link that somebody has pasted.
  if (ready() && named() && named() !== sync.vault) return void startAgain()
  document.body.classList.toggle('list', !place().note); showPage() })
// A short note is a small target. Below it there is nothing else to tap.
$('editor').onclick = e => { if (page && e.target === $('editor') && !isBase(page.note.path)) focusText(page.view, true) }

/** Which notes lead to the open one, with the line around each link. */
let shownLinks = ''
function showBacklinks() {
  const section = $('backlinks')
  if (!page) return
  const found = linksTo(page.note).sort((a, b) => byTitle(a.from, b.from))
  section.hidden = !found.length && !allRead()
  // It is often asked and seldom changes. Whoever is about to tap must not lose it.
  const now = JSON.stringify([page.note.id, found.map(({ from, places }) => [from.id, from.path, places])])
  if (now === shownLinks) return
  shownLinks = now
  $('backlinks-title').textContent = found.length ? `Verlinkt von (${found.length})` : 'Noch keine andere Notiz verlinkt hierher.'
  $('backlinks-list').replaceChildren(...found.map(({ from, places }) => el('div', 'source',
    noteLink(from, undefined, () => go(from.id), el('span', '', baseName(from.path)), el('span', 'muted', folderOf(from.path))),
    ...places.map(p => noteLink(from, p.from, () => go(from.id, p.from), p.embed ? 'eingebettet' : p.line)))))
}
onIndex.add(showBacklinks)

/** Shows one embed at a time. An embed inside of it takes its place until it is closed. */
let sheetOpen: { view: EditorView; note: Note } | undefined
const targets: string[] = []
function showSheet() {
  if (sheetOpen) destroyEditor(sheetOpen.view)
  sheetOpen = undefined
  const target = targets.at(-1)
  if (target === undefined) return drop(sheet)
  const [name, ...rest] = target.split('#')
  const note = findNote(name)
  // Deleted or renamed while another one lay above it.
  if (!note?.loaded) return void uncover(layers.length - 1)
  const text = textOf(note)
  const anchor = rest.join('#')
  const base = isBase(note.path)
  const range = anchor && !base ? findSection(text.toString(), anchor) : null
  $('sheet-title').textContent = target
  sheetOpen = { note, view: createEditor({ parent: $('sheet-editor'), name, text, place: `sheet>${target}`, section: range ? { ...range, anchor } : undefined, base: base ? { view: anchor, self: page && textOf(page.note) } : undefined }) }
  $('sheet-attach').hidden = base
  sheet.scrollTop = 0
  if (base) $('sheet-close').focus()
  else if (range) sheetOpen.view.focus()
  else focusText(sheetOpen.view, false)
}
settings.openSheet = target => {
  targets.push(target)
  cover({ dialog: sheet, close: () => { targets.pop(); showSheet() } })
  lift(sheet)
  showSheet()
}
settings.tooLarge = () => toast('Nicht übernommen: Eine Notiz darf höchstens 1 Million Zeichen haben.')
$('sheet-close').onclick = () => uncover(layers.length - 1)
attachButton($('attach'), () => page?.view)
attachButton($('sheet-attach'), () => sheetOpen?.view)
$('properties').onclick = () => { if (page) askProperty($('properties'), page.view) }

onVaults.add(() => showPage())
onNames.add(({ names }) => {
  if (names) showList()
  showPage()
  const note = sheetOpen && notes.get(sheetOpen.note.id)
  if (!sheetOpen || note === sheetOpen.note) return
  // It may have come back at once, then its text follows in a moment.
  if (!note) { drop(sheet); toast('Diese Notiz wurde gelöscht.') }
  else if (note.loaded) showSheet()
  else void want(note)
})

// --- New, rename, delete

$('new').onclick = async () => {
  if (!ready()) return toast('Beim allerersten Mal braucht Vault eine Verbindung zum Server.')
  const name = await askName('Neue Notiz', 'Anlegen', '')
  if (name) await settings.addNote(name)
}
settings.addNote = async name => {
  const same = noteAt(pathOf(name))
  if (same) toast('Diese Notiz gibt es schon.')
  await go((same ?? make(name)).id)
  if (page && !isBase(page.note.path)) focusText(page.view, false)
}
$('rename').onclick = async () => {
  const note = current()
  if (!note || !online()) return
  const name = await askName('Umbenennen', 'Umbenennen', stem(note.path))
  // What it is stays the same, also if somebody leaves the ending out.
  const path = isBase(note.path) && !isBase(name) ? `${name}.base` : pathOf(name)
  if (!name || path === note.path) return
  const done = await ask('rename', note.id, { path })
  if (done?.links) toast(`${count(done.links, 'Link', 'Links')} in ${count(done.notes!, 'Notiz', 'Notizen')} angepasst.`, 'Rückgängig', () => ask('undo', note.id))
}
$('delete').onclick = async () => {
  const note = current()
  if (!note) return
  // It may still offer to undo something else, at the same place.
  $('toast').hidden = true
  if (await ask('delete', note.id)) toast(`„${baseName(note.path)}“ ist im Papierkorb.`, 'Rückgängig', () => restore(note.id))
}

// --- Status

let old: Awaited<ReturnType<typeof leftovers>> = []
let oldFiles: Awaited<ReturnType<typeof leftFiles>> = []
const megabytes = (bytes: number) => bytes && bytes < 1e5 ? 'unter 0,1 MB' : `${(bytes / 1e6).toLocaleString('de', { maximumFractionDigits: bytes < 1e7 ? 1 : 0 })} MB`

/** One text that must never claim more than is true. */
function showStatus() {
  let wrong = 0
  for (const [view, text] of live) if (!agrees(view, text)) wrong++
  const refused = undone.refused.size
  const storing = undone.storing.size
  const unsent = unsentCount() + undone.isNew.size
  const local = unsent ? `${count(unsent, 'Änderung', 'Änderungen')} nur auf diesem Gerät` : ''
  const missing = undone.incomplete.size
  const attached = waitingCount()
  const { all: allFiles, here, full } = sync.state === 'online' && !missing && keepsAll() ? keptStatus() : { all: 0, here: 0, full: false }
  const bad = wrong || guard.breaches || sync.broken || sync.state === 'reset' || refused || old.length || oldFiles.length
  const text = [
    wrong || guard.breaches ? 'Fehler in der Anzeige, bitte neu laden' : '',
    sync.broken ? 'Dieses Gerät kann nichts speichern' : '',
    sync.state === 'reset' ? 'Server-Datenbank wurde zurückgesetzt, Abgleich angehalten' : '',
    refused ? `${count(refused, 'Notiz nimmt', 'Notizen nimmt')} der Server nicht an` : '',
    old.length || oldFiles.length ? 'Ungesicherte Notizen aus einem früheren Vault' : '',
    sync.state === 'connecting' ? 'Verbinde …' : sync.state === 'offline' ? 'Keine Verbindung' : '',
    sync.state === 'signedout' || sync.state === 'setup' ? 'Abgemeldet' : '',
    storing ? 'Speichert …' : '',
    local,
    attached ? `${count(attached, 'Anhang', 'Anhänge')} nur auf diesem Gerät` : '',
    ...sync.vaults.filter(v => elsewhere.has(v.id)).map(v => {
      const { notes, files } = elsewhere.get(v.id)!
      return `„${v.name}“: ${count(notes + files, 'Änderung', 'Änderungen')} nur auf diesem Gerät`
    }),
    sync.state === 'online' && missing ? `${count(missing, 'Notiz wird', 'Notizen werden')} geladen` : '',
    sync.state === 'online' && !full && here < allFiles ? `${count(allFiles - here, 'Anhang wird', 'Anhänge werden')} geladen` : '',
    sync.state === 'online' && !storing && !unsent && !attached && !missing && !bad && !elsewhere.size ? 'Alles auf dem Server' : '',
    sync.problems.length ? count(sync.problems.length, 'Hinweis zum Ordner', 'Hinweise zum Ordner') : '',
    import.meta.env.MODE === 'test' ? `geöffnet in ${openedIn} ms` : ''
  ].filter(Boolean).join(' · ')
  if (status.textContent !== text) status.textContent = text
  status.classList.toggle('bad', Boolean(bad))
  if (keptText.isConnected) showKept()
  if (hereText.isConnected) showHere()
}
let shownState = sync.state
sync.onStatus = () => {
  showStatus()
  lookForUpdate()
  if (shownState !== sync.state) { shownState = sync.state; showPage(); if (sync.lean) showList(); followLogin() }
}
setInterval(showStatus, 1000)
// Something new can only come from another window, and that one sends it itself unless it is closed.
let looked = 0
setInterval(() => {
  if (!elsewhere.size && Date.now() - looked < 60_000) return
  looked = Date.now()
  void lookElsewhere()
}, 5000)

sync.onSignin = name => toast(`Neu angemeldet: ${name}. Warst du das nicht? Dann ändere unter „Konto“ sofort dein Passwort.`)
$('signin').onclick = signIn

status.onclick = () => {
  const refused = [...undone.refused]
  showInfo('Stand',
    el('p', '', status.textContent!),
    ...sync.state === 'signedout' ? [el('p', '', 'Du kannst weiterlesen und weiterschreiben. Gesendet und geholt wird wieder, sobald du dich anmeldest.')] : [],
    ...sync.state === 'reset' ? [el('p', '', 'Auf dem Server liegt ein älterer Stand als auf diesem Gerät. Hier wird nichts verworfen, aber auch nichts mehr gesendet oder geholt.')] : [],
    ...refused.map(n => el('p', '', `Zu groß oder beschädigt, wird nicht gesendet: ${stem(n.path)}`)),
    ...elsewhere.size ? [el('p', '', 'Änderungen in einem anderen Vault werden gesendet, sobald es eine Verbindung gibt. Anhänge und was der Server nicht annimmt, brauchen dich dort: Öffne dafür den Vault.')] : [],
    ...notesInfo(),
    ...attachmentInfo(),
    ...sync.problems.length ? [el('h2', '', 'Hinweise zum Ordner'), ...sync.problems.map(p => el('p', '', p))] : [],
    ...old.flatMap(o => [
      el('h2', '', 'Aus einem früheren Vault'),
      el('p', 'muted', 'Änderungen an diesen Notizen kamen nie auf dem Server an. Hier ist ihr Text zum Kopieren.'),
      ...o.notes.map(n => el('details', '', el('summary', '', stem(n.path)), el('pre', '', n.text))),
      button('Von diesem Gerät löschen', () => {
        if (!confirm('Diese Texte endgültig von diesem Gerät löschen?')) return
        indexedDB.deleteDatabase(o.db)
        old = old.filter(x => x !== o)
        drop(info)
        showStatus()
      })
    ]),
    ...oldFiles.flatMap(o => [
      el('h2', '', 'Anhänge aus einem früheren Vault'),
      el('p', 'muted', 'Diese Dateien kamen nie auf dem Server an.'),
      ...o.files.map(({ path, blob }) => el('div', 'row', el('span', '', path), button('Herunterladen', () => download(blob, fileName(path))))),
      button('Von diesem Gerät löschen', () => {
        if (!confirm('Diese Dateien endgültig von diesem Gerät löschen?')) return
        indexedDB.deleteDatabase(o.db)
        oldFiles = oldFiles.filter(x => x !== o)
        drop(info)
        showStatus()
      })
    ]))
}

const hereText = el('p', '')
function showHere() {
  const here = notes.size - undone.unloaded.size
  hereText.textContent = `${here === notes.size ? `Alle ${here}` : `${here} von ${notes.size}`} sind mit ihrem Text auf diesem Gerät.${undone.incomplete.size && sync.state === 'online' ? ` ${count(undone.incomplete.size, 'Notiz wird', 'Notizen werden')} geladen.` : ''}`
}
/** How many notes are on this device, and the choice which ones. */
function notesInfo(): HTMLElement[] {
  // An older server has nothing to choose.
  if (!sync.canLean && !sync.lean) return []
  const section = el('div', '')
  const draw = () => {
    showHere()
    const way = (mode: Choice['mode'], text: string) => {
      const box = el('input', 'task')
      box.type = 'radio'
      box.name = 'notes-kept'
      box.checked = choice.mode === mode
      box.onchange = () => choose({ mode }).then(draw)
      return el('label', 'choice', box, text)
    }
    const keep = (text: string, list: 'notes' | 'folders', key: string) => {
      const box = el('input', 'task')
      box.type = 'checkbox'
      box.checked = choice[list].includes(key)
      box.onchange = () => choose({ [list]: box.checked ? [...choice[list], key] : choice[list].filter(k => k !== key) }).then(draw)
      return el('label', 'choice', box, text)
    }
    const open = current(), folder = open && open.path.slice(0, Math.max(0, open.path.lastIndexOf('/')))
    const shown = (folder: string) => `Ordner „${folder.replaceAll('/', ' / ')}“`
    // One that is on the screen stands above already.
    const others = [
      ...choice.notes.filter(id => id !== open?.id && notes.has(id)).map(id => keep(`„${stem(notes.get(id)!.path)}“`, 'notes', id)),
      ...choice.folders.filter(f => f !== folder).map(f => keep(shown(f), 'folders', f))
    ]
    const focus = section.contains(document.activeElement) ? [...section.querySelectorAll('input')].indexOf(document.activeElement as HTMLInputElement) : -1
    section.replaceChildren(
      el('h2', '', 'Notizen'),
      hereText,
      way('auto', 'Automatisch'), way('whole', 'Alle Notizen auf diesem Gerät'), way('lean', 'Nur was ich brauche'),
      el('p', 'muted', sync.lean
        ? 'Hier liegen die Notizen, die du zuletzt benutzt hast. Andere holt Vault, sobald du sie öffnest, und sucht in ihnen auf dem Server. Beides braucht eine Verbindung. Links, Tags und Eigenschaften kennt dieses Gerät von allen Notizen.'
        : 'Automatisch heißt: alle, solange der Vault dafür nicht zu groß ist. Mit allen Notizen geht auch ohne Verbindung alles.'),
      ...sync.lean ? [
        el('h2', '', 'Offline behalten'),
        ...open ? [keep(`Diese Notiz („${baseName(open.path)}“)`, 'notes', open.id)] : [],
        ...folder ? [keep(shown(folder), 'folders', folder)] : [],
        ...others,
        el('p', 'muted', 'Auch was darin eingebettet ist, bleibt auf diesem Gerät. Anhänge gehören nicht dazu, für sie gibt es eine eigene Einstellung.')
      ] : [])
    if (focus >= 0) section.querySelectorAll('input')[focus]?.focus()
  }
  draw()
  return [section]
}

/** Goes on counting while the window is open. */
const keptText = el('p', '')
function showKept() {
  const { all, size, here, hereSize, full } = keptStatus()
  keptText.textContent = `${here} von ${all} sind auf diesem Gerät (${megabytes(hereSize)} von ${megabytes(size)}).${full ? ' Mehr kann dieses Gerät nicht speichern.' : ''}`
}
/** How many attachments are on this device, and the choice to have them all. */
function attachmentInfo(): HTMLElement[] {
  if (!files.size) return []
  const { size } = keptStatus()
  showKept()
  const box = el('input', 'task')
  box.type = 'checkbox'
  box.checked = keepsAll()
  box.onchange = () => { setKeepsAll(box.checked); showStatus() }
  return [
    el('h2', '', 'Anhänge'),
    keptText,
    el('label', 'choice', box, `Alle auf diesem Gerät behalten, auch für unterwegs (${megabytes(size)})`),
    el('p', 'muted', 'Ohne diese Einstellung bleibt hier nur, was du schon einmal angesehen hast.')
  ]
}

document.body.classList.toggle('list', !place().note)
showPage()
/** Which vaults there still are is known for certain only once the server has said it. */
async function lookBack() {
  if (!ready()) return
  await lookElsewhere()
  old = await leftovers()
  oldFiles = await leftFiles()
  showStatus()
}
for (const known of [onVault, onVaults]) known.add(() => { lookBack().catch(console.warn) })
start().catch(error => { console.error(error); sync.broken = true; showStatus() })

if (import.meta.env.MODE === 'test') Object.assign(window, { vault: { live, getNote, guard, unguarded, ...probe } })
