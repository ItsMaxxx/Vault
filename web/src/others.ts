import { waitingIn } from './files'
import { done, edited, Entry, frames, KIND, openVault, result, Row, socketTo, sync, userPart } from './sync'

// This window shows one vault. What was written in another one without a connection must not wait until somebody opens that one again.
// Rules: docs/speichern-und-abgleich.md, "Mehrere Vaults".

export interface Unsent { notes: number; files: number }
/** What this device still has for the other vaults, by their number. */
export let elsewhere = new Map<string, Unsent>()
export const unsentElsewhere = () => [...elsewhere.values()].reduce((sum, u) => sum + u.notes + u.files, 0)

/** Whether this device has a copy of it. */
export async function onDevice(id: string) {
  return (await indexedDB.databases()).some(d => d.name === `vault-${id}${userPart()}`)
}

/** What the server did not take. It is shown when the vault is opened. */
const stuck = new Set<string>()
let looking = false
/** Looks what there is, and sends notes that have been there for a while: a window of that vault would have sent them already. */
export async function lookElsewhere() {
  if (looking || !sync.vault) return
  looking = true
  try {
    const now = new Map<string, Unsent>()
    for (const { id } of sync.vaults) {
      if (id === sync.vault || !await onDevice(id)) continue
      const db = await openVault(id + userPart())
      try {
        const count = async () => {
          const tx = db.transaction(['docs', 'updates'])
          const [rows, keys] = await Promise.all([
            result<Row[]>(tx.objectStore('docs').getAll()), result(tx.objectStore('updates').index('pending').getAllKeys(1))
          ])
          return [...rows.filter(r => r.isNew).map(r => r.id), ...keys.map(k => `${id} ${k}`)]
        }
        let waiting = await count()
        if (elsewhere.get(id)?.notes && sync.state === 'online' && waiting.some(w => !stuck.has(w))) {
          if (await deliver(id, db)) for (const left of await count()) stuck.add(left)
          waiting = await count()
        }
        const files = await waitingIn(id + userPart())
        if (waiting.length || files) now.set(id, { notes: waiting.length, files })
      } finally { db.close() }
    }
    elsewhere = now
  } catch (error) { console.warn(error) } finally {
    looking = false
    sync.onStatus()
  }
}

/**
 * Sends the notes and edits that wait in this copy, over a connection of its own. Only notes what the server has confirmed; everything else is
 * put right when the vault is opened. Whether there was an answer to all of it.
 */
async function deliver(id: string, db: IDBDatabase): Promise<boolean> {
  const tx = db.transaction(['docs', 'updates', 'meta'])
  const [rows, entries, seen] = await Promise.all([
    result<Row[]>(tx.objectStore('docs').getAll()), result<Entry[]>(tx.objectStore('updates').index('pending').getAll(1)),
    result<number | undefined>(tx.objectStore('meta').get('seq'))
  ])
  const fresh = new Set(rows.filter(r => r.isNew).map(r => r.id))
  const sent = new Map<number, Entry>()
  const change = async (store: 'docs' | 'updates', key: IDBValidKey, next: (old: any) => object) => {
    const tx = db.transaction(store, 'readwrite')
    const old = await result(tx.objectStore(store).get(key))
    if (old) tx.objectStore(store).put(next(old))
    await done(tx)
  }
  const socket = new WebSocket(socketTo(id), 'vault-sync.v1')
  socket.binaryType = 'arraybuffer'
  const timer = setTimeout(() => socket.close(), 60_000)
  let complete = false
  let queue = Promise.resolve()
  const answered = () => { if (!fresh.size && !sent.size) { complete = true; socket.close() } }
  const receive = async (data: string | ArrayBuffer) => {
    if (typeof data === 'string') {
      const m = JSON.parse(data)
      if (m.t === 'welcome') {
        // Another user has signed in, or the server has an older state than this device.
        if ((m.user ? `-${m.user}` : '') !== userPart() || m.seq < (seen ?? 0)) return socket.close()
        for (const { id, path, isNew } of rows) if (isNew) socket.send(JSON.stringify({ t: 'create', id, path }))
        entries.forEach((entry, i) => {
          sent.set(i + 1, entry)
          for (const frame of frames(...edited(entry), i + 1)) socket.send(frame)
        })
      } else if ((m.t === 'doc' || m.t === 'gone') && fresh.delete(m.id)) {
        await change('docs', m.id, row => ({ ...row, path: m.path ?? row.path, isNew: false }))
      } else if (m.t === 'refused' && m.op === 'push') {
        // The server answers in order, so this is about the oldest one.
        const first = [...sent].find(([, e]) => e.doc === m.id)
        if (first) sent.delete(first[0])
      }
    } else {
      const frame = new Uint8Array(data)
      if (frame[0] !== KIND.ack && frame[0] !== KIND.resync) return
      const number = Number(new DataView(data).getBigUint64(17))
      const entry = sent.get(number)
      sent.delete(number)
      if (entry && frame[0] === KIND.ack) await change('updates', entry.key, e => ({ ...e, pending: 0 }))
    }
    answered()
  }
  await new Promise<void>(ok => {
    socket.onopen = () => socket.send(JSON.stringify({ t: 'hello', proto: 1 }))
    socket.onmessage = e => { queue = queue.then(() => receive(e.data)).catch(error => { console.warn(error); socket.close() }) }
    socket.onclose = () => ok()
  })
  clearTimeout(timer)
  await queue
  return complete
}
