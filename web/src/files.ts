import * as Y from 'yjs'
import { nameKey } from './notes'
import { ownSetting, setOwn } from './own'
import { belongs, done, fetchText, Note, notes, onVault, openDb, result, sync, textOf } from './sync'

// Attachments: which there are, their content, and those that still have to get to the server.
// Rules: docs/speichern-und-abgleich.md, "Anhänge".

export interface FileInfo {
  path: string
  /** Another one means another content. */
  v: string
  size: number
  /** Width and height of a picture. */
  w?: number
  h?: number
}
/** One that the server does not have yet. */
interface Waiting {
  id: string
  path: string
  blob: Blob
  at: number
  /** The note with the link to it, and where in it. The server may have to give the file another name. */
  note?: string
  place?: Uint8Array<ArrayBuffer>
}
interface Kept { path: string; v: string; blob: Blob; at: number }

/** What a device keeps of what was looked at. */
const KEEP = 500_000_000
const PIECE = 2 * 1024 * 1024
export const MAX_SIZE = 100 * 1024 * 1024
const NOTHING = 'waiting-'

export const files = new Map<string, FileInfo>()
/** Called after files have come, changed or gone. */
export const onFiles = new Set<() => void>()
/** Before the first list has come nobody can say that a file is missing. */
export let listed = false
/** Where new files go, as Obsidian writes it. */
let folder = 'Anhänge'

let db: IDBDatabase | undefined
/** What is in IndexedDB, without the content. */
const kept = new Map<string, { v: string; size: number; at: number }>()
const waiting = new Map<string, Waiting>()
/** Those of them that IndexedDB does not have. */
const loose = new Set<string>()
export const waitingCount = () => waiting.size

// --- Names

let byName: Map<string, { key: string; file: FileInfo }[]> | undefined
const lastPart = (path: string) => path.split('/').pop()!
export const fileName = lastPart

/** Finds the file a link means, by the same rule as for notes. */
export function findFile(target: string): FileInfo | undefined {
  byName ??= Map.groupBy([...files.values()].map(file => ({ key: nameKey(file.path), file })), ({ key }) => lastPart(key))
  const wanted = nameKey(target.trim())
  return byName.get(lastPart(wanted))?.filter(({ key }) => `/${key}`.endsWith(`/${wanted}`))
    .sort((a, b) => a.key.length - b.key.length || (a.key < b.key ? -1 : 1))[0]?.file
}
/** The shortest way to write a link to this file. */
export function linkTo(path: string): string {
  const parts = path.split('/')
  for (let n = parts.length - 1; n > 0; n--) {
    const short = parts.slice(n).join('/')
    if (findFile(short)?.path === path) return short
  }
  return path
}

/** Redrawing is not cheap, so it only happens if something is different. */
let before = ''
function changed() {
  byName = undefined
  const now = [...files.values()].map(f => `${f.path}\n${f.v}`).sort().join('\n') + listed
  if (now !== before) for (const f of onFiles) f()
  before = now
}

// --- What failed for want of a connection is tried again

const again = new Set<() => void>()
/** `run` is called once, as soon as it is worth another try. */
export function tryAgain(run: () => void) { again.add(run) }

// --- IndexedDB. Unlike the notes everything here can be fetched again, except what waits.

const openFiles = (vault: string) => openDb(`files-${vault}`, db => {
  db.createObjectStore('kept', { keyPath: 'path' })
  db.createObjectStore('waiting', { keyPath: 'id' })
  db.createObjectStore('meta')
})
type StoreName = 'kept' | 'waiting' | 'meta'

async function write(store: StoreName, work: (s: IDBObjectStore) => void, durability: IDBTransactionDurability = 'default'): Promise<boolean> {
  try {
    const tx = db!.transaction(store, 'readwrite', { durability })
    work(tx.objectStore(store))
    await done(tx)
    return true
  } catch (error) {
    console.warn(error)
    return false
  }
}
const readAll = <T>(store: StoreName) => result<T[]>(db!.transaction(store).objectStore(store).getAll())

