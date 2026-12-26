import * as Y from 'yjs'
import type { FileInfo } from './files'
import { ListEntry, pack, pieces, repack, unpack } from './packed'
import { place } from './place'

// Rules: docs/speichern-und-abgleich.md, "Gerät" and "Abgleich".

export interface Note extends Readonly<Flags> {
  id: string
  /** Changes only through `move`. */
  readonly path: string
  /** What this window has in memory. Other windows may have stored something newer. */
  seq: number | null
  /** When it was made and last changed, in milliseconds. 0 as long as nobody has told this device. */
  created: number
  edited: number
  /** The number of its last change on the server, as far as this window has heard of it. Nothing if the server does not list it. */
  listed: number | null
  /** Rises in the order of `notes`. */
  nth: number
  /** The edit in IndexedDB that has the whole text, because another window has removed the rest. */
  base?: IDBValidKey
  /** Updates kept until someone needs the text. */
  waiting: Uint8Array<ArrayBuffer>[]
  text?: Y.Text
}
/** Change only through `change`, so that `undone` is always right. */
interface Flags {
  /** The server has not confirmed it yet. */
  isNew: boolean
  /** The content is known, even if it is empty. Without it nobody may ask for the text. */
  loaded: boolean
  /** This device has only what it needs, and it needs this one, but does not have it yet. */
  wanted: boolean
  /** On this connection nothing is missing. */
  complete: boolean
  /** The server does not take its edits, so they are not sent. */
  refused: boolean
  /** Edits on their way into IndexedDB. */
  storing: number
  /** IndexedDB lacks something of it, because a write failed. */
  unstored: boolean
}
/** The times are missing in what an older website has stored. */
export interface Row { id: string; path: string; seq: number | null; isNew: boolean; created?: number; edited?: number }
/** `path` is there while pending: the row of the note may already be gone. */
export interface Entry extends Written { key: number; doc: string; path: string; data: Uint8Array<ArrayBuffer>; pending: 0 | 1 }
/** When something was written and whether without a connection. Missing in what an older website has stored. */
interface Written { at?: number; offline?: boolean }
/** An own change. Without a key it is only in memory. */
interface Edit extends Written { id: string; data: Uint8Array<ArrayBuffer>; key?: number }
interface Listed { id: string; path: string; seq: number; created: number; edited: number }

const PULL = 1, PUSH = 2, DIFF = 17, ACK = 18, UPDATE = 19, RESYNC = 20, PART = 21
/** A PUSH that begins with when it was written and whether without a connection. */
const WRITTEN = 3
export const KIND = { ack: ACK, resync: RESYNC }
/** After this long without a letter the next one is noted with a time of its own. */
const PAUSE = 5 * 60_000
/** Longer contents are sent in pieces, so that a slow line shows signs of life in between. */
const PIECE = 16 * 1024
/** How many notes are asked for at the same time. */
const PULLS = 20
const SERVER = 'server'

/** Notes come and go only through `put` and `remove`. */
export const notes: ReadonlyMap<string, Note> = new Map<string, Note>()
/** Those of `notes` for which something is still to be done, so that nobody has to look through all of them. */
export const undone = {
  isNew: new Set<Note>(), unloaded: new Set<Note>(), incomplete: new Set<Note>(),
  refused: new Set<Note>(), storing: new Set<Note>(), unstored: new Set<Note>()
}
/** What has happened to the notes since it was told the last time. */
export interface News {
  /** Notes appeared, disappeared or changed their path. Otherwise some only got their first content. */
  names: boolean
  /** Those whose content is known now. */
  loaded: Set<Note>
}
/** Called a moment after something has happened to the notes, once for many of them. */
export const onNames = new Set<(news: News) => void>()
/** Called at once with every note that has come, gone or has another path. */
export const onMove = new Set<(note: Note) => void>()
/** Called after the text of a note has changed, here or elsewhere. */
export const onText = new Set<(note: Note) => void>()
/** Called when the list of vaults or the name of one has changed. */
export const onVaults = new Set<() => void>()
/** Called once the vault of this window is known, also without a connection. `vault` is what its databases are named after. */
export const onVault = new Set<(vault: string) => void | Promise<void>>()
/** The number never changes. The first one has 1. */
export interface VaultInfo { id: string; name: string; number: number }
export const sync = {
  /** The one this window shows. */
  vault: '',
  /** All of this server, the first one first. */
  vaults: [] as VaultInfo[],
  /** Signed out and setup: the server is there, but wants to know who we are. */
  state: 'connecting' as 'connecting' | 'online' | 'offline' | 'signedout' | 'setup' | 'reset',
  /** The server has accounts. */
  login: false,
  /** The note on the screen. It is fetched before all others. */
  open: '',
  problems: [] as string[],
  /** IndexedDB refused to store something. */
  broken: false,
  onStatus: () => {},
  /** Another device has signed in. */
  onSignin: (_name: string) => {},
  // What concerns attachments is in files.ts.
  /** News of the files. `all` means that there are no others. Comes with every connection, even if there is nothing new. */
  onFiles: (_news: { all?: boolean; set: FileInfo[]; gone: string[]; folder?: string }) => {},
  /** The device has no more room. */
  onFull: () => {},
  // What concerns the choice between all notes and only some is in lean.ts.
  /** This device has only the texts it needs. Of the other notes it knows what the server says about them. */
  lean: false,
  /** The server can do its part of that. Not known before the first connection of this window. */
  canLean: undefined as boolean | undefined,
  /** How much there is on the server. */
  size: undefined as { notes: number; bytes: number } | undefined,
  /** Whether this device is to have only what it needs. Asked with every connection. */
  wantsLean: () => false,
  /** What is stored about that. Another window may have changed it. */
  onStored: (_choice: Choice | undefined) => {},
  /** The list of all notes has come. */
  onWelcome: () => {},
  /** The list of all notes is stored after all, which was not possible before. */
  onPacked: () => {},
  /** Somebody needs this text right now. */
  onUse: (_note: Note) => {},
  /** The server knows something new about what is in the notes. */
  onFacts: (_news: { gen: string; n: number }) => {}
}
/** What somebody has chosen for this vault on this device: which notes, and what stays here in any case. */
export interface Choice { mode: 'auto' | 'whole' | 'lean'; notes: string[]; folders: string[]; /** When it was chosen. */ at: number }
/** How this vault is stored on this device. Missing as long as it has always had all notes. */
export interface Lean {
  on: boolean
  /** The list of all notes is packed, see packed.ts. Then `docs` need not have them all. */
  packed?: boolean
  /** The last welcome that the packed list is in line with. */
  run?: string
  seq?: number
  /** How far the packed facts are. */
  gen?: string
  n?: number
}

/** With accounts: vault and user. What one user has not sent yet must never go out in the name of another. */
let vault: string | undefined
/** What follows the number of a vault in the names of databases. The same for all vaults of this server. */
export const userPart = () => vault?.slice(36) ?? ''
/** The vault that the address names. */
export function named(): string | undefined {
  const { vault, note } = place()
  return vault || (note ? sync.vaults[0]?.id : undefined)
}
let db: IDBDatabase | undefined
export const ready = () => vault !== undefined

let namesTimer = 0
let news: News = { names: false, loaded: new Set() }
/** `names` is false if notes have only got their first content. */
function namesChanged(names = true) {
  news.names ||= names
  namesTimer ||= window.setTimeout(() => {
    namesTimer = 0
    const now = news
    news = { names: false, loaded: new Set() }
    for (const f of onNames) f(now)
  }, 30)
}

// --- Memory

