import { EditorView } from '@codemirror/view'
import { createEditor, destroyEditor, focusAt, live, settings } from './editor'
import { baseName, findNote, getNote, nameKey, stem } from './notes'
import { findSection, guard, unguarded } from './section'
import { agrees } from './shared'
import { create, leftovers, Note, notes, onNames, ready, request, start, sync, textOf, unsentCount } from './sync'
import { $, button, cover, date, drop, el, explain, info, layers, lift, online, showInfo, openDialog, toast, uncover } from './ui'
import { followLogin, signIn } from './account'

const modeSelect = $<HTMLSelectElement>('mode')
const status = $('status')
const sheet = $<HTMLDialogElement>('sheet')

const folderOf = (path: string) => path.split('/').slice(0, -1).join(' / ')
const byName = new Intl.Collator('de', { numeric: true })

/** The browser may forbid websites to store anything. Then only this window knows it. */
function storage<T>(use: () => T): T | undefined {
  try { return use() } catch {}
}

/** Asks the server to do something, and says so if it takes a while or did not happen. */
async function ask(...what: Parameters<typeof request>): Promise<boolean> {
  const timer = setTimeout(() => toast('Einen Moment …'), 500)
  const reason = await request(...what)
  clearTimeout(timer)
  $('toast').hidden = true
  if (reason) explain(reason)
  return !reason
}

// --- The open note

let page: { view: EditorView; note: Note } | undefined
let openedIn = 0
const current = () => notes.get(location.hash.slice(1))
async function go(id: string) {
  await uncover(0)
  document.body.classList.remove('list')
  location.hash = id
  showPage()
}

/** The line at the top of the screen in each note, and how far it is scrolled out. */
const places: Record<string, { line: number; offset: number }> = JSON.parse(storage(() => sessionStorage.getItem('places')) ?? '{}')
addEventListener('scroll', () => {
  if (!page) return
  const height = $('bar').getBoundingClientRect().bottom - page.view.documentTop
  const line = page.view.lineBlockAtHeight(height)
  if (scrollY) places[page.note.id] = { line: line.from, offset: height - line.top }
  else delete places[page.note.id]
  storage(() => sessionStorage.setItem('places', JSON.stringify(places)))
}, { passive: true })
history.scrollRestoration = 'manual'

function showPage(rebuild = false) {
  const note = current()
  sync.open = note?.id ?? ''
  document.title = note ? `${baseName(note.path)} – Vault` : 'Vault'
  $('title').replaceChildren(...note ? [el('span', '', baseName(note.path)), el('span', 'muted', folderOf(note.path))] : ['Vault'])
  $('tools').hidden = !note
  for (const a of document.querySelectorAll<HTMLAnchorElement>('#entries a')) a.ariaCurrent = a.hash === location.hash ? 'page' : null
  if (page && page.note === note && !rebuild) return
  if (page) destroyEditor(page.view)
  page = undefined
  $('editor').replaceChildren()
  if (!note?.loaded) {
    $('editor').append(el('p', 'muted', !location.hash ? 'Wähle eine Notiz aus der Liste oder lege eine neue an.'
      : note || !ready() ? sync.state === 'signedout' ? 'Wird geladen, sobald du angemeldet bist …' : sync.state === 'offline' ? 'Wird geladen, sobald der Server erreichbar ist …' : 'Wird geladen …' : 'Diese Notiz gibt es nicht mehr. Gelöschte Notizen liegen im Papierkorb.'))
    return
  }
  // A narrow touch screen edits embeds in a sheet, everything else in place.
  const phone = matchMedia('(pointer: coarse) and (max-width: 600px)').matches
  settings.mode = modeSelect.value === 'auto' ? (phone ? 'sheet' : 'inline') : modeSelect.value as 'inline' | 'sheet'
  const begin = performance.now()
  page = { note, view: createEditor({ parent: $('editor'), name: baseName(note.path), text: textOf(note), place: note.id }) }
  const place = places[note.id]
  if (place) page.view.dispatch({ effects: EditorView.scrollIntoView(Math.min(place.line, page.view.state.doc.length), { y: 'start', yMargin: -place.offset }) })
  else scrollTo(0, 0)
  requestAnimationFrame(() => setTimeout(() => { openedIn = Math.round(performance.now() - begin); showStatus() }))
}
modeSelect.value = storage(() => localStorage.getItem('mode')) ?? 'auto'
modeSelect.onchange = () => { storage(() => localStorage.setItem('mode', modeSelect.value)); showPage(true) }
addEventListener('hashchange', () => { document.body.classList.toggle('list', !location.hash); showPage() })
// A short note is a small target. Below it there is nothing else to tap.
$('editor').onclick = e => { if (page && e.target === $('editor')) focusAt(page.view, page.view.state.doc.length) }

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
  const range = anchor ? findSection(text.toString(), anchor) : null
  $('sheet-title').textContent = target
  sheetOpen = { note, view: createEditor({ parent: $('sheet-editor'), name, text, place: `sheet>${target}`, section: range ? { ...range, anchor } : undefined }) }
  sheet.scrollTop = 0
  sheetOpen.view.focus()
}
settings.openSheet = target => {
  targets.push(target)
  cover({ dialog: sheet, close: () => { targets.pop(); showSheet() } })
  lift(sheet)
  showSheet()
}
settings.tooLarge = () => toast('Nicht übernommen: Eine Notiz darf höchstens 1 Million Zeichen haben.')
$('sheet-close').onclick = () => uncover(layers.length - 1)

