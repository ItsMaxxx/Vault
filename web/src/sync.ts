import * as Y from 'yjs'

// Rules: docs/speichern-und-abgleich.md, "Gerät" and "Abgleich".

export interface Note {
  id: string
  path: string
  /** What this window has in memory. Other windows may have stored something newer. */
  seq: number | null
  /** The server has not confirmed it yet. */
  isNew: boolean
  /** The content is known, even if it is empty. */
  loaded: boolean
  /** On this connection nothing is missing. */
  complete: boolean
  tooLarge: boolean
  /** Edits on their way into IndexedDB. */
  storing: number
  /** Updates kept until someone needs the text. */
  waiting: Uint8Array<ArrayBuffer>[]
  text?: Y.Text
}
interface Row { id: string; path: string; seq: number | null; isNew: boolean }
interface Entry { key: number; doc: string; data: Uint8Array<ArrayBuffer>; pending: 0 | 1 }
interface Listed { id: string; path: string; seq: number }

const PULL = 1, PUSH = 2, DIFF = 17, ACK = 18, UPDATE = 19, RESYNC = 20
const SERVER = 'server'

export const notes = new Map<string, Note>()
/** Called after notes appeared, changed their path, got their first content or disappeared. */
export const onNames = new Set<() => void>()
export const sync = {
  state: 'connecting' as 'connecting' | 'online' | 'offline' | 'reset',
  /** Edits in IndexedDB that the server has not confirmed. */
  pending: 0,
  problems: [] as string[],
  /** IndexedDB refused to store something. */
  broken: false,
  onStatus: () => {}
}

let vault: string | undefined
let db: IDBDatabase | undefined
export const ready = () => db !== undefined

let namesTimer = 0
function namesChanged() {
  namesTimer ||= window.setTimeout(() => { namesTimer = 0; for (const f of onNames) f() }, 30)
}

// --- Memory

function addNote(row: Row, loaded = row.isNew || row.seq !== null): Note {
  const note: Note = { ...row, loaded, complete: false, tooLarge: false, storing: 0, waiting: [] }
  notes.set(note.id, note)
  return note
}

function apply(note: Note, data: Uint8Array<ArrayBuffer>) {
  if (note.text) Y.applyUpdate(note.text.doc!, data, SERVER)
  else note.waiting.push(data)
}

export function textOf(note: Note): Y.Text {
  if (!note.text) {
    const doc = new Y.Doc()
    for (const data of note.waiting) Y.applyUpdate(doc, data, SERVER)
    note.waiting = []
    note.text = doc.getText('md')
    doc.on('update', (data: Uint8Array, origin: unknown) => { if (origin !== SERVER) store(note, data as Uint8Array<ArrayBuffer>) })
  }
  return note.text
}

const merge = (list: Uint8Array[]) => Y.mergeUpdates(list) as Uint8Array<ArrayBuffer>
const whole = (note: Note) => note.text ? Y.encodeStateAsUpdate(note.text.doc!) as Uint8Array<ArrayBuffer> : merge(note.waiting)

// --- IndexedDB

const result = <T>(r: IDBRequest<T>) => new Promise<T>((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error) })
const done = (tx: IDBTransaction) => new Promise<void>((ok, no) => { tx.addEventListener('complete', () => ok()); tx.addEventListener('abort', () => no(tx.error)) })

function openDb(name: string, create: (db: IDBDatabase) => void): Promise<IDBDatabase> {
  const r = indexedDB.open(name, 1)
  r.onupgradeneeded = () => create(r.result)
  return result(r)
}
const openVault = (id: string) => openDb(`vault-${id}`, db => {
  db.createObjectStore('docs', { keyPath: 'id' })
  const updates = db.createObjectStore('updates', { keyPath: 'key', autoIncrement: true })
  updates.createIndex('doc', 'doc')
  updates.createIndex('pending', 'pending')
  db.createObjectStore('meta')
})
const openMeta = () => openDb('vault-meta', db => db.createObjectStore('meta'))