onVault.add(async vault => {
  try {
    db = await openFiles(vault)
    db.onclose = () => { db = undefined }
    const meta = db.transaction('meta').objectStore('meta')
    const [list, place, all] = await Promise.all([
      result<FileInfo[] | undefined>(meta.get('list')), result<string | undefined>(meta.get('folder')), readAll<Kept>('kept')
    ])
    for (const { path, v, blob, at } of all) kept.set(path, { v, size: blob.size, at })
    if (list && !listed) { for (const file of list) files.set(file.path, file); listed = true }
    folder = place ?? folder
    await adopt()
  } catch (error) { console.warn(error) }
  changed()
})

/** Takes over what this or another window has left behind, and forgets what another one has sent. */
async function adopt() {
  if (!db) return
  // Only what was stored before looking can be missing because another window has sent it.
  const known = [...waiting.values()].filter(w => !loose.has(w.id))
  const stored = new Map((await readAll<Waiting>('waiting')).map(w => [w.id, w]))
  for (const [id, item] of stored) if (!waiting.has(id)) { waiting.set(id, item); show(item) }
  for (const { id, path } of known) {
    if (stored.has(id)) continue
    waiting.delete(id)
    if (files.get(path)?.v === NOTHING + id) files.delete(path)
  }
}
function show({ id, path, blob }: Waiting, pixels?: { w: number; h: number }) {
  if (!files.has(path)) files.set(path, { path, v: NOTHING + id, size: blob.size, ...pixels })
}

let listTimer = 0
sync.onFiles = ({ all, set, gone, folder: place }) => {
  if (all) files.clear()
  for (const path of gone) files.delete(path)
  for (const file of set) files.set(file.path, file)
  if (all || set.length) listed = true
  for (const item of waiting.values()) show(item)
  folder = place ?? folder
  changed()
  listTimer ||= window.setTimeout(() => {
    listTimer = 0
    write('meta', s => { s.put([...files.values()].filter(f => !f.v.startsWith(NOTHING)), 'list'); s.put(folder, 'folder') })
  }, 500)
  // This also comes with every new connection.
  const waited = [...again]
  again.clear()
  for (const run of waited) run()
  send()
  keepAll()
}

// --- Content

export const urlOf = ({ path, v }: FileInfo) => `/api/v1/vaults/${sync.vault}/files/${path.split('/').map(encodeURIComponent).join('/')}?v=${v}`

/** What is on this device, even if it is an older one. */
async function own(file: FileInfo): Promise<{ v: string; blob: Blob } | undefined> {
  for (const item of waiting.values()) if (file.v === NOTHING + item.id) return { v: file.v, blob: item.blob }
  if (!db || !kept.has(file.path)) return
  return await result<Kept | undefined>(db.transaction('kept').objectStore('kept').get(file.path)).catch(() => undefined)
}
/** The content, if it need not be fetched. */
export async function local(file: FileInfo): Promise<Blob | undefined> {
  const found = await own(file)
  return found?.v === file.v ? found.blob : undefined
}
export async function read(file: FileInfo): Promise<Blob> {
  const found = await own(file)
  if (found?.v === file.v) return found.blob
  try {
    const r = await fetch(urlOf(file))
    if (!r.ok) throw new Error(String(r.status))
    const blob = await r.blob()
    await keep(file, blob)
    return blob
  } catch (error) {
    if (found) return found.blob
    throw error
  }
}

export async function keep({ path, v }: FileInfo, blob: Blob) {
  const at = Date.now()
  full = !await write('kept', s => { s.put({ path, v, blob, at } satisfies Kept) })
  if (full) return
  kept.set(path, { v, size: blob.size, at })
  await tidy()
  sync.onStatus()
}
/** The device could not store the last one. */
let full = false
/** Their links may still have to follow a new name. */
export const waitingNotes = () => [...waiting.values()].flatMap(w => w.note ?? [])

/** Removes what no longer exists, and beyond the limit what was fetched first. */
async function tidy() {
  const old = listed ? [...kept.keys()].filter(path => !files.has(path)) : []
  let sum = 0
  for (const { size } of kept.values()) sum += size
  if (!keepsAll()) for (const [path, { size }] of [...kept].sort((a, b) => a[1].at - b[1].at)) {
    if (sum <= KEEP) break
    sum -= size
    old.push(path)
  }
  if (old.length && await write('kept', s => { for (const path of old) s.delete(path) })) for (const path of old) kept.delete(path)
}
/** Notes come first: without room for them, everything goes that can be fetched again. */
sync.onFull = () => {
  if (!kept.size) return
  setKeepsAll(false)
  kept.clear()
  write('kept', s => { s.clear() })
}