const all = notes as Map<string, Note>
let count = 0
function put(note: Note) {
  if (!all.has(note.id)) note.nth = ++count
  all.set(note.id, note)
  if (note.loaded) news.loaded.add(note)
  sort(note)
  for (const f of onMove) f(note)
}
function remove(note: Note) {
  all.delete(note.id)
  sort(note)
  for (const f of onMove) f(note)
}
function move(note: Note, path: string) {
  if (note.path === path) return
  Object.assign(note, { path })
  for (const f of onMove) f(note)
}
function change(note: Note, flags: Partial<Flags>) {
  if (flags.loaded && !note.loaded) news.loaded.add(note)
  Object.assign(note, flags)
  sort(note)
}
/** Whether this device wants to have its text. */
const needed = (note: Note) => !sync.lean || note.loaded || note.wanted
/** Puts it where it belongs in `undone`. */
function sort(note: Note) {
  const here = notes.get(note.id) === note
  const into = (set: Set<Note>, fits: boolean) => { if (here && fits) set.add(note); else set.delete(note) }
  into(undone.isNew, note.isNew)
  into(undone.unloaded, !note.loaded)
  into(undone.incomplete, !note.complete && !note.isNew && needed(note))
  into(undone.refused, note.refused)
  into(undone.storing, note.storing > 0)
  into(undone.unstored, note.unstored)
}

function addNote(row: Row, listed: number | null = null, loaded = row.isNew || row.seq !== null): Note {
  const note: Note = { created: 0, edited: 0, ...row, listed, nth: 0, loaded, wanted: false, complete: false, refused: false, storing: 0, unstored: false, waiting: [] }
  put(note)
  return note
}

function apply(note: Note, data: Uint8Array<ArrayBuffer>) {
  if (note.text) Y.applyUpdate(note.text.doc!, data, SERVER)
  else note.waiting.push(data)
  textChanged(note)
}
const timesOf = ({ created, edited }: Note) => ({ created, edited })
function textChanged(note: Note) {
  for (const f of onText) f(note)
}

/** The text as it is now. Unlike `textOf` it keeps nothing of it in memory. */
export function textNow(note: Note): string {
  if (note.text) return note.text.toString()
  mustBeHere(note)
  // Nobody needs its number, and making one takes as long as reading a short note.
  const doc = new Y.Doc({ guid: '' })
  for (const data of note.waiting) Y.applyUpdate(doc, data)
  return doc.getText('md').toString()
}

export function textOf(note: Note): Y.Text {
  mustBeHere(note)
  return open(note)
}
/** Whoever asks has to look before. An empty text in the place of one that has not come yet would invite to write in it. */
function mustBeHere(note: Note) {
  if (!note.loaded) throw new Error('the text of this note is not here')
}
function open(note: Note): Y.Text {
  if (!note.text) {
    const doc = new Y.Doc()
    for (const data of note.waiting) Y.applyUpdate(doc, data, SERVER)
    note.waiting = []
    note.text = doc.getText('md')
    owners.set(note.text, note)
    doc.on('update', (data: Uint8Array, origin: unknown) => { if (origin !== SERVER) store(note, data as Uint8Array<ArrayBuffer>) })
  }
  return note.text
}

/** Edits without what they were made in: nobody can read them before the rest has come. */
function hasGaps(note: Note): boolean {
  const doc = note.text?.doc ?? new Y.Doc({ guid: '' })
  if (!note.text) for (const data of note.waiting) Y.applyUpdate(doc, data)
  return Boolean(doc.store.pendingStructs || doc.store.pendingDs)
}

const owners = new WeakMap<Y.Text, Note>()
/** The note with this text, if it is still there. */
export function noteOf(text: Y.Text | undefined): Note | undefined {
  const note = text && owners.get(text)
  return note && notes.get(note.id) === note ? note : undefined
}

const merge = (list: Uint8Array[]) => Y.mergeUpdates(list) as Uint8Array<ArrayBuffer>
const whole = (note: Note) => note.text ? Y.encodeStateAsUpdate(note.text.doc!) as Uint8Array<ArrayBuffer> : merge(note.waiting)

// --- IndexedDB

/** What still waits for IndexedDB, and how to let it fail: after the browser has closed the database no answer comes any more. */
const unanswered = new Set<(error: unknown) => void>()
function answer<T>(listen: (ok: (value: T) => void, no: (error: unknown) => void) => void): Promise<T> {
  return new Promise((ok, no) => {
    const fail = (error: unknown) => { unanswered.delete(fail); no(error) }
    unanswered.add(fail)
    listen(value => { unanswered.delete(fail); ok(value) }, fail)
  })
}
export const result = <T>(r: IDBRequest<T>) => answer<T>((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error) })
export const done = (tx: IDBTransaction) => answer<void>((ok, no) => { tx.addEventListener('complete', () => ok()); tx.addEventListener('abort', () => no(tx.error)) })

export function openDb(name: string, create: (db: IDBDatabase) => void): Promise<IDBDatabase> {
  const r = indexedDB.open(name, 1)
  r.onupgradeneeded = () => create(r.result)
  return result(r).then(db => {
    // Another window deletes it.
    db.onversionchange = () => { db.close(); if (name !== 'vault-meta') leave() }
    return db
  })
}
export const openVault = (id: string) => openDb(`vault-${id}`, db => {
  db.createObjectStore('docs', { keyPath: 'id' })
  const updates = db.createObjectStore('updates', { keyPath: 'key', autoIncrement: true })
  updates.createIndex('doc', 'doc')
  updates.createIndex('pending', 'pending')
  db.createObjectStore('meta')
})
const openMeta = () => openDb('vault-meta', db => db.createObjectStore('meta'))

/** All writes use the same stores, so they happen in the order in which they were begun. */
function write(durability: IDBTransactionDurability) {
  const tx = db!.transaction(['docs', 'updates', 'meta'], 'readwrite', { durability })
  return { tx, docs: tx.objectStore('docs'), updates: tx.objectStore('updates'), meta: tx.objectStore('meta') }
}
type Write = ReturnType<typeof write>

/** One transaction. Never throws: the server can still save what this device cannot. */
async function save(work: (w: Write) => unknown, durability: IDBTransactionDurability = 'default'): Promise<boolean> {
  try {
    const w = write(durability)
    await Promise.all([work(w), done(w.tx)])
    return true
  } catch (error) {
    broken(error)
    return false
  }
}

function broken(error: unknown) {
  console.warn(error)
  if (error instanceof DOMException && error.name === 'QuotaExceededError') sync.onFull()
  sync.broken = true
  sync.onStatus()
}

type MetaKey = 'vault' | 'device' | 'vaults'
async function remember(value: unknown, key: MetaKey = 'vault') {
  const meta = await openMeta()
  await result(meta.transaction('meta', 'readwrite', { durability: 'strict' }).objectStore('meta').put(value, key))
  meta.close()
}
async function recall<T = string>(key: MetaKey) {
  const meta = await openMeta()
  const value = await result<T | undefined>(meta.transaction('meta').objectStore('meta').get(key))
  meta.close()
  return value
}

async function connectDb() {
  db = await openVault(vault!)
  db.onclose = () => {
    db = undefined
    for (const fail of unanswered) fail(new Error('IndexedDB was closed'))
  }
}

/** All vaults of the server, also for the next time without a connection. */
function setVaults(list: VaultInfo[]) {
  if (JSON.stringify(list) === JSON.stringify(sync.vaults)) return
  sync.vaults = list
  remember(list, 'vaults').catch(console.warn)
  for (const f of onVaults) f()
}

async function load(id: string) {
  vault = id
  sync.vault = id.slice(0, 36)
  for (const f of onVaults) f()
  await connectDb()
  const tx = db!.transaction(['docs', 'updates', 'meta'])
  const meta = tx.objectStore('meta')
  const [rows, entries, lean, list] = await Promise.all([
    result<Row[]>(tx.objectStore('docs').getAll()), result<Entry[]>(tx.objectStore('updates').getAll()),
    result<Lean | undefined>(meta.get('lean')), result<string[]>(meta.getAll(pieces('list')))
  ])
  sync.lean = lean?.on ?? false
  packed = lean?.packed ?? false
  if (packed && lean?.run) base = { run: lean.run, seq: lean.seq! }
  const listed = new Map(packed ? unpack<ListEntry>(list) : [])
  for (const row of rows) { addNote(row, listed.get(row.id)?.[1]); listed.delete(row.id) }
  for (const [id, [path, seq, created, edited]] of listed) addNote({ id, path, seq: null, isNew: false, created, edited }, seq)
  const settled = Map.groupBy(entries.filter(e => !e.pending), e => e.doc)
  for (const [doc, list] of settled) {
    const note = notes.get(doc)
    if (!note) continue
    note.waiting = list.map(e => e.data)
    // A window that did not know that the rest was taken off the device may have left these. The server has them.
    if (note.seq === null && !note.isNew && hasGaps(note)) { note.waiting = []; continue }
    change(note, { loaded: true })
    if (list.length > 50) save(w => compact(w, doc))
  }
  adopt(entries.filter(e => e.pending))
  // The same without even a row.
  const there = new Set(rows.map(r => r.id))
  const stray = packed ? [...settled.keys()].filter(doc => !there.has(doc)) : []
  if (stray.length) void save(async w => { for (const doc of stray) if (!await result(w.docs.count(doc))) await dropSettled(w, doc) })
  for (const f of onVault) await f(id)
  namesChanged()
}

