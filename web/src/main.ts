import { EditorView } from '@codemirror/view'
import { createEditor, destroyEditor, live, settings } from './editor'
import { baseName, findNote, getNote, nameKey, stem } from './notes'
import { findSection, guard, sectionOnly, unguarded } from './section'
import { create, leftovers, Note, notes, onNames, ready, request, start, sync, textOf, unsentCount } from './sync'

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const modeSelect = $<HTMLSelectElement>('mode')
const status = $('status')
const sheet = $<HTMLDialogElement>('sheet')
const info = $<HTMLDialogElement>('info')

/** All text from notes and names gets into the page here, never as HTML. */
function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, ...children: (string | Node)[]) {
  const e = document.createElement(tag)
  e.className = className
  e.append(...children)
  return e
}
function button(text: string, onclick: () => void) {
  const b = el('button', '', text)
  b.onclick = onclick
  return b
}
const folderOf = (path: string) => path.split('/').slice(0, -1).join(' / ')
const byName = new Intl.Collator('de', { numeric: true })

// --- Messages

let toastTimer = 0
function toast(text: string, action?: string, run?: () => void) {
  clearTimeout(toastTimer)
  $('toast-text').textContent = text
  $('toast-action').textContent = action ?? ''
  $('toast-action').hidden = !action
  $('toast-action').onclick = () => { $('toast').hidden = true; run?.() }
  // An open dialog covers everything outside of it.
  ;(document.querySelector('dialog[open]') ?? document.body).append($('toast'))
  $('toast').hidden = false
  toastTimer = window.setTimeout(() => { $('toast').hidden = true }, 8000)
}
const reasons: Record<string, string> = {
  offline: 'Das geht nur mit Verbindung zum Server.',
  lost: 'Die Verbindung ist dabei abgebrochen. Ob es geklappt hat, siehst du, sobald sie wieder da ist.',
  path_taken: 'Eine Notiz mit diesem Namen gibt es schon.',
  path_invalid: 'Dieser Name geht nicht. Nicht erlaubt sind zum Beispiel : ? * " < > | # ^ [ ]',
  too_large: 'Das ist zu groß für den Server.'
}
const explain = (reason: string) => toast(reasons[reason] ?? 'Der Server konnte das nicht ausführen.')
const online = () => sync.state === 'online' || void explain('offline')

// --- The open note

let page: { view: EditorView; note: Note } | undefined
let openedIn = 0
const current = () => notes.get(location.hash.slice(1))
const open = (note: Note) => { location.hash = note.id; document.body.classList.remove('list') }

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
      : note || !ready() ? sync.state === 'offline' ? 'Wird geladen, sobald der Server erreichbar ist …' : 'Wird geladen …' : 'Diese Notiz gibt es nicht mehr. Gelöschte Notizen liegen im Papierkorb.'))
    return
  }
  // A narrow touch screen edits embeds in a sheet, everything else in place.
  const phone = matchMedia('(pointer: coarse) and (max-width: 600px)').matches
  settings.mode = modeSelect.value === 'auto' ? (phone ? 'sheet' : 'inline') : modeSelect.value as 'inline' | 'sheet'
  const begin = performance.now()
  page = { note, view: createEditor({ parent: $('editor'), name: baseName(note.path), text: textOf(note), place: note.id }) }
  requestAnimationFrame(() => setTimeout(() => { openedIn = Math.round(performance.now() - begin); showStatus() }))
}
modeSelect.onchange = () => showPage(true)
addEventListener('hashchange', () => { scrollTo(0, 0); showPage() })

let sheetOpen: { view: EditorView; note: Note } | undefined
settings.openSheet = target => {
  const [name, ...rest] = target.split('#')
  const note = findNote(name)!
  const text = textOf(note)
  const anchor = rest.join('#')
  const range = anchor ? findSection(text.toString(), anchor) : null
  $('sheet-title').textContent = target
  sheet.showModal()
  sheetOpen = { note, view: createEditor({ parent: $('sheet-editor'), name, text, place: `sheet>${target}`, extra: range ? sectionOnly(range, anchor) : [] }) }
  sheetOpen.view.focus()
}
settings.tooLarge = () => toast('Nicht übernommen: Eine Notiz darf höchstens 1 Million Zeichen haben.')
$('sheet-close').onclick = () => sheet.close()
sheet.addEventListener('close', () => { if (sheetOpen) destroyEditor(sheetOpen.view); sheetOpen = undefined })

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
    a.onclick = () => document.body.classList.remove('list')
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
}
$('list-close').onclick = () => document.body.classList.remove('list')