/** All writes use the same stores, so they happen in the order in which they were begun. */
function write(durability: IDBTransactionDurability = 'default') {
  const tx = db!.transaction(['docs', 'updates', 'meta'], 'readwrite', { durability })
  tx.addEventListener('abort', broken)
  return { tx, docs: tx.objectStore('docs'), updates: tx.objectStore('updates'), meta: tx.objectStore('meta') }
}
type Write = ReturnType<typeof write>

function broken() {
  sync.broken = true
  sync.onStatus()
}

async function load(id: string) {
  db = await openVault(id)
  vault = id
  const tx = db.transaction(['docs', 'updates'])
  const [rows, entries] = await Promise.all([
    result<Row[]>(tx.objectStore('docs').getAll()), result<Entry[]>(tx.objectStore('updates').getAll())
  ])
  for (const row of rows) addNote(row)
  const settled = new Map<string, number>()
  for (const e of entries) {
    const note = notes.get(e.doc)
    if (!note) continue
    note.waiting.push(e.data)
    note.loaded = true
    if (!e.pending) settled.set(e.doc, (settled.get(e.doc) ?? 0) + 1)
  }
  for (const [doc, n] of settled) if (n > 50) compact(write(), doc).catch(broken)
  namesChanged()
  await recount()
}

/** Replaces the confirmed entries of a note by one. Entries without confirmation stay as they are. */
async function compact(w: Write, doc: string, more: Uint8Array[] = []) {
  const old = (await result<Entry[]>(w.updates.index('doc').getAll(doc))).filter(e => !e.pending)
  for (const e of old) w.updates.delete(e.key)
  w.updates.add({ doc, data: merge([...old.map(e => e.data), ...more]), pending: 0 })
}

async function recount() {
  sync.pending = await result(db!.transaction('updates').objectStore('updates').index('pending').count(1))
  sync.onStatus()
}

// --- Own changes

let outbox: { note: Note; data: Uint8Array<ArrayBuffer>; key?: number }[] = []
let outboxTimer = 0

function store(note: Note, data: Uint8Array<ArrayBuffer>) {
  // Deleted elsewhere a moment ago: the edit wins.
  if (!notes.has(note.id)) { notes.set(note.id, note); namesChanged() }
  const queue = (key?: number) => {
    outbox.push({ note, data, key })
    outboxTimer ||= window.setTimeout(flush, 80)
  }
  note.storing++
  sync.onStatus()
  try {
    const { tx, docs, updates } = write('strict')
    const row = docs.get(note.id)
    row.onsuccess = () => { if (!row.result) docs.put({ id: note.id, path: note.path, seq: null, isNew: note.isNew }) }
    const added = updates.add({ doc: note.id, data, pending: 1 })
    tx.oncomplete = async () => { queue(added.result as number); await recount(); note.storing--; sync.onStatus() }
    // The server can still save what this device cannot.
    tx.onabort = () => queue()
  } catch {
    broken()
    queue()
  }
}

export function create(path: string): Note {
  const note = addNote({ id: uuidv7(), path, seq: null, isNew: true })
  note.storing++
  const { tx, docs } = write('strict')
  docs.put({ id: note.id, path, seq: null, isNew: true })
  tx.oncomplete = () => {
    note.storing--
    if (sync.state === 'online') send({ t: 'create', id: note.id, path })
    sync.onStatus()
  }
  namesChanged()
  sync.onStatus()
  return note
}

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
/** The highest number seen on this connection. */
let seen = 0
let counter = 0
/** Pushes without an answer, with the entries they cover. */
const inflight = new Map<number, { id: string; keys: number[]; again: boolean }>()
const answers = new Map<string, (reason: string) => void>()

const send = (m: object) => ws?.send(JSON.stringify(m))

function sendBinary(kind: number, id: string, n: number, payload: Uint8Array) {
  const out = new Uint8Array(25 + payload.length)
  out[0] = kind
  out.set(uuidBytes(id), 1)
  new DataView(out.buffer).setBigUint64(17, BigInt(n))
  out.set(payload, 25)
  ws?.send(out)
}

function push(note: Note, data: Uint8Array[], keys: number[], again = false) {
  if (note.tooLarge) return
  inflight.set(++counter, { id: note.id, keys, again })
  sendBinary(PUSH, note.id, counter, data.length === 1 ? data[0] : merge(data))
}