// --- List

let shown = ''
function showList() {
  const words = nameKey($<HTMLInputElement>('filter').value).split(/\s+/)
  const found = [...notes.values()].filter(n => words.every(w => nameKey(stem(n.path)).includes(w)))
    .sort((a, b) => byName.compare(baseName(a.path), baseName(b.path)) || byName.compare(a.path, b.path))
  const now = found.map(n => n.id + n.path).join('\n')
  if (now === shown && now) return
  shown = now
  $('entries').replaceChildren(...found.map(n => {
    const a = el('a', '', el('span', '', baseName(n.path)), el('span', 'muted', folderOf(n.path)))
    a.href = `#${n.id}`
    a.onclick = e => {
      if (e.ctrlKey || e.metaKey || e.shiftKey) return
      e.preventDefault()
      go(n.id)
    }
    return a
  }))
  if (!found.length) $('entries').append(el('p', 'muted', notes.size ? 'Nichts gefunden.' : 'Noch keine Notizen.'))
}
$('filter').oninput = () => { showList(); showPage() }
$('menu').onclick = () => {
  $<HTMLInputElement>('filter').value = ''
  showList()
  showPage()
  document.body.classList.add('list')
  cover({ close: () => document.body.classList.remove('list') })
}
$('list-close').onclick = () => { document.body.classList.remove('list'); uncover(0) }

onNames.add(() => {
  showList()
  showPage()
  const note = sheetOpen && notes.get(sheetOpen.note.id)
  if (!sheetOpen || note === sheetOpen.note) return
  // It may have come back at once, then its text follows in a moment.
  if (!note) { drop(sheet); toast('Diese Notiz wurde gelöscht.') }
  else if (note.loaded) showSheet()
})

// --- New, rename, delete

function askName(title: string, ok: string, value: string): Promise<string> {
  const dialog = $<HTMLDialogElement>('name')
  const input = $<HTMLInputElement>('name-input')
  $('name-title').textContent = title
  $('name-ok').textContent = ok
  input.value = value
  dialog.returnValue = ''
  openDialog(dialog)
  input.focus()
  return new Promise(resolve => {
    dialog.onclose = () => resolve(dialog.returnValue && stem(input.value.trim()))
  })
}

$('name-close').onclick = () => drop($<HTMLDialogElement>('name'))

$('new').onclick = async () => {
  if (!ready()) return toast('Beim allerersten Mal braucht Vault eine Verbindung zum Server.')
  const name = await askName('Neue Notiz', 'Anlegen', '')
  if (!name) return
  const same = [...notes.values()].find(n => nameKey(n.path) === nameKey(`${name}.md`))
  if (same) toast('Diese Notiz gibt es schon.')
  await go((same ?? create(`${name}.md`)).id)
  page?.view.focus()
}
$('rename').onclick = async () => {
  const note = current()
  if (!note || !online()) return
  const name = await askName('Umbenennen', 'Umbenennen', stem(note.path))
  if (!name || `${name}.md` === note.path) return
  ask('rename', note.id, { path: `${name}.md` })
}
$('delete').onclick = async () => {
  const note = current()
  if (!note) return
  if (await ask('delete', note.id)) toast(`„${baseName(note.path)}“ ist im Papierkorb.`, 'Rückgängig', () => restore(note.id))
}
async function restore(id: string) {
  if (await ask('restore', id)) go(id)
}

// --- Trash, history, status

async function get(url: string): Promise<Response | undefined> {
  if (!online()) return
  const r = await fetch(`/api/v1/${url}`).catch(() => undefined)
  if (r?.status === 401) return void explain('signedout')
  if (!r?.ok) return void explain(r ? 'unknown' : 'offline')
  return r
}
$('trash-open').onclick = async () => {
  const list: { id: string; path: string; at: number }[] | undefined = await (await get('trash'))?.json()
  if (!list) return
  showInfo('Papierkorb', ...list.map(d => el('div', 'row',
    el('span', '', el('span', '', baseName(d.path)), el('span', 'muted', [folderOf(d.path), `gelöscht ${date(d.at)}`].filter(Boolean).join(' · '))),
    button('Wiederherstellen', () => restore(d.id)))))
  if (!list.length) $('info-body').append(el('p', 'muted', 'Der Papierkorb ist leer.'))
}