/** Addresses for `<img>`, one for each file. */
const urls = new Map<string, { v: string; url: Promise<string> }>()
export function address(file: FileInfo): Promise<string> {
  const known = urls.get(file.path)
  if (known?.v === file.v) return known.url
  known?.url.then(url => URL.revokeObjectURL(url), () => {})
  const url = read(file).then(blob => URL.createObjectURL(blob))
  urls.set(file.path, { v: file.v, url })
  url.catch(() => { if (urls.get(file.path)?.url === url) urls.delete(file.path) })
  return url
}

// --- Everything on this device, if wanted

const KEEPS = 'keep-files'
export const keepsAll = () => ownSetting(KEEPS) === '1'
export function setKeepsAll(on: boolean) {
  setOwn(KEEPS, on ? '1' : '0')
  if (on) { full = false; navigator.storage?.persist?.(); keepAll() }
}
export function keptStatus() {
  const all = [...files.values()]
  const here = all.filter(f => f.v.startsWith(NOTHING) || kept.get(f.path)?.v === f.v)
  const sum = (list: FileInfo[]) => list.reduce((n, f) => n + f.size, 0)
  return { all: all.length, size: sum(all), here: here.length, hereSize: sum(here), full }
}
let keeping = false
async function keepAll() {
  if (keeping || !db) return
  keeping = true
  try {
    for (const file of [...files.values()]) {
      if (!keepsAll() || full || sync.state !== 'online') break
      // One that cannot be read now is tried again with the next connection.
      if (!file.v.startsWith(NOTHING) && kept.get(file.path)?.v !== file.v) await read(file).catch(() => {})
    }
  } finally { keeping = false }
}

// --- New files

