import { EditorView } from '@codemirror/view'
import { embedAt } from './editor'
import { plain } from './facts'
import { far, FarNote, isFar, onFar } from './far'
import { allTags, embeddedIn, known, onIndex, readCount, readOf, TagCount } from './index'
import { byLine, Excerpt, excerpt, hitsIn, hitsInName, parse, Query } from './match'
import { address, allNotes, baseName, byTitle, folderOf, nameKey } from './notes'
import { byScore, Found, hitsInPart, Part, partsOf, search } from './search'
import { showHits, until } from './reveal'
import { LongList, Rows } from './rows'
import { fetchText, Note, notes, sync, undone } from './sync'
import { $, button, count, cover, el, layers, toast, uncover } from './ui'
import { Hit, live, settings } from './views'

// The list beside the page: all notes, all tags, or what was found.

const field = $<HTMLInputElement>('filter')
const entries = $('entries')
/** Search only what is on the page. */
const only = $<HTMLInputElement>('only')
/** The width at which the list lies above the page, see style.css. */
const narrow = matchMedia('(max-width: 800px)')

/** So many notes at once, and so many places in each of them. */
const NOTES = 50, PLACES = 3
let limit = NOTES
/** Notes of which all places are shown. */
const opened = new Set<string>()
let tagsShown = false
/** What was searched for before the list was opened anew. */
let last = ''
let page: { view: EditorView; note: Note } | undefined

/** A link that a click with Ctrl opens in another tab, like any other. */
export function noteLink(note: Note, at: number | undefined, run: () => void, ...content: (string | Node)[]) {
  const a = el('a', '', ...content)
  a.href = address(note.id, at)
  a.onclick = e => {
    if (e.ctrlKey || e.metaKey || e.shiftKey) return
    e.preventDefault()
    run()
  }
  return a
}
function titleLink(note: Note, title: (string | Node)[], below: string, run = () => { settings.openNote(note.id) }) {
  const a = noteLink(note, undefined, run, el('span', '', ...title), el('span', 'muted', below))
  a.classList.add('note')
  return a
}

const list = new LongList(entries, markOpen)
function markOpen() {
  for (const a of list.dom.querySelectorAll<HTMLAnchorElement>('a.note')) a.ariaCurrent = page && a.hash === address(page.note.id) ? 'page' : null
}
entries.append(list.dom)
/** What stands above and below the list. It is not drawn again as long as it looks the same: whoever is about to tap must not lose it. */
const around = { before: { sign: '', nodes: [] as Element[] }, after: { sign: '', nodes: [] as Element[] } }
function put(where: 'before' | 'after', what: unknown, nodes: () => Element[]) {
  const old = around[where], sign = JSON.stringify(what)
  if (sign === old.sign) return
  for (const node of old.nodes) node.remove()
  around[where] = { sign, nodes: nodes() }
  list.dom[where](...around[where].nodes)
}
/** What the list was made of. As long as it is the same, there is nothing to look at again. */
let source: unknown
function fill(from: unknown, rows: () => Rows) {
  if (from === source) return markOpen()
  source = from
  list.show(rows())
}

export function showList() {
  const input = field.value.trim()
  $('scope').hidden = !page || !input && !only.checked
  $('tags-open').ariaPressed = String(tagsShown && !input)
  if (input && only.checked && page) showPageHits(page.note, input)
  else if (input) showFound(input)
  else if (tagsShown) showTags()
  else showAll()
}
function showAll() {
  const all = allNotes()
  put('before', ['all', last], () => last ? [button(`Letzte Suche: ${last}`, () => searchFor(last))] : [])
  put('after', ['all', !all.length], () => all.length ? [] : [el('p', 'muted', 'Noch keine Notizen.')])
  fill(all, () => ({
    length: all.length, key: i => all[i].id, kind: i => String(all[i].path.includes('/')),
    look: i => ({ sign: all[i].path, draw: () => titleLink(all[i], [baseName(all[i].path)], folderOf(all[i].path)) })
  }))
}