/** The browser closes the database for example when its content is deleted. This window still has everything and stores it again. */
async function reopen() {
  await remember(vault!)
  await connectDb()
  for (const edit of unsent()) edit.key = undefined
  for (const note of notes.values()) if (note.loaded) change(note, { unstored: true })
  if (packed) await save(packList)
  await mend()
}

/** Stores again what could not be stored before. */
async function mend() {
  const loose = looseEdits()
  if (loose.length && !await storeEdits(loose)) return
  // A note that is not complete yet is stored when it comes from the server.
  for (const note of undone.unstored) if ((note.isNew || note.seq !== null) && !await storeNote(note)) return
  sync.broken = false
  sync.onStatus()
}

/** Stores the whole note as confirmed, so edits that are not must be stored on their own before. */
async function storeNote(note: Note): Promise<boolean> {
  const loose = looseEdits().filter(e => e.id === note.id)
  if (!loose.length || await storeEdits(loose)) return storeNotes([note])
  change(note, { unstored: true })
  return false
}
const looseEdits = () => unsent().filter(e => e.key === undefined)
/** The same for several without such edits, in one transaction. */
async function storeNotes(list: Note[]): Promise<boolean> {
  for (const note of list) change(note, { unstored: false })
  // As they are now: what is typed while the database answers is stored by itself.
  const rows = list.map(note => ({ ...timesOf(note), id: note.id, path: note.path, isNew: note.isNew, seq: note.seq ?? 0, data: whole(note) }))
  const ok = await save(async w => {
    await Promise.all(rows.map(async ({ data, ...now }) => {
      const row = await result<Row | undefined>(w.docs.get(now.id))
      w.docs.put({ ...now, seq: now.isNew ? null : Math.max(row?.seq ?? 0, now.seq) })
      await compact(w, now.id, [data])
    }))
    await seeSeq(w, Math.max(...rows.map(row => row.seq)))
  })
  if (!ok) for (const note of list) change(note, { unstored: true })
  return ok
}

/** Notes whose content has just come. While some are being stored the next ones gather: a transaction for each would take most of the time. */
const arrived = new Set<Note>()
let storing: Promise<void> | undefined
async function storeArrived() {
  // `storing` is set only after this.
  await null
  while (arrived.size) {
    // From here to the start of the transaction nothing else happens. What is in `arrived` until then can still be taken out, see `gone`.
    const loose = new Set(looseEdits().map(e => e.id))
    const together = [...arrived].filter(note => !loose.has(note.id)), [first] = arrived
    for (const note of together.length ? together : [first]) arrived.delete(note)
    const still = together.filter(note => notes.get(note.id) === note)
    if (still.length) await storeNotes(still)
    else if (!together.length && notes.get(first.id) === first) await storeNote(first)
  }
  storing = undefined
}

/** Replaces the confirmed entries of a note by one. Entries without confirmation stay as they are. */
async function compact(w: Write, doc: string, more: Uint8Array[] = []) {
  const old = await dropSettled(w, doc)
  w.updates.add({ doc, data: merge([...old.map(e => e.data), ...more]), pending: 0 })
}

async function dropSettled(w: Write, doc: string): Promise<Entry[]> {
  const old = (await result<Entry[]>(w.updates.index('doc').getAll(doc))).filter(e => !e.pending)
  for (const e of old) w.updates.delete(e.key)
  return old
}

// --- Only some of the texts on this device. Which ones is decided in lean.ts.

/** The list of all notes is packed in IndexedDB. Then `docs` has only those whose text is there, and those that are new. */
let packed = false
/** That could not be stored, for example because the device is full. `check` tries again. */
let unpacked = false, triedAt = 0
/** The last welcome that this window has taken over completely. Whatever came later is told again. */
let base: { run: string; seq: number } | undefined

const entryOf = ({ path, listed, created, edited }: Note): ListEntry => [path, listed, created, edited]
/** Packs the list as this window knows it. */
async function packList(w: Write) {
  const stored = await result<Lean | undefined>(w.meta.get('lean'))
  // Before the first connection nobody knows which of them the server has.
  const list = [...notes.values()].filter(note => !note.isNew && (note.listed !== null || !base)), from = base
  await pack(w.meta, 'list', list.map(note => [note.id, JSON.stringify(entryOf(note))]))
  w.meta.put({ ...stored, on: sync.lean, packed: true, ...from } satisfies Lean, 'lean')
  // What was new in a welcome that could not be stored is missing from the rows as well, and it does not come again.
  for (const row of await result<Row[]>(w.docs.getAll())) {
    const note = notes.get(row.id)
    if (!note || note.isNew || row.isNew) continue
    if (row.path !== note.path || row.created !== note.created || row.edited !== note.edited) w.docs.put({ ...row, ...timesOf(note), path: note.path })
  }
}
/** The same after a welcome: only what is new in it, if IndexedDB has everything before. */
async function packWelcome(w: Write, m: Welcome, asked: typeof base) {
  const stored = await result<Lean | undefined>(w.meta.get('lean'))
  // Another window has got a later welcome.
  if (stored?.packed && stored.run === m.run && stored.seq! > m.seq) return void w.meta.put({ ...stored, on: sync.lean }, 'lean')
  if (!m.partial || !asked || !stored?.packed || stored.run !== asked.run && stored.run !== m.run || stored.seq! < asked.seq) return packList(w)
  await repack<ListEntry>(w.meta, 'list', [
    ...(m.gone ?? []).map(id => [id, undefined] as [string, undefined]),
    ...m.docs.map(({ id, path, seq, created, edited }) => [id, [path, seq, created, edited]] as [string, ListEntry])
  ])
  w.meta.put({ ...stored, on: sync.lean, ...base } satisfies Lean, 'lean')
}

/** Changes how this device works, at any moment. */
export async function setLean(on: boolean) {
  if (on === sync.lean) return
  turn(on)
  if (on) await storePacked()
  else await save(async w => { w.meta.put({ ...await result<Lean | undefined>(w.meta.get('lean')), on } satisfies Lean, 'lean') })
  if (!on) await storeAgain(notes.values())
  if (sync.state === 'online') pullAll()
  sync.onStatus()
}
async function storePacked() {
  triedAt = performance.now()
  unpacked = !await save(packList)
}
function turn(on: boolean) {
  sync.lean = on
  packed ||= on
  for (const note of notes.values()) sort(note)
  for (const id of missing) if (!undone.incomplete.has(notes.get(id)!)) missing.delete(id)
}
function pullAll() {
  // One that the server does not list was deleted there. It is only still here because of own edits, and they are sent first.
  for (const note of undone.incomplete) if (note.listed !== null) missing.add(note.id)
  pull()
}
/** Stores those of them that another window has taken off the device. This one still has them. */
export async function storeAgain(list: Iterable<Note>) {
  if (!db) return
  const rows = new Set((await result<Row[]>(db.transaction('docs').objectStore('docs').getAll())).filter(row => row.seq !== null || row.isNew).map(row => row.id))
  for (const note of list) if (note.loaded && note.seq !== null && !note.isNew && notes.get(note.id) === note && !rows.has(note.id)) arrived.add(note)
  if (arrived.size) await (storing ??= storeArrived())
}
/** Once this device has all notes again, nothing needs to be packed any more. Whether that is so now. */
export async function endPacked(): Promise<boolean> {
  if (!packed || sync.lean || sync.state !== 'online' || undone.unloaded.size || undone.unstored.size || arrived.size || storing) return false
  await save(async w => {
    const rows = new Set(await result(w.docs.getAllKeys()))
    const stored = await result<Lean | undefined>(w.meta.get('lean'))
    // Somebody may have changed that since it was asked above.
    if (sync.lean || stored?.on || [...notes.keys()].some(id => !rows.has(id))) return
    for (const kind of ['list', 'facts'] as const) w.meta.delete(pieces(kind))
    w.meta.delete('used')
    w.meta.put({ on: false } satisfies Lean, 'lean')
    packed = unpacked = false
  })
  return !packed
}