/** The folder for a file that belongs to this note. */
function folderFor(note: Note): string {
  const beside = /^\.\/?(.*)$/.exec(folder)
  const parts = beside ? [...note.path.split('/').slice(0, -1), beside[1]] : [folder]
  return parts.join('/').split('/').filter(Boolean).join('/')
}
/** A path that nothing else has, as far as this device knows. */
function freePath(note: Note, name: string): string {
  const clean = name.replace(/[<>:"/\\|?*#^[\]\p{Cc}]/gu, '-').replace(/^[.\s]+/, '').trim()
  const dot = clean.lastIndexOf('.')
  const [stem, ending] = dot > 0 ? [clean.slice(0, dot).trimEnd().slice(0, 120), clean.slice(dot)] : [clean || 'Unbenannt', '']
  const inside = folderFor(note)
  for (let n = 0; ; n++) {
    const free = `${stem}${n ? ` ${n}` : ''}${ending}`
    if (!findFile(free)) return inside ? `${inside}/${free}` : free
  }
}

/** Puts a file into the vault. It can be shown at once; the device has it before this ends. */
export async function add(blob: Blob, name: string, note: Note): Promise<{ id: string; path: string }> {
  const pixels = blob.type.startsWith('image/') ? await createImageBitmap(blob).then(b => { const size = { w: b.width, h: b.height }; b.close(); return size }, () => undefined) : undefined
  const id = uuid()
  const item: Waiting = { id, path: freePath(note, name), blob, at: Date.now() }
  waiting.set(id, item)
  loose.add(id)
  show(item, pixels)
  changed()
  sync.onStatus()
  await store(item)
  return item
}
async function store(item: Waiting) {
  if (await write('waiting', s => { s.put(item) }, 'strict')) loose.delete(item.id)
}
/** Notes where the link to it is, and lets it go to the server. */
export async function linked(id: string, note: Note, at: number) {
  const item = waiting.get(id)
  if (!item) return
  item.note = note.id
  item.place = Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(textOf(note), at)) as Uint8Array<ArrayBuffer>
  await store(item)
  send()
}
/** After this long nobody will write the link any more: the window that took in the file is gone. */
const FRESH = 60_000

let sending = false
async function send() {
  if (sending) return
  sending = true
  try {
    await adopt()
    changed()
    for (const item of waiting.values()) {
      if (sync.state !== 'online') break
      // One that fails must not hold up the others.
      if (item.place || Date.now() - item.at > FRESH) await upload(item).catch(console.warn)
    }
  } catch (error) { console.warn(error) } finally {
    sending = false
    sync.onStatus()
  }
}
async function upload(item: Waiting) {
  const { id, path, blob } = item
  for (let at = 0, stuck = 0; stuck < 5;) {
    const query = new URLSearchParams({ path, size: String(blob.size), at: String(at) })
    const r = await fetch(`/api/v1/vaults/${sync.vault}/uploads/${id}?${query}`, { method: 'PUT', body: blob.slice(at, at + PIECE), signal: AbortSignal.timeout(180_000) })
    if (!r.ok) throw new Error(String(r.status))
    const answer: { have: number } | FileInfo = await r.json()
    if ('path' in answer) return finish(item, answer)
    // The server may already have more of it, or less if it was tidied away.
    if (answer.have !== at + PIECE) stuck++
    at = answer.have
  }
  throw new Error('an upload does not get on')
}
async function finish(item: Waiting, file: FileInfo) {
  const note = notes.get(item.note ?? '')
  // Another window has taken its text off this device. Without it the link cannot follow, so this is tried again later.
  if (file.path !== item.path && note && !note.loaded && !await fetchText(note)) throw new Error('the note with the link is not here')
  if (files.get(item.path)?.v === NOTHING + item.id) files.delete(item.path)
  files.set(file.path, file)
  byName = undefined
  // Whoever shows it now need not load it again.
  const shown = urls.get(item.path)
  if (shown?.v === NOTHING + item.id) { urls.delete(item.path); urls.set(file.path, { v: file.v, url: shown.url }) }
  if (file.path !== item.path) follow(item, linkTo(file.path))
  await keep(file, item.blob)
  waiting.delete(item.id)
  loose.delete(item.id)
  await write('waiting', s => { s.delete(item.id) })
  changed()
}
/** Another file had this name already. Changes only the link that was written for this one. */
function follow({ note: id, place, path }: Waiting, target: string) {
  const note = notes.get(id ?? '')
  if (!note?.loaded || !place) return
  const text = textOf(note)
  const at = Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(place), text.doc!)?.index
  if (at === undefined) return
  const written = /^!?\[\[([^\]|#]+)/.exec(text.toString().slice(at, at + 300))
  if (!written || !`/${path}`.endsWith(`/${written[1]}`)) return
  const from = at + written[0].length - written[1].length
  text.doc!.transact(() => { text.delete(from, written[1].length); text.insert(from, target) }, 'files')
}

setInterval(() => { if (sync.state === 'online') send() }, 10_000)
addEventListener('beforeunload', e => { if (loose.size) e.preventDefault() })

/** Without HTTPS there is no `crypto.randomUUID`. */
function uuid() {
  const b = crypto.getRandomValues(new Uint8Array(16))
  b[6] = b[6] & 0x0f | 0x40
  b[8] = b[8] & 0x3f | 0x80
  return Array.from(b, x => x.toString(16).padStart(2, '0')).join('').replace(/(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-')
}

/** How many wait in another vault. They are sent when it is opened: the server may give one another name, and then its link has to follow. */
export async function waitingIn(vault: string): Promise<number> {
  if (!(await indexedDB.databases()).some(d => d.name === `files-${vault}`)) return 0
  const other = await openFiles(vault)
  try { return await result(other.transaction('waiting').objectStore('waiting').count()) } finally { other.close() }
}

/** Files that never reached a server which has been replaced since then. */
export async function leftFiles(everybody = false): Promise<{ db: string; files: { path: string; blob: Blob }[] }[]> {
  const found = []
  for (const { name } of await indexedDB.databases()) {
    if (!db || !name?.startsWith('files-') || name === db.name || !everybody && belongs(name)) continue
    const old = await openFiles(name.slice(6))
    const left = await result<Waiting[]>(old.transaction('waiting').objectStore('waiting').getAll())
    old.close()
    if (left.length) found.push({ db: name, files: left })
  }
  return found
}

export function download(blob: Blob, name: string) {
  const a = document.createElement('a')
  // As bytes, so that no browser opens it as a page of this website.
  a.href = URL.createObjectURL(new Blob([blob], { type: 'application/octet-stream' }))
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000)
}