const pull = (note: Note) => sendBinary(PULL, note.id, 0,
  note.text ? Y.encodeStateVector(note.text.doc!) : Y.encodeStateVectorFromUpdate(merge(note.waiting)))

/** Sends what was typed. Without a connection it stays: after `welcome` everything unconfirmed is sent anyway. */
function flush() {
  clearTimeout(outboxTimer)
  outboxTimer = 0
  if (sync.state !== 'online') return
  const items = Map.groupBy(outbox, o => o.note)
  outbox = []
  for (const [note, list] of items) push(note, list.map(o => o.data), list.flatMap(o => o.key ?? []))
}

/** Rename, delete, restore, revert. Resolves to '' or to the reason why it did not happen. */
export async function request(t: string, id: string, more: object = {}): Promise<string> {
  if (sync.state !== 'online') return 'offline'
  // What was typed before must arrive before. After a delete it would bring the note back.
  await result(write().meta.count())
  flush()
  return new Promise(resolve => {
    answers.set(id, resolve)
    send({ t, id, ...more })
    ping()
  })
}
function answer(id: string, reason: string) {
  answers.get(id)?.(reason)
  answers.delete(id)
}

function ping() {
  send({ t: 'ping' })
  expectAnswer()
}
function expectAnswer() {
  if (deadline) return
  const socket = ws!
  const unsent = socket.bufferedAmount
  deadline = window.setTimeout(() => {
    deadline = 0
    // A large note on a slow line is still being uploaded.
    if (socket.bufferedAmount < unsent) expectAnswer()
    else drop(socket)
  }, 10_000)
}