/** The page needs this text. It is looked for on this device first, because another window may have stored it. `now`: before all others but the open one. */
export async function want(note: Note, now = true) {
  if (!sync.lean || note.loaded) return
  if (now) { urgent.add(note.id); sync.onUse(note) }
  if (note.wanted) return
  change(note, { wanted: true })
  await take(note).catch(() => {})
  statusSoon()
  if (notes.get(note.id) !== note || note.complete) return
  if (sync.state === 'online') pull(note.id)
}
async function take(note: Note) {
  const tx = db!.transaction(['docs', 'updates'])
  const [row, entries] = await Promise.all([
    result<Row | undefined>(tx.objectStore('docs').get(note.id)), result<Entry[]>(tx.objectStore('updates').index('doc').getAll(note.id))
  ])
  if (!row || row.seq === null || note.loaded || notes.get(note.id) !== note) return
  note.waiting.push(...entries.filter(e => !e.pending).map(e => e.data))
  note.seq = row.seq
  change(note, { loaded: true, wanted: false, complete: sync.state === 'online' && row.seq === note.listed })
  textChanged(note)
  namesChanged(false)
}
/** Waits for the text. Whether it has come: not without a connection, and not if the note is gone. */
export async function fetchText(note: Note): Promise<boolean> {
  for (let i = 0; i < 400; i++) {
    // Again each time: it may have come and gone in between.
    await want(note)
    if (note.loaded || sync.state !== 'online' || notes.get(note.id) !== note) break
    await new Promise(ok => setTimeout(ok, 50))
  }
  return note.loaded
}

/** Nobody needs it any more, and it has not come yet. */
export function release(note: Note) {
  if (note.loaded || !note.wanted || urgent.has(note.id)) return
  missing.delete(note.id)
  change(note, { wanted: false })
}

/** The server has everything of it for certain, and nobody has opened it in this window: whoever has can still go back in what they typed. */
export const removable = (note: Note) => note.loaded && !note.text && !note.isNew && !note.storing && !note.refused && note.complete
  && note.seq !== null && note.seq === note.listed && !arrived.has(note)
/**
 * Takes the texts of these notes off this device, except for those that somebody has used since `since`, perhaps in another window.
 * The memory goes first: what IndexedDB still has is found again by `want`.
 */
export async function evict(those: Note[], since: number) {
  const edited = new Set(unsent().map(e => e.id))
  const list = those.filter(note => removable(note) && !edited.has(note.id) && notes.get(note.id) === note)
  if (!sync.lean || sync.state !== 'online' || !list.length) return
  for (const note of list) {
    note.waiting = []
    note.seq = null
    change(note, { loaded: false, complete: false, unstored: false })
  }
  await save(async w => {
    const [stored, used] = await Promise.all([result<Lean | undefined>(w.meta.get('lean')), result<Record<string, number> | undefined>(w.meta.get('used'))])
    // While the packed list does not fit on this device, the rows are the only list. The texts have to go first.
    if (!stored?.on && !unpacked) return
    await Promise.all(list.map(async ({ id }) => {
      if ((used?.[id] ?? 0) >= since) return
      const [row, entries] = await Promise.all([result<Row | undefined>(w.docs.get(id)), result<Entry[]>(w.updates.index('doc').getAll(id))])
      if (row?.isNew || entries.some(e => e.pending)) return
      if (stored?.on) w.docs.delete(id)
      else if (row) w.docs.put({ ...row, seq: null })
      for (const e of entries) w.updates.delete(e.key)
    }))
  })
}
/** Removes rows without a text: from the time when this device wanted all of them, or from an older website. The packed list has them. */
export async function sweep() {
  const ids = (await result(db!.transaction('docs').objectStore('docs').getAllKeys()) as string[]).filter(id => !notes.get(id)?.loaded)
  for (let i = 0; i < ids.length; i += 1000) await save(async w => {
    if (!(await result<Lean | undefined>(w.meta.get('lean')))?.on) return
    await Promise.all(ids.slice(i, i + 1000).map(async id => {
      const row = await result<Row | undefined>(w.docs.get(id))
      if (row?.seq === null && !row.isNew && !await result(w.updates.index('doc').count(id))) w.docs.delete(id)
    }))
  })
}
/** Changes what else is stored about this in `meta`. */
export const inMeta = (work: (meta: IDBObjectStore) => unknown) => save(w => work(w.meta))
export const fromMeta = <T>(query: IDBValidKey | IDBKeyRange) => result<T[]>(db!.transaction('meta').objectStore('meta').getAll(query))

// --- Own changes

let outbox: Edit[] = []
let outboxTimer = 0
/** What other windows have in IndexedDB for the server: keys of edits, ids of new notes. */
let strangers: IDBValidKey[] = []

/** Own changes that the server has not confirmed. */
const unsent = () => [...outbox, ...[...inflight.values()].flatMap(p => p.edits)]
export const unsentCount = () => outbox.length + [...inflight.values()].reduce((sum, p) => sum + p.edits.length, 0) + strangers.length

async function storeEdits(edits: Edit[]): Promise<boolean> {
  const added: IDBRequest<IDBValidKey>[] = []
  const ok = await save(w => {
    for (const { id, data, at, offline } of edits) added.push(w.updates.add({ doc: id, path: notes.get(id)!.path, data, pending: 1, at, offline }))
    // Without waiting for an answer, or a reload in this moment would undo it.
    w.tx.commit()
  }, 'strict')
  edits.forEach((edit, i) => { edit.key = ok ? added[i].result as number : undefined })
  return ok
}

/**
 * Another window may have removed the note, because it was deleted elsewhere, while this one has no connection and does not know. Without the
 * rest of the text nobody could read the edit any more, not even the server if the note is gone for good. This comes after the edit was
 * stored: reading first would take too long directly before a reload.
 */
async function keepBase(note: Note, edit: Edit) {
  try {
    const tx = db!.transaction(['docs', 'updates'])
    const [row, base] = await Promise.all([
      result<Row | undefined>(tx.objectStore('docs').get(note.id)), note.base === undefined ? 0 : result(tx.objectStore('updates').count(note.base))
    ])
    if (row && (row.seq !== null || row.isNew) || base) return
  } catch { return }
  if (await save(w => rebase(w, note, edit.key!), 'strict')) note.base = edit.key
}
/** Puts the whole text in the place of an edit that has not been confirmed. */
async function rebase(w: Write, note: Note, key: IDBValidKey) {
  const entry = await result<Entry | undefined>(w.updates.get(key))
  if (entry) w.updates.put({ ...entry, data: whole(note) })
}

/** An edit whose rest is nowhere any more. What can be read of it goes to the end of the text, or it could never be sent. */
async function rescue(note: Note) {
  // This window may never have read what IndexedDB still has of it.
  if (!note.loaded) try {
    for (const { data, pending } of await result<Entry[]>(db!.transaction('updates').objectStore('updates').index('doc').getAll(note.id))) if (!pending) apply(note, data)
  } catch {}
  const { doc } = open(note)
  const lost = doc!.store.pendingStructs
  if (!lost) return
  const [first, ...rest] = unsent().filter(e => e.id === note.id && e.key !== undefined).map(e => e.key!)
  doc!.store.pendingStructs = doc!.store.pendingDs = null
  const words = wordsIn(lost)
  if (words) note.text!.insert(note.text!.length, words)
  if (first !== undefined) await save(async w => { for (const key of rest) w.updates.delete(key); await rebase(w, note, first) }, 'strict')
}