$('history-open').onclick = async () => {
  const note = current()
  const list: { id: number; at: number }[] | undefined = note && await (await get(`docs/${note.id}/revisions`))?.json()
  if (!note || !list) return
  const versions = el('div', 'versions')
  const text = el('pre', '')
  const back = el('button', 'main', 'Diese Fassung wiederherstellen')
  back.hidden = true
  for (const rev of list) {
    const b = button(date(rev.at), async () => {
      const r = await get(`revisions/${rev.id}`)
      if (!r) return
      text.textContent = await r.text()
      text.scrollTop = 0
      for (const other of versions.children) other.ariaPressed = String(other === b)
      back.hidden = false
      back.onclick = () => {
        if (!online()) return
        drop(info)
        ask('revert', note.id, { rev: rev.id })
      }
    })
    versions.append(b)
  }
  showInfo(`Verlauf: ${baseName(note.path)}`, ...list.length ? [versions, text, back] : [el('p', 'muted', 'Es gibt noch keine Fassung.')])
}

const count = (n: number, one: string, many: string) => n === 1 ? `1 ${one}` : `${n} ${many}`
let old: Awaited<ReturnType<typeof leftovers>> = []

/** One text that must never claim more than is true. */
function showStatus() {
  let wrong = 0
  for (const [view, text] of live) if (!agrees(view, text)) wrong++
  const all = [...notes.values()]
  const refused = all.filter(n => n.refused)
  const storing = all.some(n => n.storing)
  const unsent = unsentCount() + all.filter(n => n.isNew).length
  const local = unsent ? `${count(unsent, 'Änderung', 'Änderungen')} nur auf diesem Gerät` : ''
  const missing = all.filter(n => !n.complete && !n.isNew).length
  const bad = wrong || guard.breaches || sync.broken || sync.state === 'reset' || refused.length || old.length
  const text = [
    wrong || guard.breaches ? 'Fehler in der Anzeige, bitte neu laden' : '',
    sync.broken ? 'Dieses Gerät kann nichts speichern' : '',
    sync.state === 'reset' ? 'Server-Datenbank wurde zurückgesetzt, Abgleich angehalten' : '',
    refused.length ? `${count(refused.length, 'Notiz nimmt', 'Notizen nimmt')} der Server nicht an` : '',
    old.length ? 'Ungesicherte Notizen aus einem früheren Vault' : '',
    sync.state === 'connecting' ? 'Verbinde …' : sync.state === 'offline' ? 'Keine Verbindung' : '',
    sync.state === 'signedout' || sync.state === 'setup' ? 'Abgemeldet' : '',
    storing ? 'Speichert …' : '',
    local,
    sync.state === 'online' && missing ? `${count(missing, 'Notiz wird', 'Notizen werden')} geladen` : '',
    sync.state === 'online' && !storing && !unsent && !missing && !bad ? 'Alles auf dem Server' : '',
    sync.problems.length ? count(sync.problems.length, 'Hinweis zum Ordner', 'Hinweise zum Ordner') : '',
    import.meta.env.MODE === 'test' ? `geöffnet in ${openedIn} ms` : ''
  ].filter(Boolean).join(' · ')
  if (status.textContent !== text) status.textContent = text
  status.classList.toggle('bad', Boolean(bad))
}
let shownState = sync.state
sync.onStatus = () => {
  showStatus()
  if (shownState !== sync.state) { shownState = sync.state; showPage(); followLogin() }
}
setInterval(showStatus, 1000)

sync.onSignin = name => toast(`Neu angemeldet: ${name}. Warst du das nicht? Dann ändere unter „Konto“ sofort dein Passwort.`)
$('signin').onclick = signIn

status.onclick = () => {
  const refused = [...notes.values()].filter(n => n.refused)
  showInfo('Stand',
    el('p', '', status.textContent!),
    ...sync.state === 'signedout' ? [el('p', '', 'Du kannst weiterlesen und weiterschreiben. Gesendet und geholt wird wieder, sobald du dich anmeldest.')] : [],
    ...sync.state === 'reset' ? [el('p', '', 'Auf dem Server liegt ein älterer Stand als auf diesem Gerät. Hier wird nichts verworfen, aber auch nichts mehr gesendet oder geholt.')] : [],
    ...refused.map(n => el('p', '', `Zu groß oder beschädigt, wird nicht gesendet: ${stem(n.path)}`)),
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
    ]))
}

document.body.classList.toggle('list', !location.hash)
showPage()
start().then(async () => { old = await leftovers(); showStatus() })
  .catch(error => { console.error(error); sync.broken = true; showStatus() })
// Without HTTPS or if the browser forbids it there is no service worker; then the page only opens with a connection.
navigator.serviceWorker?.register('/sw.js').catch(console.warn)

if (import.meta.env.MODE === 'test') Object.assign(window, { vault: { live, getNote, guard, unguarded } })