function showTags() {
  const all = allTags()
  put('before', ['tags'], () => [])
  put('after', ['tags', !all.length], () => all.length ? [] : [el('p', 'muted', 'Noch keine Tags. Ein Tag schreibst du mit # davor, zum Beispiel #Idee.')])
  fill(all, () => ({ length: all.length, key: i => all[i].key, look: i => ({ sign: JSON.stringify(all[i]), draw: () => tagButton(all[i]) }) }))
}
function tagButton({ name, count }: TagCount) {
  const depth = name.split('/').length - 1
  const b = el('button', 'tag-row', el('span', '', `#${name}`), el('span', 'muted', String(count)))
  b.style.paddingLeft = `${.5 + depth}rem`
  b.onclick = () => searchFor(`#${name}`)
  return b
}

const OPEN = '\ue000', CLOSE = '\ue001'
/** The line around a place without the marks of Markdown. What was found in it is marked. */
function snippet({ from, text, before, after, hits }: Excerpt): (string | Node)[] {
  const inside = hits.map(h => ({ from: h.from - from, to: h.to - from })).filter(h => h.from >= 0 && h.to <= text.length)
  let marked = '', at = 0
  const add = (end: number) => { marked += text.slice(at, end).replace(/[\ue000\ue001]/g, ' '); at = end }
  for (const h of inside) { add(h.from); marked += OPEN; add(h.to); marked += CLOSE }
  add(text.length)
  const clean = plain(marked)
  // What was found may be in what is left out, for example in the target of a link.
  const whole = clean.split(OPEN).length === inside.length + 1 && clean.split(CLOSE).length === inside.length + 1
  return [before ? '…' : '', ...(whole ? clean : marked).split(OPEN).flatMap((part, i) => {
    const [found, rest] = i ? part.split(CLOSE) : ['', part]
    return found ? [el('mark', '', found), rest] : [rest]
  }), after ? '…' : ''].filter(Boolean)
}
function inName(name: string, hits: Hit[]): (string | Node)[] {
  let at = 0
  const out: (string | Node)[] = []
  for (const { from, to } of hits) { out.push(name.slice(at, from), el('mark', '', name.slice(from, to))); at = to }
  return [...out, name.slice(at)].filter(Boolean)
}
/** The places in a note, at first only some of them. */
function placesOf(key: string, note: Note, text: string, rows: Hit[][], run: (hits: Hit[]) => void) {
  const shown = opened.has(key) ? rows : rows.slice(0, PLACES)
  return drawPlaces(key, note, shown.map(hits => excerpt(text, hits)), rows.length - shown.length, run)
}
function drawPlaces(key: string, note: Note, shown: Excerpt[], more: number, run: (hits: Hit[]) => void) {
  const all = async () => {
    opened.add(key)
    // The server says only the first ones.
    if (note.loaded || await fetchText(note)) showList()
    else toast('Mehr davon ist erst zu sehen, wenn der Server erreichbar ist.')
  }
  return [
    ...shown.map(line => noteLink(note, line.hits[0].from, () => run(line.hits), ...snippet(line))),
    ...more > 0 ? [button(`${more} weitere`, all)] : []
  ]
}

interface Row extends Found { far?: FarNote }
/** What was found here and on the server, and what there is to say about it. On this device its own text counts. */
function findAll(input: string, query: Query): { rows: Row[]; total: number; hints: string[]; done: boolean } {
  const rows: Row[] = query.length ? search(query) : []
  const unread = notes.size - readCount
  const hint = (n: number) => n > 0 ? [`Noch nicht durchsucht: ${count(n, 'Notiz', 'Notizen')}`] : []
  const coming = notes.size - known.size
  const facts = sync.lean && coming ? [`Tags und Links von ${count(coming, 'Notiz', 'Notizen')} sind noch unterwegs.`] : []
  if (!isFar(query)) return { rows, total: rows.length, hints: sync.lean ? facts : hint(unread), done: true }
  // Some more, because this device may know that a few of them do not fit any more.
  const answer = far(input, limit + 50)
  if (typeof answer === 'string') {
    // Names and tags of all notes are known here.
    const inTexts = query.some(terms => terms.some(t => t.kind === 'text'))
    const here = `Im Text durchsucht sind nur die ${readCount} von ${notes.size} Notizen auf diesem Gerät.`
    const hints = answer === 'waiting' ? ['Der Server sucht noch …'] : inTexts ? [`${answer === 'offline' ? 'Ohne Verbindung' : 'Der Server antwortet gerade nicht'}: ${here}`] : []
    return { rows, total: rows.length, hints: [...hints, ...facts], done: answer !== 'waiting' }
  }
  const own = rows.filter(row => readOf(row.note))
  const others = [...answer.found.values()].flatMap((found): Row[] => {
    const note = notes.get(found.id)
    return note && !readOf(note) ? [{ note, score: found.score, far: found }] : []
  })
  const all = [...own, ...others].sort(byScore)
  // The server does not know yet what was just written here.
  const unsent = own.filter(({ note }) => undone.isNew.has(note) && !answer.found.has(note.id)).length
  return { rows: all, total: answer.total <= answer.found.size ? all.length : Math.max(all.length, answer.total + unsent), hints: [...hint(answer.unread), ...facts], done: true }
}