const wordsIn = (lost: { update: Uint8Array }) => Y.decodeUpdateV2(lost.update).structs.map(s => s instanceof Y.Item && s.content instanceof Y.ContentString ? s.content.str : '').join('')

function store(note: Note, data: Uint8Array<ArrayBuffer>) {
  const now = notes.get(note.id)
  // Deleted elsewhere a moment ago: the edit wins.
  if (!now) { put(note); namesChanged() }
  // It has come back since then, and the editor will follow in a moment.
  else if (now !== note) { apply(now, data); note = now; void want(now) }
  change(note, { storing: note.storing + 1 })
  note.edited = Date.now()
  textChanged(note)
  sync.onStatus()
  const edit: Edit = { id: note.id, data, at: Date.now(), offline: sync.state !== 'online' }
  storeEdits([edit]).then(ok => ok ? keepBase(note, edit) : undefined).then(() => {
    change(note, { storing: note.storing - 1 })
    outbox.push(edit)
    outboxTimer ||= window.setTimeout(flush, 80)
    sync.onStatus()
    keep()
  })
}

let kept = false
/** Asks the browser not to clear the storage of this page when space runs out. */
function keep() {
  if (!kept) navigator.storage?.persist?.()
  kept = true
}

export function create(path: string): Note {
  const now = Date.now()
  const note = addNote({ id: uuidv7(), path, seq: null, isNew: true, created: now, edited: now })
  change(note, { storing: 1 })
  save(w => { w.docs.put({ ...timesOf(note), id: note.id, path, seq: null, isNew: true }) }, 'strict').then(ok => {
    change(note, { storing: note.storing - 1, unstored: note.unstored || !ok })
    if (sync.state === 'online') send({ t: 'create', id: note.id, path })
    sync.onStatus()
    keep()
  })
  namesChanged()
  sync.onStatus()
  return note
}

/** Takes over edits from other windows. The server will not send them back to us. */
function adopt(entries: Entry[], rows: Row[] = []) {
  for (const row of rows) if (row.isNew && !notes.has(row.id)) addNote({ ...row, seq: null })
  const own = new Set(unsent().map(e => e.key)), unread = new Set<Note>()
  for (const { key, doc, path, data, at, offline } of entries) {
    if (own.has(key)) continue
    const note = notes.get(doc) ?? addNote({ id: doc, path, seq: null, isNew: false })
    note.edited = Math.max(note.edited, at ?? 0)
    apply(note, data)
    if (!note.loaded) unread.add(note)
    outbox.push({ id: doc, data, key, at, offline })
  }
  // Without the rest nothing is shown. The edits are sent all the same.
  for (const note of unread) {
    change(note, hasGaps(note) ? { wanted: true } : { loaded: true })
    if (sync.state === 'online' && note.listed !== null) pull(note.id)
  }
}

/** When this window last looked at the numbers of the rows, and last at all of them. */
let looked = 0, lookedAtAll = -Infinity
/** Looks for what other windows have left behind. */
async function check() {
  if (sync.broken) await mend()
  if (unpacked && sync.lean && performance.now() - triedAt > 10_000) {
    await storePacked()
    if (!unpacked) sync.onPacked()
  }
  // The number of a note begins with the time at which it was made, so the newest are enough. Now and then all: a clock can be set back.
  const all = performance.now() - lookedAtAll > 60_000
  const newest = IDBKeyRange.lowerBound(uuidTime(Math.min(looked, Date.now()) - 60_000))
  const tx = db!.transaction(['docs', 'updates', 'meta'])
  const docs = tx.objectStore('docs'), pending = tx.objectStore('updates').index('pending')
  const rowsOf = async (ids: Iterable<string>) => {
    const strange = new Set([...ids].filter(id => !notes.has(id)))
    if (strange.size > 100) return (await result<Row[]>(docs.getAll())).filter(r => strange.has(r.id))
    return (await Promise.all([...strange].map(id => result<Row | undefined>(docs.get(id))))).filter(r => r !== undefined)
  }
  const [ids, keys, choice] = await Promise.all([
    result(docs.getAllKeys(all ? undefined : newest)), result(pending.getAllKeys(1)),
    result<Choice | undefined>(tx.objectStore('meta').get('choice'))
  ])
  const rows = await rowsOf([...ids as string[], ...strangers.filter(s => typeof s === 'string')])
  looked = Date.now()
  if (all) lookedAtAll = performance.now()
  const own = new Set<IDBValidKey | undefined>(unsent().map(e => e.key))
  const before = strangers
  strangers = [...keys.filter(k => !own.has(k)), ...rows.filter(r => r.isNew && !notes.has(r.id)).map(r => r.id)]
  // Seen twice, their window is closed or has no connection.
  if (sync.state === 'online' && !sync.broken && strangers.some(s => before.includes(s))) {
    const entries = await result<Entry[]>(pending.getAll(1))
    adopt(entries, [...rows, ...await rowsOf(entries.map(e => e.doc))])
    strangers = []
    sendAll()
    namesChanged()
  }
  sync.onStatus()
  sync.onStored(choice)
}

/** How a number made at this time begins. */
const uuidTime = (ms: number) => Math.max(0, ms).toString(16).padStart(12, '0').replace(/^.{8}/, '$&-')
/** `crypto.randomUUID` does not exist without HTTPS, and it makes no version 7. */
function uuidv7() {
  const b = crypto.getRandomValues(new Uint8Array(16))
  new DataView(b.buffer).setBigUint64(0, BigInt(Date.now()) << 16n | BigInt(b[6] << 8 | b[7]))
  b[6] = b[6] & 0x0f | 0x70
  b[8] = b[8] & 0x3f | 0x80
  return uuidText(b)
}
const uuidText = (b: Uint8Array) => Array.from(b, x => x.toString(16).padStart(2, '0')).join('')
  .replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5')
const uuidBytes = (id: string) => id.replaceAll('-', '').match(/../g)!.map(x => parseInt(x, 16))

// --- Connection

let ws: WebSocket | undefined
let starting = false
let retry = 0
let delay = 1000
let deadline = 0
/** The highest number seen on this connection, or on the last one until the next welcome. */
let seen = 0
let counter = 0
/** Pushes without an answer. */
const inflight = new Map<number, { id: string; edits: Edit[]; again: boolean }>()
/** What came of a request. Renaming also says how many links in how many notes it has changed. */
export interface Answer { refused: string; links?: number; notes?: number }
/** Requests without an answer, by their number. */
const answers = new Map<number, (answer: Answer) => void>()
/** Notes to fetch, and those the server was asked for. */
const missing = new Set<string>()
const asked = new Set<string>()
/** Those of them that somebody waits for. */
const urgent = new Set<string>()
/** The beginning of a long message. */
let parts: Uint8Array[] = []

const send = (m: object) => ws?.send(JSON.stringify(m))

/** A message in as many pieces as it needs. */
export function frames(kind: number, id: string, payload: Uint8Array, n: number): Uint8Array<ArrayBuffer>[] {
  const frame = (kind: number, n: number, data: Uint8Array) => {
    const out = new Uint8Array(25 + data.length)
    out[0] = kind
    out.set(uuidBytes(id), 1)
    new DataView(out.buffer).setBigUint64(17, BigInt(n))
    out.set(data, 25)
    return out
  }
  const all = []
  let at = 0
  for (; payload.length - at > PIECE; at += PIECE) all.push(frame(PART, 0, payload.subarray(at, at + PIECE)))
  return [...all, frame(kind, n, payload.subarray(at))]
}
function sendBinary(kind: number, id: string, n: number, payload: Uint8Array) {
  for (const frame of frames(kind, id, payload, n)) ws?.send(frame)
}
/** An edit with the time at which it was written. An old website has not stored that. */
export function edited({ doc, data, at, offline }: Pick<Entry, 'doc' | 'data' | 'at' | 'offline'>): [kind: number, id: string, payload: Uint8Array] {
  if (at === undefined) return [PUSH, doc, data]
  const payload = new Uint8Array(9 + data.length)
  new DataView(payload.buffer).setBigInt64(0, BigInt(at))
  payload[8] = Number(offline)
  payload.set(data, 9)
  return [WRITTEN, doc, payload]
}