async function connect() {
  clearTimeout(retry)
  if (ws || starting || sync.state === 'reset') return
  starting = true
  // Before connecting, because another window may raise it before our welcome is handled.
  const high = db ? await result<number | undefined>(db.transaction('meta').objectStore('meta').get('seq')).finally(() => { starting = false }) ?? 0 : 0
  starting = false
  const socket = ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/v1/sync`, 'vault-sync.v1')
  socket.binaryType = 'arraybuffer'
  socket.onopen = () => send({ t: 'hello', proto: 1 })
  socket.onclose = () => drop(socket)
  let queue = Promise.resolve()
  socket.onmessage = e => {
    clearTimeout(deadline)
    deadline = 0
    queue = queue.then(async () => {
      if (ws !== socket) return
      if (typeof e.data !== 'string') return receive(new Uint8Array(e.data))
      const m = JSON.parse(e.data)
      if (m.t === 'welcome') await welcome(m, high, socket)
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
  inflight.clear()
  for (const id of [...answers.keys()]) answer(id, 'offline')
  if (sync.state === 'reset') return
  sync.state = 'offline'
  sync.onStatus()
  clearTimeout(retry)
  retry = window.setTimeout(connect, delay)
  delay = Math.min(delay * 2, 30_000)
}

function wake() {
  delay = 1000
  if (sync.state === 'online') ping()
  else connect()
}

async function welcome(m: { vault: string; seq: number; docs: Listed[]; problems: string[] }, high: number, socket: WebSocket) {
  if (m.vault !== vault) {
    const meta = await openMeta()
    await result(meta.transaction('meta', 'readwrite', { durability: 'strict' }).objectStore('meta').put(m.vault, 'vault'))
    if (vault) {
      await result(write().meta.count())
      drop(socket)
      return location.reload()
    }
    await load(m.vault)
    high = 0
  }
  if (m.seq < high) {
    sync.state = 'reset'
    drop(socket)
    return sync.onStatus()
  }
  seen = m.seq
  // Everything else in it is in IndexedDB and is read below.
  outbox = outbox.filter(o => o.key === undefined)
  const w = write()
  const [rows, entries] = await Promise.all([
    result<Row[]>(w.docs.getAll()), result<Entry[]>(w.updates.index('pending').getAll(1))
  ])
  const stored = new Map(rows.map(r => [r.id, r]))
  const pending = Map.groupBy(entries, e => e.doc)
  const listed = new Set(m.docs.map(d => d.id))
  for (const { id, path, seq } of m.docs) {
    const row = stored.get(id)
    const note = notes.get(id) ?? addNote({ id, path, seq: null, isNew: false })
    note.path = path
    note.isNew = false
    note.complete = note.seq === seq
    if (row?.path !== path || row.isNew) w.docs.put({ id, path, seq: row?.seq ?? null, isNew: false })
  }
  for (const row of rows) {
    if (!listed.has(row.id) && !notes.has(row.id) && (row.isNew || pending.has(row.id))) addNote({ ...row, seq: null })
  }
  // Another window may have typed these. The server will not send them back to us, so take them in now.
  for (const [id, list] of pending) {
    const note = notes.get(id)
    if (note) for (const e of list) { apply(note, e.data); note.loaded = true }
  }
  for (const id of new Set([...notes.keys(), ...stored.keys()])) {
    const note = notes.get(id)
    if (listed.has(id) || note?.isNew) continue
    if (note) note.complete = false
    if (pending.has(id) || note?.storing) continue
    // A higher number means that another window already knows more than this welcome.
    if ((stored.get(id)?.seq ?? 0) <= m.seq) await forget(w, id)
    notes.delete(id)
  }
  await seeSeq(w, m.seq)
  await done(w.tx)
  if (ws !== socket) return
  sync.state = 'online'
  sync.problems = m.problems
  delay = 1000
  for (const note of notes.values()) if (note.isNew) send({ t: 'create', id: note.id, path: note.path })
  for (const [id, list] of pending) {
    const note = notes.get(id)
    if (note) push(note, list.map(e => e.data), list.map(e => e.key))
  }
  flush()
  for (const id of listed) if (!notes.get(id)!.complete) pull(notes.get(id)!)
  namesChanged()
  await recount()
}

async function forget(w: Write, id: string) {
  w.docs.delete(id)
  for (const key of await result(w.updates.index('doc').getAllKeys(id))) w.updates.delete(key)
}

async function seeSeq(w: Write, seq: number) {
  seen = Math.max(seen, seq)
  if (seq > (await result<number | undefined>(w.meta.get('seq')) ?? 0)) w.meta.put(seq, 'seq')
}

/** Only if IndexedDB has everything this window had before. Otherwise the number would promise too much. */
async function raise(w: Write, id: string, before: number | null, seq: number) {
  const row = await result<Row | undefined>(w.docs.get(id))
  if (row && row.seq !== null && before !== null && row.seq >= before) w.docs.put({ ...row, seq: Math.max(row.seq, seq) })
  await seeSeq(w, seq)
}

async function control(m: any) {
  const note = notes.get(m.id)
  if (m.t === 'doc') {
    const now = note ?? addNote({ id: m.id, path: m.path, seq: null, isNew: false })
    now.path = m.path
    now.isNew = false
    const w = write()
    const row = await result<Row | undefined>(w.docs.get(m.id))
    w.docs.put({ id: m.id, path: m.path, seq: row?.seq ?? null, isNew: false })
    await seeSeq(w, m.seq)
    if (!now.complete) pull(now)
    namesChanged()
    answer(m.id, '')
  } else if (m.t === 'gone') {
    if (note) note.complete = note.isNew = false
    const w = write()
    const row = await result<Row | undefined>(w.docs.get(m.id))
    const entries = await result<Entry[]>(w.updates.index('doc').getAll(m.id))
    const pending = entries.some(e => e.pending)
    // A higher number means that another window already saw it come back.
    if (!pending && (row?.seq ?? 0) <= seen) await forget(w, m.id)
    else if (row?.isNew) w.docs.put({ ...row, isNew: false })
    await done(w.tx)
    if (!pending && !note?.storing) notes.delete(m.id)
    namesChanged()
    answer(m.id, '')
  } else if (m.t === 'refused') {
    if (m.op !== 'push') answer(m.id, m.reason)
    else if (note && m.reason === 'too_large') note.tooLarge = true
    else if (note && m.reason === 'unknown') {
      const w = write()
      w.docs.put({ id: note.id, path: note.path, seq: null, isNew: note.isNew = true })
      const entries = (await result<Entry[]>(w.updates.index('doc').getAll(note.id))).filter(e => e.pending)
      for (const e of entries) apply(note, e.data)
      note.seq = null
      note.complete = false
      send({ t: 'create', id: note.id, path: note.path })
      push(note, [whole(note)], entries.map(e => e.key))
    }
  } else if (m.t === 'problems') sync.problems = m.list
  sync.onStatus()
}

async function receive(frame: Uint8Array<ArrayBuffer>) {
  const kind = frame[0]
  const id = uuidText(frame.subarray(1, 17))
  const number = Number(new DataView(frame.buffer).getBigUint64(17))
  const data = frame.slice(25)
  const note = notes.get(id)
  const before = note?.seq ?? null
  if (kind === UPDATE) {
    seen = Math.max(seen, number)
    if (!note?.complete) return
    apply(note, data)
    note.seq = number
    const w = write()
    if (await result(w.docs.count(id))) w.updates.add({ doc: id, data, pending: 0 })
    await raise(w, id, before, number)
    answer(id, '')
  } else if (kind === DIFF) {
    seen = Math.max(seen, number)
    if (!note) return
    apply(note, data)
    note.seq = Math.max(before ?? 0, number)
    note.complete = true
    if (!note.loaded) { note.loaded = true; namesChanged() }
    const w = write()
    const row = await result<Row | undefined>(w.docs.get(id))
    w.docs.put({ id, path: note.path, isNew: false, seq: Math.max(row?.seq ?? 0, number) })
    await compact(w, id, [whole(note)])
    await seeSeq(w, number)
    sync.onStatus()
  } else if (kind === ACK) {
    const seq = Number(new DataView(data.buffer).getBigUint64(0))
    const keys = inflight.get(number)?.keys ?? []
    inflight.delete(number)
    const w = write()
    for (const key of keys) {
      const entry = await result<Entry | undefined>(w.updates.get(key))
      if (entry) w.updates.put({ ...entry, pending: 0 })
    }
    if (note?.complete) {
      note.seq = Math.max(before ?? 0, seq)
      await raise(w, id, before, seq)
    } else await seeSeq(w, seq)
    await done(w.tx)
    await recount()
  } else if (kind === RESYNC) {
    const p = inflight.get(number)
    inflight.delete(number)
    // Asked twice, we do not have it either. It stays unconfirmed, and the status says so.
    if (note && p && !p.again) push(note, [Y.encodeStateAsUpdate(textOf(note).doc!, data)], p.keys, true)
  }
}

// --- Start

export async function start() {
  addEventListener('online', wake)
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') wake() })
  setInterval(() => { if (sync.state === 'online') ping() }, 20_000)
  // Other windows change the same IndexedDB.
  setInterval(() => { if (db) recount().catch(broken) }, 2000)
  const meta = await openMeta()
  const last = await result<string | undefined>(meta.transaction('meta').objectStore('meta').get('vault'))
  if (last) await load(last)
  await connect()
}

/** Edits that never reached a server which has been replaced since then. */
export async function leftovers() {
  const found: { db: string; notes: { path: string; text: string }[] }[] = []
  for (const { name } of await indexedDB.databases()) {
    if (!vault || !name?.startsWith('vault-') || name === 'vault-meta' || name === `vault-${vault}`) continue
    const old = await openVault(name.slice(6))
    const tx = old.transaction(['docs', 'updates'])
    const [rows, entries] = await Promise.all([
      result<Row[]>(tx.objectStore('docs').getAll()), result<Entry[]>(tx.objectStore('updates').getAll())
    ])
    old.close()
    const unsent = new Set(entries.filter(e => e.pending).map(e => e.doc))
    if (!unsent.size) continue
    found.push({
      db: name,
      notes: rows.filter(r => unsent.has(r.id)).map(r => {
        const doc = new Y.Doc()
        for (const e of entries) if (e.doc === r.id) Y.applyUpdate(doc, e.data)
        return { path: r.path, text: doc.getText('md').toString() }
      })
    })
  }
  return found
}