onNames.add(() => {
  showList()
  showPage()
  if (sheetOpen && notes.get(sheetOpen.note.id) !== sheetOpen.note) { sheet.close(); toast('Diese Notiz wurde gelöscht.') }
})

// --- New, rename, delete

function askName(title: string, ok: string, value: string): Promise<string> {
  const dialog = $<HTMLDialogElement>('name')
  const input = $<HTMLInputElement>('name-input')
  $('name-title').textContent = title
  $('name-ok').textContent = ok
  input.value = value
  dialog.returnValue = ''
  dialog.showModal()
  input.focus()
  return new Promise(resolve => {
    dialog.onclose = () => resolve(dialog.returnValue && stem(input.value.trim()))
  })
}

$('new').onclick = async () => {
  if (!ready()) return toast('Beim allerersten Mal braucht Vault eine Verbindung zum Server.')
  const name = await askName('Neue Notiz', 'Anlegen', '')
  if (!name) return
  const same = [...notes.values()].find(n => nameKey(n.path) === nameKey(`${name}.md`))
  if (same) toast('Diese Notiz gibt es schon.')
  open(same ?? create(`${name}.md`))
  showPage()
  page?.view.focus()
}
$('rename').onclick = async () => {
  const note = current()
  if (!note || !online()) return
  const name = await askName('Umbenennen', 'Umbenennen', stem(note.path))
  if (!name || `${name}.md` === note.path) return
  const reason = await request('rename', note.id, { path: `${name}.md` })
  if (reason) explain(reason)
}
$('delete').onclick = async () => {
  const note = current()
  if (!note) return
  const reason = await request('delete', note.id)
  if (reason) return explain(reason)
  toast(`„${baseName(note.path)}“ ist im Papierkorb.`, 'Rückgängig', () => restore(note.id))
}
async function restore(id: string) {
  const reason = await request('restore', id)
  if (reason) return explain(reason)
  info.close()
  location.hash = id
  document.body.classList.remove('list')
}

// --- Trash, history, status

function showInfo(title: string, ...body: (string | Node)[]) {
  $('info-title').textContent = title
  $('info-body').replaceChildren(...body)
  if (!info.open) info.showModal()
}
$('info-close').onclick = () => info.close()

async function get(url: string): Promise<Response | undefined> {
  if (!online()) return
  const r = await fetch(`/api/v1/${url}`).catch(() => undefined)
  if (!r?.ok) return void explain(r ? 'unknown' : 'offline')
  return r
}
const date = (ms: number) => new Date(ms).toLocaleString('de', { dateStyle: 'medium', timeStyle: 'short' })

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
        info.close()
        request('revert', note.id, { rev: rev.id }).then(reason => reason && explain(reason))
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
  for (const [view, text] of live) if (view.state.doc.toString() !== text.toString()) wrong++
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
  if (shownState !== sync.state) { shownState = sync.state; showPage() }
}
setInterval(showStatus, 1000)

status.onclick = () => {
  const refused = [...notes.values()].filter(n => n.refused)
  showInfo('Stand',
    el('p', '', status.textContent!),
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
        info.close()
        showStatus()
      })
    ]))
}

document.body.classList.toggle('list', !location.hash)
showPage()
start().then(async () => { old = await leftovers(); showStatus() })
  .catch(error => { console.error(error); sync.broken = true; showStatus() })
// Without HTTPS there is no service worker; then the page only opens with a connection.
navigator.serviceWorker?.register('/sw.js')

if (import.meta.env.MODE === 'test') Object.assign(window, { vault: { live, getNote, guard, unguarded } })