function push(id: string, data: Uint8Array[], edits: Edit[], again = false) {
  if (sync.state !== 'online') return void outbox.push(...edits)
  inflight.set(++counter, { id, edits, again })
  sendBinary(PUSH, id, counter, data.length === 1 ? data[0] : merge(data))
}

/** Edits that were written in the same way. */
function pushWritten(id: string, edits: Edit[]) {
  const [{ at, offline }] = edits
  if (at === undefined) return push(id, edits.map(e => e.data), edits)
  inflight.set(++counter, { id, edits, again: false })
  const [kind, , payload] = edited({ doc: id, data: merge(edits.map(e => e.data)), at, offline })
  sendBinary(kind, id, counter, payload)
}

/** Asks for the next notes, the open one first. */
function pull(id?: string) {
  // The line may have broken while something was being stored. The next welcome asks for everything again, but not for what counts as asked for.
  if (sync.state !== 'online') return
  if (id) missing.add(id)
  while (missing.size && asked.size < PULLS) {
    for (const id of urgent) { if (missing.has(id)) break; if (!notes.get(id)?.wanted) urgent.delete(id) }
    const next = missing.has(sync.open) ? sync.open : [...urgent].find(id => missing.has(id)) ?? missing.values().next().value!
    missing.delete(next)
    const note = notes.get(next)
    if (!note || asked.has(next)) continue
    asked.add(next)
    sendBinary(PULL, next, 0, note.text ? Y.encodeStateVector(note.text.doc!) : Y.encodeStateVectorFromUpdate(merge(note.waiting)))
  }
}
function pulled(id: string) {
  if (asked.delete(id)) pull()
}

/** Sends what was typed. It stays in line until its ACK: a connection that breaks puts it back. */
function flush() {
  clearTimeout(outboxTimer)
  outboxTimer = 0
  if (sync.state !== 'online') return
  const items = Map.groupBy(outbox, o => o.id)
  outbox = []
  for (const [id, list] of items) {
    if (notes.get(id)?.refused) { outbox.push(...list); continue }
    // In the order in which they were written, but not together what was written with and without a connection or at another time.
    let from = 0
    for (let i = 1; i <= list.length; i++) {
      if (i < list.length && list[i].offline === list[from].offline && !(list[i].at! - list[i - 1].at! > PAUSE)) continue
      pushWritten(id, list.slice(from, i))
      from = i
    }
  }
}

function sendAll() {
  for (const note of undone.isNew) send({ t: 'create', id: note.id, path: note.path })
  flush()
}

/** Everything typed until now is in IndexedDB: writes happen in their order. */
const allStored = () => save(w => result(w.meta.get('seq')))
/** Starts this window again, with the vault that the address names. */
export async function startAgain() {
  if (db) await allStored()
  location.reload()
}

/** Waits until the server has what was written here. A request on another way than this connection would overtake it. */
export async function allSent(): Promise<boolean> {
  await allStored()
  flush()
  for (let i = 0; i < 200 && sync.state === 'online'; i++) {
    if (!undone.isNew.size && !undone.storing.size && unsent().every(e => notes.get(e.id)?.refused)) return true
    await new Promise(ok => setTimeout(ok, 50))
  }
  return false
}

/** Rename, delete, restore, revert, undo, purge. `refused` is '' or the reason why it did not happen. */
export async function request(t: string, id: string, more: object = {}): Promise<Answer> {
  // What was typed before must arrive before. After a delete it would bring the note back.
  await allStored()
  if (sync.state !== 'online') return { refused: 'offline' }
  flush()
  return new Promise(resolve => {
    const re = ++counter
    answers.set(re, resolve)
    send({ t, id, re, ...more })
    ping()
  })
}

function ping() {
  send({ t: 'ping' })
  expectAnswer()
}
function expectAnswer() {
  if (deadline) return
  const socket = ws!
  deadline = window.setTimeout(() => drop(socket), 10_000)
}

interface Session { vaults?: VaultInfo[] | null; login: boolean; state?: 'setup' | 'out' | 'wipe' | 'in' }
/** The browser does not say why a WebSocket was refused, so this is asked before. Also makes the session last longer. */
async function askSession(): Promise<Session | undefined> {
  try {
    const device = await recall('device').catch(() => undefined)
    const answer = await fetch(`/api/v1/session${device ? `?device=${device}` : ''}`, { signal: AbortSignal.timeout(10_000) })
    if (answer.ok) return await answer.json()
  } catch {}
}

function tryAgain(state: 'offline' | 'signedout' | 'setup') {
  sync.state = state
  sync.onStatus()
  clearTimeout(retry)
  retry = window.setTimeout(connect, delay)
  delay = Math.min(delay * 2, 30_000)
}

/** This browser is signed in now. */
export async function signedIn(device: string) {
  await remember(device, 'device').catch(broken)
  wake()
}

/** Set once this window has nothing more to do with its notes. */
let left = false
function leave() {
  if (left) return
  left = true
  const socket = ws
  ws = undefined
  socket?.close()
  clearTimeout(retry)
  location.replace('/')
}

/** Removes the notes and everything about them from this device and starts again. For a lost device, and after signing out. */
export async function forgetDevice() {
  left = true
  const socket = ws
  ws = undefined
  socket?.close()
  clearTimeout(retry)
  db?.close()
  sync.onStatus = () => {}
  // Nothing stays readable, however long it takes.
  document.body.textContent = 'Die Notizen auf diesem Gerät werden gelöscht …'
  const device = await recall('device').catch(() => undefined)
  try {
    // First, so that other windows find nothing to open when they start again. If it cannot be read, it may still be possible to delete it.
    await openMeta().then(async meta => {
      await result(meta.transaction('meta', 'readwrite', { durability: 'strict' }).objectStore('meta').delete('vault'))
      meta.close()
    }).catch(console.error)
    for (const { name } of await indexedDB.databases()) if (name && /^(vault|files)-/.test(name) && name !== 'vault-meta') await result(indexedDB.deleteDatabase(name))
    // The number of the device goes last: until then it must know what to do.
    await result(indexedDB.deleteDatabase('vault-meta'))
    try { localStorage.clear(); sessionStorage.clear() } catch {}
  } catch (error) {
    // The server is told nothing, so the next start tries again.
    console.error(error)
    document.body.textContent = 'Dieses Gerät ist abgemeldet, aber seine Notizen ließen sich nicht löschen. Bitte lösche in den Einstellungen des Browsers die Daten dieser Website.'
    return
  }
  await fetch('/api/v1/wiped', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ device }) }).catch(() => {})
  location.replace('/')
}

/** While something is shown that is gone after a reload. A connection may bring another vault, and with it a reload. */
let held = false
export function hold(on: boolean) {
  if (held === on) return
  held = on
  if (!on) wake()
}

export const socketTo = (id: string) => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/v1/vaults/${id}/sync`

async function connect() {
  clearTimeout(retry)
  if (ws || starting || left || held || sync.state === 'reset') return
  starting = true
  const session = await askSession()
  if (left || held || !session || session.login && session.state !== 'in') {
    starting = false
    if (left || held) return
    if (session?.state === 'wipe') return forgetDevice()
    if (session) sync.login = true
    return tryAgain(!session ? 'offline' : session.state === 'setup' ? 'setup' : 'signedout')
  }
  sync.login = session.login
  setVaults(session.vaults ?? [])
  const id = sync.vault || named() || sync.vaults[0]?.id
  if (!sync.vaults.some(v => v.id === id)) {
    starting = false
    if (!sync.vaults.length) return tryAgain('offline')
    // The server has another database than before, or a link comes from another server. What was not sent is offered, see `leftovers`.
    history.replaceState(history.state, '', `#${sync.vaults[0].id}/${place().note}`)
    return startAgain()
  }
  let high = seen
  // Before connecting, because another window may raise it before our welcome is handled.
  // If it cannot be read, what this window has seen must do.
  try { if (db) high = Math.max(high, await result<number | undefined>(db.transaction('meta').objectStore('meta').get('seq')) ?? 0) } catch {}
  starting = false
  const socket = ws = new WebSocket(socketTo(id!), 'vault-sync.v1')
  socket.binaryType = 'arraybuffer'
  let known: typeof base
  socket.onopen = () => {
    known = sync.lean ? base : undefined
    send({ t: 'hello', proto: 1, ...sync.lean && { lean: true }, ...known && { run: known.run, since: known.seq, seen: Math.max(high, seen) } })
  }
  socket.onclose = () => drop(socket)
  let queue = Promise.resolve()
  socket.onmessage = e => {
    clearTimeout(deadline)
    deadline = 0
    queue = queue.then(async () => {
      if (ws !== socket) return
      if (typeof e.data !== 'string') return receive(new Uint8Array(e.data))
      const m = JSON.parse(e.data)
      if (m.t === 'welcome') await welcome(m, high, socket, known)
      else await control(m)
    }).catch(error => { console.error(error); drop(socket) })
  }
  expectAnswer()
}