function showFound(input: string) {
  const query = parse(input)
  const { rows: found, total, hints, done } = findAll(input, query)
  // While a tag is being typed, those it may become.
  const typed = nameKey(input.slice(1))
  const tags = /^#[^\s#]+$/.test(input) ? allTags().filter(t => t.key.includes(typed) && t.key !== typed).slice(0, 8) : []
  put('before', ['found', input, tags, total, done, hints], () => [
    ...tags.map(tagButton),
    ...total || done ? [el('p', 'muted', total ? count(total, 'Notiz', 'Notizen') : 'Nichts gefunden.')] : [],
    ...hints.map(hint => el('p', 'muted', hint))
  ])
  const look = ({ note, far }: Row) => {
    const content = readOf(note)
    const embedding = embeddedIn(note).sort(byTitle).map(from => baseName(from.path))
    const below = [folderOf(note.path), embedding.length ? `eingebettet in ${embedding.slice(0, 2).join(', ')}${embedding.length > 2 ? ` und ${embedding.length - 2} mehr` : ''}` : ''].filter(Boolean).join(' · ')
    const title = () => titleLink(note, inName(baseName(note.path), hitsInName(baseName(note.path), query)), below, () => leave(() => settings.openNote(note.id)))
    const open = (hits: Hit[]) => leave(() => settings.openNote(note.id, hits[0].from, hits))
    if (!content) {
      return { sign: JSON.stringify([input, note.path, below, far?.lines, far?.more]), draw: () => el('div', 'source', title(), ...drawPlaces(note.id, note, far?.lines ?? [], far?.more ?? 0, open)) }
    }
    const { text } = content
    const lines = byLine(text, hitsIn(content, query))
    return { sign: signOf([input, note.path, below], note.id, text, lines), draw: () => el('div', 'source', title(), ...placesOf(note.id, note, text, lines, open)) }
  }
  source = undefined
  list.show({ length: Math.min(limit, found.length), total, key: i => found[i].note.id, look: i => look(found[i]) })
  put('after', ['found', total > limit], () => total > limit ? [button('Mehr anzeigen', () => { limit += NOTES; showList() })] : [])
}
/** A line that has changed must be drawn again, even if the places in it are the same. */
const signOf = (what: unknown[], key: string, text: string, lines: Hit[][]) =>
  JSON.stringify([what, opened.has(key), lines.map((hits, i) => i < PLACES || opened.has(key) ? [hits, text.slice(Math.max(0, hits[0].from - 60), hits[0].from + 160)] : 0)])