function drop(socket: WebSocket) {
  if (ws !== socket) return
  ws = undefined
  socket.close()
  clearTimeout(deadline)
  deadline = 0
  outbox = unsent()
  inflight.clear()
  missing.clear()
  asked.clear()
  parts = []
  for (const resolve of answers.values()) resolve({ refused: 'lost' })
  answers.clear()
  // Who waits for a text has to say that it does not come.
  if (sync.lean) namesChanged(false)
  if (sync.state !== 'reset') tryAgain('offline')
}

function wake() {
  delay = 1000
  if (sync.state === 'online') ping()
  else connect()
}

/** What follows `attachments` is missing from an older server. */
interface Welcome {
  vault: string; user?: string; seq: number; docs: Listed[]; problems: string[]; files: FileInfo[] | null; attachments: string
  run?: string; partial?: boolean; gone?: string[]; size?: { notes: number; bytes: number }; lean?: boolean
}
/** `known` is what this window has said that it knows. */
async function welcome(m: Welcome, high: number, socket: WebSocket, known: typeof base) {
  const own = m.user ? `${m.vault}-${m.user}` : m.vault
  // Another user has signed in.
  if (vault && own !== vault) {
    await remember(own)
    drop(socket)
    return startAgain()
  }
  if (!vault) {
    await remember(own).catch(broken)
    await load(own).catch(broken)
    high = 0
  }
  if (m.seq < high) {
    sync.state = 'reset'
    drop(socket)
    return sync.onStatus()
  }
  seen = m.seq
  sync.size = m.size
  // One that knows about it but cannot do it right now, for example because the index is broken, takes nothing away. All notes at once would.
  sync.canLean = m.lean === true || m.size !== undefined && sync.lean
  const before = sync.lean
  if (sync.wantsLean() !== before) turn(!before)
  const listed = new Set(m.docs.map(d => d.id))
  let compared = false
  /** Brings the memory in line with the list. Returns what has to be done in IndexedDB. */
  const compare = (rows: Row[], entries: Entry[]) => {
    compared = true
    const stored = new Map(rows.map(r => [r.id, r]))
    const changed: Row[] = []
    for (const { id, path, seq, created, edited } of m.docs) {
      const row = stored.get(id)
      const note = notes.get(id) ?? addNote({ id, path, seq: null, isNew: false })
      move(note, path)
      note.listed = seq
      change(note, { isNew: false, complete: note.seq === seq })
      note.created = created
      note.edited = edited
      if (!row && packed) continue
      if (row?.path !== path || row.isNew || row.created !== created || row.edited !== edited) changed.push({ id, path, seq: row?.seq ?? null, isNew: false, created, edited })
    }
    adopt(entries, rows)
    const unconfirmed = unsent()
    const edited = new Set(unconfirmed.map(e => e.id))
    for (const { id, at } of unconfirmed) { const note = notes.get(id); if (note) note.edited = Math.max(note.edited, at ?? 0) }
    const gone: string[] = []
    if (m.partial) for (const note of notes.values()) {
      const complete = note.seq !== null && note.seq === note.listed
      if (note.complete !== complete && !note.isNew) change(note, { complete })
    }
    // One that is not listed either before or now has been deleted for longer, and was kept because of edits.
    const candidates = m.partial ? [...m.gone ?? [], ...[...notes.values()].filter(note => note.listed === null).map(note => note.id)] : [...notes.keys(), ...stored.keys()]
    for (const id of new Set(candidates)) {
      const note = notes.get(id)
      if (listed.has(id) || note?.isNew) continue
      if (note) { note.listed = null; change(note, { complete: false }) }
      if (edited.has(id) || note?.storing) continue
      // A higher number means that another window already knows more than this welcome.
      if ((stored.get(id)?.seq ?? 0) <= m.seq) gone.push(id)
      if (note) remove(note)
    }
    if (m.run) base = { run: m.run, seq: m.seq }
    return { changed, gone }
  }
  const ok = await save(async w => {
    const { changed, gone } = compare(...await Promise.all([
      result<Row[]>(w.docs.getAll()), result<Entry[]>(w.updates.index('pending').getAll(1))
    ]))
    for (const row of changed) w.docs.put(row)
    await forget(w, gone)
    if (packed) await packWelcome(w, m, known)
    await seeSeq(w, m.seq)
  })
  if (!compared) compare([], [])
  if (packed && !ok) unpacked = true
  if (before && !sync.lean) void storeAgain(notes.values())
  if (ws !== socket) return
  sync.state = 'online'
  sync.problems = m.problems
  delay = 1000
  sendAll()
  pullAll()
  namesChanged()
  sync.onFiles({ all: m.files !== null, set: m.files ?? [], gone: [], folder: m.attachments })
  sync.onWelcome()
  sync.onStatus()
}

async function forget(w: Write, ids: string[]) {
  for (const id of ids) {
    w.docs.delete(id)
    for (const key of await result(w.updates.index('doc').getAllKeys(id))) w.updates.delete(key)
  }
  if (packed) for (const kind of ['list', 'facts'] as const) await repack(w.meta, kind, ids.map(id => [id, undefined]))
}

async function seeSeq(w: Write, seq: number) {
  seen = Math.max(seen, seq)
  if (seq > (await result<number | undefined>(w.meta.get('seq')) ?? 0)) w.meta.put(seq, 'seq')
}

/** Only if IndexedDB has everything this window had before. Otherwise the number would promise too much. */
async function raise(w: Write, id: string, before: number | null, seq: number) {
  const row = await result<Row | undefined>(w.docs.get(id))
  if (row && row.seq !== null && before !== null && row.seq >= before) w.docs.put({ ...row, edited: notes.get(id)?.edited ?? row.edited, seq: Math.max(row.seq, seq) })
  await seeSeq(w, seq)
}

async function control(m: any) {
  const note = notes.get(m.id)
  if (m.t === 'doc') {
    const now = note ?? addNote({ id: m.id, path: m.path, seq: null, isNew: false })
    now.listed = m.seq
    move(now, m.path)
    change(now, { isNew: false })
    now.created = m.created
    now.edited = Math.max(m.edited, ...unsent().filter(e => e.id === m.id).map(e => e.at ?? 0))
    await save(async w => {
      const row = await result<Row | undefined>(w.docs.get(m.id))
      if (row || !packed) w.docs.put({ ...timesOf(now), id: m.id, path: m.path, seq: row?.seq ?? null, isNew: false })
      if (packed) await repack<ListEntry>(w.meta, 'list', [[m.id, entryOf(now)]])
      await seeSeq(w, m.seq)
    })
    if (!now.complete && needed(now)) pull(m.id)
    namesChanged()
  } else if (m.t === 'gone') {
    pulled(m.id)
    if (m.seq) seen = Math.max(seen, m.seq)
    // Or it would be stored again after it was removed.
    if (note) arrived.delete(note)
    if (note) { note.listed = null; change(note, { complete: false, isNew: false }) }
    let pending: Entry[] = []
    await save(async w => {
      const row = await result<Row | undefined>(w.docs.get(m.id))
      pending = (await result<Entry[]>(w.updates.index('doc').getAll(m.id))).filter(e => e.pending)
      // A higher number means that another window already saw it come back.
      if (!pending.length && (row?.seq ?? 0) <= seen) await forget(w, [m.id])
      else if (row?.isNew) w.docs.put({ ...row, isNew: false })
      if (m.seq) await seeSeq(w, m.seq)
    })
    // Another window may have typed in it. The server answers with `gone` again if it knows that already.
    if (!sync.broken) adopt(pending)
    const left = notes.get(m.id)
    if (left && !note?.storing && !unsent().some(e => e.id === m.id)) remove(left)
    flush()
    namesChanged()
  } else if (m.t === 'refused') {
    if (m.op === 'pull') pulled(m.id)
    else if (m.op === 'push' && note && m.reason !== 'unknown') change(note, { refused: true })
    else if (m.op === 'push' && note) {
      change(note, { isNew: true, complete: false })
      note.seq = null
      await save(w => { w.docs.put({ ...timesOf(note), id: note.id, path: note.path, seq: null, isNew: true }) })
      // The server answers in order, so this is about the oldest one.
      const [number, { edits }] = [...inflight].find(([, p]) => p.id === note.id)!
      inflight.delete(number)
      await rescue(note)
      change(note, { loaded: true, wanted: false })
      send({ t: 'create', id: note.id, path: note.path })
      push(note.id, [whole(note)], edits)
    }
  } else if (m.t === 'problems') sync.problems = m.list
  else if (m.t === 'files') sync.onFiles(m)
  else if (m.t === 'signin') sync.onSignin(m.name)
  else if (m.t === 'vaults') setVaults(m.list)
  else if (m.t === 'facts') sync.onFacts(m)
  answers.get(m.re)?.({ refused: m.t === 'refused' ? m.reason : '', links: m.links, notes: m.notes })
  answers.delete(m.re)
  sync.onStatus()
}

let statusTimer = 0
/** While many notes arrive, nobody can read what is said after each of them. */
function statusSoon() {
  statusTimer ||= window.setTimeout(() => { statusTimer = 0; sync.onStatus() }, 100)
}

async function receive(frame: Uint8Array<ArrayBuffer>) {
  const kind = frame[0]
  parts.push(frame.subarray(25))
  if (kind === PART) return
  const data = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0))
  let at = 0
  for (const part of parts) { data.set(part, at); at += part.length }
  parts = []
  const id = uuidText(frame.subarray(1, 17))
  const number = Number(new DataView(frame.buffer).getBigUint64(17))
  const note = notes.get(id)
  const before = note?.seq ?? null
  // What an edit in line was missing may come with this.
  if ((kind === UPDATE || kind === DIFF) && outbox.some(e => e.id === id)) outboxTimer ||= window.setTimeout(flush, 80)
  if (note && note.listed !== null) note.listed = Math.max(note.listed, kind === ACK ? Number(new DataView(data.buffer).getBigUint64(0)) : kind === RESYNC ? 0 : number)
  if (kind === UPDATE) {
    seen = Math.max(seen, number)
    // Nobody fetches it, but a base may show when it was changed.
    if (note && !needed(note)) note.edited = Date.now()
    if (!note?.complete) return
    note.edited = Date.now()
    apply(note, data)
    note.seq = number
    if (!await save(async w => {
      if (await result(w.docs.count(id))) w.updates.add({ doc: id, data, pending: 0 })
      await raise(w, id, before, number)
    })) change(note, { unstored: true })
  } else if (kind === DIFF) {
    seen = Math.max(seen, number)
    pulled(id)
    if (!note) return
    apply(note, data)
    note.seq = Math.max(before ?? 0, number)
    const first = !note.loaded
    change(note, { complete: true, loaded: true, wanted: false })
    if (first) namesChanged(false)
    arrived.add(note)
    storing ??= storeArrived()
    // The status says that everything is there only once it is stored.
    if (arrived.size > 100 || !undone.incomplete.size) await storing
    if (undone.incomplete.size) statusSoon()
    else sync.onStatus()
  } else if (kind === ACK) {
    const seq = Number(new DataView(data.buffer).getBigUint64(0))
    const edits = inflight.get(number)?.edits ?? []
    inflight.delete(number)
    // IndexedDB lacks one of these edits. The answer to a PULL stores the whole note.
    if (note && edits.some(e => e.key === undefined)) { change(note, { complete: false }); pull(id) }
    if (note?.complete) note.seq = Math.max(before ?? 0, seq)
    let off = false
    const ok = await save(async w => {
      off = !await result(w.docs.count(id))
      for (const { key } of edits) {
        const entry = key !== undefined && await result<Entry | undefined>(w.updates.get(key))
        if (entry) w.updates.put({ ...entry, pending: 0 })
      }
      if (note?.complete) await raise(w, id, before, seq)
      else await seeSeq(w, seq)
    })
    if (!ok && note) change(note, { unstored: true })
    // Another window has taken the rest of it off the device before this was written.
    else if (off && packed && note?.complete && notes.get(id) === note) { arrived.add(note); storing ??= storeArrived() }
    sync.onStatus()
  } else if (kind === RESYNC) {
    const p = inflight.get(number)
    if (!note || !p) return
    inflight.delete(number)
    // Asked twice, we do not have it either: another window could not store it. It has to bring it itself.
    if (p.again) outbox.push(...p.edits)
    else push(id, [Y.encodeStateAsUpdate(open(note).doc!, data)], p.edits, true)
  }
}

// --- Start

export async function start() {
  addEventListener('online', wake)
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') wake() })
  setInterval(() => { if (sync.state === 'online') ping() }, 20_000)
  // Other windows change the same IndexedDB. If it cannot be read now, then in two seconds.
  setInterval(() => { if (vault && !left) (db ? check() : reopen()).catch(() => {}) }, 2000)
  addEventListener('beforeunload', e => {
    if (left) return
    if (unsent().some(edit => edit.key === undefined) || undone.storing.size) e.preventDefault()
  })
  try {
    sync.vaults = await recall<VaultInfo[]>('vaults') ?? []
    const last = await recall('vault')
    const wanted = named() ?? last?.slice(0, 36)
    const own = `${wanted}${last?.slice(36) ?? ''}`
    // One that was never open here is not shown as an empty one, but once it has come.
    if (last && (own === last || (await indexedDB.databases()).some(d => d.name === `vault-${own}`))) {
      if (own !== last) await remember(own)
      await load(own)
    }
  } catch (error) { broken(error) }
  await connect()
}

/**
 * Whether a database belongs to a vault of this server: then its edits are not left over, `others.ts` sends them. What was written before this
 * server asked anybody to sign in belongs to no user, and nothing sends it any more.
 */
export function belongs(database: string) {
  const [, id, user] = /^(?:vault|files)-(.{36})(.*)$/.exec(database) ?? []
  return (id === sync.vault || sync.vaults.some(v => v.id === id)) && Boolean(user || !userPart())
}

/** Edits that never reached a server which has been replaced since then. Those of another user of this server are only counted, never shown. */
export async function leftovers(everybody = false) {
  const found: { db: string; notes: { path: string; text: string }[] }[] = []
  for (const { name } of await indexedDB.databases()) {
    if (!vault || !name?.startsWith('vault-') || name === 'vault-meta' || name === `vault-${vault}`) continue
    if (!everybody && belongs(name)) continue
    const old = await openVault(name.slice(6))
    const tx = old.transaction(['docs', 'updates'])
    const [rows, entries] = await Promise.all([
      result<Row[]>(tx.objectStore('docs').getAll()), result<Entry[]>(tx.objectStore('updates').getAll())
    ])
    old.close()
    const pending = Map.groupBy(entries.filter(e => e.pending), e => e.doc)
    if (!pending.size) continue
    found.push({
      db: name,
      notes: [...pending].map(([id, [first]]) => {
        const doc = new Y.Doc()
        for (const e of entries) if (e.doc === id) Y.applyUpdate(doc, e.data)
        const lost = doc.store.pendingStructs
        return { path: rows.find(r => r.id === id)?.path ?? first.path, text: doc.getText('md').toString() + (lost ? wordsIn(lost) : '') }
      })
    })
  }
  return found
}