function showPageHits(note: Note, input: string) {
  const absent = new Set<Note>()
  const parts = partsOf(note, absent).map(part => ({ part, text: readOf(part.note)!.text, hits: hitsInPart(part, input) })).filter(p => p.hits.length)
    .map(p => ({ ...p, key: `${p.part.note.id} ${p.part.from}`, lines: byLine(p.text, p.hits) }))
  const sum = parts.reduce((n, p) => n + p.hits.length, 0)
  const read = readOf(note) !== undefined
  put('before', ['page', sum, read, absent.size], () => [
    el('p', 'muted', sum ? count(sum, 'Stelle', 'Stellen') : read ? 'Nichts gefunden.' : 'Wird geladen …'),
    ...sync.lean && read && absent.size ? [el('p', 'muted', `Eingebettet, aber noch nicht durchsucht: ${count(absent.size, 'Notiz', 'Notizen')}`)] : []
  ])
  put('after', ['page'], () => [])
  source = undefined
  list.show({
    length: parts.length, key: i => `${parts[i].key} ${parts[i].part.to}`,
    look: i => {
      const { part, text, key, lines } = parts[i]
      return {
        sign: signOf([input, part.note.path, part.steps], key, text, lines),
        draw: () => el('div', 'source',
          titleLink(part.note, [baseName(part.note.path)], part.steps.length ? 'eingebettet' : 'diese Seite', () => reveal(part, lines[0])),
          ...placesOf(key, part.note, text, lines, hits => reveal(part, hits)))
      }
    }
  })
}

/** Goes to a place in the page, also inside of the notes embedded in it. */
async function reveal(part: Part, hits: Hit[]) {
  await uncover(0)
  document.body.classList.remove('list')
  let view = page?.view
  for (const step of part.steps) {
    if (!view || !live.has(view) || step > view.state.doc.length) break
    const outer: EditorView = view
    outer.dispatch({ effects: EditorView.scrollIntoView(step, { y: 'center' }) })
    view = await until(() => live.has(outer) ? embedAt(outer, step) : undefined)
  }
  // Something has changed in between. Then the note itself has it.
  if (!view || !live.has(view)) return settings.openNote(part.note.id, hits[0].from, hits)
  await showHits(view, hits)
}

/** Something that was found is opened, so what was searched for is still of use. */
function leave(open: () => void) {
  last = field.value.trim()
  open()
}

function openList() {
  if (!narrow.matches || document.body.classList.contains('list')) return
  document.body.classList.add('list')
  cover({ close: () => document.body.classList.remove('list') })
}
/** Shows in the list what fits to this. Without a text it only gets ready for typing. */
export async function searchFor(text: string, onPage = false) {
  if (layers.some(l => l.dialog)) await uncover(0)
  if (text) field.value = text
  only.checked = onPage && page !== undefined
  limit = NOTES
  opened.clear()
  openList()
  showList()
  if (text) entries.scrollTop = 0
}
/** What is marked is most likely what somebody wants to search for. */
function selected() {
  const text = getSelection()?.toString().trim() ?? ''
  return text.length <= 100 && !text.includes('\n') ? text : ''
}
export async function startSearch(onPage: boolean) {
  await searchFor(selected(), onPage)
  field.focus()
  field.select()
}

/** Called when another note is on the screen, or none. A search in a page ends with it. */
export function pageShown(now: typeof page) {
  const other = now?.note !== page?.note
  page = now
  if (other && only.checked) { only.checked = false; field.value = '' }
  // What was found stays the same.
  if (field.value.trim() && !only.checked) { $('scope').hidden = !page; markOpen() } else showList()
}

field.oninput = () => { limit = NOTES; opened.clear(); showList(); entries.scrollTop = 0 }
field.onkeydown = e => {
  if (e.key !== 'Enter' || e.isComposing || !field.value.trim()) return
  // On a phone the keyboard makes room for what was found.
  if (matchMedia('(pointer: coarse)').matches) field.blur()
  else entries.querySelector('a')?.click()
}
only.onchange = () => { opened.clear(); showList() }
$('menu').onclick = () => {
  field.value = ''
  only.checked = false
  tagsShown = false
  openList()
  showList()
}
$('list-close').onclick = () => { document.body.classList.remove('list'); uncover(0) }
$('tags-open').onclick = () => {
  tagsShown = Boolean(field.value.trim()) || !tagsShown
  field.value = ''
  only.checked = false
  showList()
  entries.scrollTop = 0
}
onIndex.add(() => { if (field.value.trim() || tagsShown) showList() })
onFar.add(() => { if (field.value.trim() && !only.checked) showList() })
export const hasPage = () => page !== undefined
