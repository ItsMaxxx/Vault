import { Facts } from './facts'
import { waitingNotes } from './files'
import { forgetText, known, learnFacts, onIndex, readOf, upToDate } from './index'
import { findNote } from './notes'
import { pack, PIECES, repack, unpack } from './packed'
import { MAX_DEPTH } from './section'
import { Choice, endPacked, evict, fromMeta, inMeta, Lean, Note, noteOf, notes, onNames, onVault, release, removable, result, setLean, sweep, sync, want } from './sync'
import { live } from './views'

// A device has either all notes or only what it needs: the list, what the server says about every note, and the texts of some of them.
// Here is decided which, and what goes again. Rules: docs/speichern-und-abgleich.md, "Nur was gebraucht wird".

/** „Automatisch“ means only what is needed above one of these. How they were found stands in the contract. */
export const LIMIT = { notes: 5000, bytes: 25e6 }
/** Below this part of it all notes come again. In between everything stays as it is, so that a device does not change back and forth. */
const BACK = .8
/** So many texts stay on the device besides those that somebody wants to keep. What was used for less than `rests` does not go: another window may be about to write in it. */
export const KEEP = { notes: 1000, bytes: 20e6, rests: 10 * 60_000 }
/** So many texts are fetched if the server says nothing about a note. */
const FEW = 50

export let choice: Choice = { mode: 'auto', notes: [], folders: [], at: 0 }
const tooLarge = () => {
  const { notes, bytes } = sync.size ?? { notes: 0, bytes: 0 }, part = sync.lean ? BACK : 1
  return notes > LIMIT.notes * part || bytes > LIMIT.bytes * part
}
sync.wantsLean = () => sync.canLean === true && (choice.mode === 'lean' || choice.mode === 'auto' && tooLarge())

/** Changes the choice, also for the other windows. */
export async function choose(next: Partial<Choice>) {
  choice = { ...choice, ...next, at: Math.max(Date.now(), choice.at + 1) }
  await inMeta(meta => { meta.put(choice, 'choice') })
  await follow()
}
sync.onStored = stored => {
  if (stored && stored.at > choice.at) { choice = stored; void follow() }
  // The browser has cleared the storage of this page while it was open.
  // Or it could not be stored.
  else if (choice.at > (stored?.at ?? 0)) void inMeta(meta => { meta.put(choice, 'choice') })
}
async function follow() {
  // Before the first connection nobody knows how large the vault is, and what the server can do.
  if (sync.canLean !== undefined) {
    const before = sync.lean
    await setLean(sync.wantsLean())
    if (sync.lean && !before) void fetchFacts()
  }
  fetchNeeded()
}

onVault.add(async () => {
  const [[stored], [state]] = await Promise.all([fromMeta<Choice>('choice'), fromMeta<Lean>('lean')])
  if (stored) choice = stored
  if (state?.packed) reading = readFacts(state).catch(console.warn)
})
sync.onWelcome = () => {
  current = swept = false
  if (sync.lean) void fetchFacts()
  fetchNeeded()
}
// Without the list nothing of what the server says about the notes was stored.
sync.onPacked = () => { have = { n: 0 }; void fetchFacts() }

// --- What the server says about the notes

type Known = Facts & { size: number; n: number }
/** How far this window knows it. */
let have: { gen?: string; n: number } = { n: 0 }
export const factsUntil = () => have.n
/** Everything the server has said is here. */
export const upWithFacts = () => current && !fetching && !newsTimer
/** On this connection nothing is missing. */
let current = false
/** When the last news came. While the server is still reading its notes, much is missing. */
let lastNews = 0
let reading: Promise<void> | undefined
/** About notes that this window does not know, or not yet. */
let early = new Map<string, Known>()

function take(list: Iterable<[string, Known]>) {
  const ready: [Note, Known][] = []
  for (const [id, facts] of list) {
    const note = notes.get(id)
    if (note) ready.push([note, facts])
    else early.set(id, facts)
  }
  learnFacts(ready)
}
async function readFacts({ gen, n }: Lean) {
  for (let i = 0; i < PIECES.facts; i += 8) take(unpack<Known>(await fromMeta<string>(IDBKeyRange.bound(['facts', i], ['facts', i + 7]))))
  if (gen !== undefined) have = { gen, n: n ?? 0 }
}

let fetching = false, again = false
export async function fetchFacts() {
  again = true
  if (fetching) return
  fetching = true
  try {
    await reading
    while (again && sync.lean && sync.state === 'online') { again = false; current = await fetchNews() }
  } catch (error) { current = false; console.warn(error) } finally { fetching = false }
  tidySoon()
}
/** Whether this window knows everything now. */
async function fetchNews(): Promise<boolean> {
  let from = have, stored = 0
  /** As texts: they are only stored. */
  const news = new Map<string, string>()
  /** `news` has everything there is, from the beginning. */
  let whole = false
  try {
    for (let more = true; more;) {
      if (!sync.lean || sync.state !== 'online') return false
      const sent = have
      const query = new URLSearchParams(sent.gen === undefined ? {} : { gen: sent.gen, since: String(sent.n) })
      const r = await fetch(`/api/v1/vaults/${sync.vault}/facts?${query}`, { signal: AbortSignal.timeout(60_000) })
      if (!r.ok) return false
      const { gen, n, set, more: rest } = await r.json() as { gen: string; n: number; more: boolean; set: (Known & { id: string })[] }
      // Everything is to be asked for again: this answer is only a part of it.
      if (have !== sent) { again = true; return false }
      if (gen !== sent.gen) { news.clear(); whole = true }
      have = { gen, n }
      more = rest
      const page = set.map(({ id, n, size, links, tags, aliases, properties }): [string, Known] => [id, { n, size, links, tags, aliases, properties }])
      for (const [id, facts] of page) news.set(id, JSON.stringify(facts))
      if (page.length) lastNews = performance.now()
      take(page)
      // Whoever closes the page before the end does not have to begin again.
      if (more && news.size > 8000 && news.size >= 2 * stored) {
        await keepNews(news, from, whole)
        from = have
        if (whole) stored = news.size
        else news.clear()
      }
    }
    return true
  } finally { if (from !== have && have.gen !== undefined) await keepNews(news, from, whole) }
}
/** Only if IndexedDB has everything before `from`. Otherwise the number would promise too much. */
const keepNews = (news: Map<string, string>, from: typeof have, whole: boolean) => inMeta(async meta => {
  const { gen, n } = have
  const stored = await result<Lean | undefined>(meta.get('lean'))
  const same = stored?.gen === gen
  if (!stored?.packed || from.gen === gen && !(same && stored.n! >= from.n)) return
  // To read all of it and write it again takes long. But another window may already have stored something newer.
  if (whole && (!same || stored.n === from.n)) await pack(meta, 'facts', [...news].filter(([id]) => notes.has(id)))
  else await repack<Known>(meta, 'facts', [...news].map(([id, json]) => [id, JSON.parse(json)]), (old, now) => same && old.n > now.n)
  meta.put({ ...stored, gen, n: same ? Math.max(stored.n!, n) : n } satisfies Lean, 'lean')
})
let newsTimer = 0
sync.onFacts = ({ gen, n }) => {
  if (sync.lean && (gen !== have.gen || n > have.n)) newsTimer ||= window.setTimeout(() => { newsTimer = 0; void fetchFacts() }, 500)
}

/** Fetches a few texts if the server has said nothing about them, for example because they were in the trash until now. */
function heal() {
  const unknown = [...notes.values()].filter(note => !note.loaded && !note.wanted && !known.has(note))
  if (unknown.length && (fetching || performance.now() - lastNews < 5000)) return tidySoon()
  if (unknown.length <= FEW) for (const note of unknown) void want(note, false)
  else if (sync.state === 'online' && !asked) { asked = true; have = { n: 0 }; void fetchFacts() }
}
/** Everything was asked for once more. */
let asked = false

// --- What has to be here

/** These notes and everything that is embedded in them, as deep as the page shows it. */
function withEmbeds(roots: Iterable<Note>): Set<Note> {
  const all = new Set(roots)
  let ring = [...all]
  for (let i = 0; i < MAX_DEPTH; i++) {
    const next = new Set(ring.flatMap(note => known.get(note)?.links.filter(l => l.embed && l.name).map(l => findNote(l.name)) ?? []).filter(note => note !== undefined))
    ring = [...next].filter(note => !all.has(note))
    for (const note of ring) all.add(note)
  }
  return all
}
export const isKept = ({ id, path }: Note) => choice.notes.includes(id) || choice.folders.some(folder => path.startsWith(`${folder}/`))
const kept = () => withEmbeds(!choice.notes.length && !choice.folders.length ? [] : [...notes.values()].filter(isKept))

let before = new Set<Note>()
let neededTimer = 0
/** Fetches what is to be kept, and what is embedded in the open note. */
function fetchNeeded() {
  if (sync.lean) neededTimer ||= window.setTimeout(async () => {
    const open = notes.get(sync.open), now = kept()
    for (const note of before) if (!now.has(note)) release(note)
    before = now
    try { for (const note of [...open ? withEmbeds([open]) : [], ...now]) if (!note.loaded && !note.wanted) await want(note, false) } finally { neededTimer = 0 }
  }, 300)
}
onIndex.add(fetchNeeded)
onNames.add(({ names }) => {
  if (!sync.lean) return
  if (names && early.size) {
    const come = [...early].filter(([id]) => notes.has(id))
    for (const [id] of come) early.delete(id)
    if (come.length) take(come)
  }
  fetchNeeded()
  tidySoon()
})

// --- What goes again

/** When a note was on the screen in this window. */
let used: Record<string, number> = {}
let usedTimer = 0
/** Says to all windows that somebody needs this one. */
export function touch(note: Note) {
  if (!sync.lean) return
  used[note.id] = Date.now()
  usedTimer ||= window.setTimeout(() => { usedTimer = 0; void keepUsed() }, 500)
}
sync.onUse = touch
const keepUsed = () => inMeta(async meta => {
  for (const [id, at] of Object.entries(await result<Record<string, number> | undefined>(meta.get('used')) ?? {})) used[id] = Math.max(used[id] ?? 0, at)
  const now = Date.now()
  // A clock that was set back must not keep something for ever.
  used = Object.fromEntries(Object.entries(used).filter(([id, at]) => at <= now + 60_000 && (at > now - KEEP.rests || notes.get(id)?.loaded)))
  meta.put(used, 'used')
})

let tidying = false, swept = false
/** Takes off this device what was not used for the longest time, if there is more than `part` of what may stay. */
export async function tidy(part = 1) {
  if (tidying || sync.broken && part === 1 || sync.state !== 'online') return
  tidying = true
  try {
    if (!sync.lean) { if (await endPacked()) { have = { n: 0 }; early.clear() } return }
    if (!current) return
    if (!swept) { swept = true; await sweep() }
    heal()
    const here = [...notes.values()].filter(note => note.loaded)
    const sizeOf = (note: Note) => note.waiting.reduce((sum, data) => sum + data.length, 0) || readOf(note)?.text.length || 0
    let count = here.length - KEEP.notes * part, bytes = here.reduce((sum, note) => sum + sizeOf(note), 0) - KEEP.bytes * part
    if (count <= 0 && bytes <= 0) return
    await keepUsed()
    const stays = kept(), since = Date.now() - KEEP.rests
    for (const id of waitingNotes()) { const note = notes.get(id); if (note) stays.add(note) }
    const open = notes.get(sync.open)
    if (open) for (const note of withEmbeds([open])) stays.add(note)
    const go = []
    for (const note of here.sort((a, b) => (used[a.id] ?? 0) - (used[b.id] ?? 0) || a.edited - b.edited)) {
      if (count <= 0 && bytes <= 0) break
      if (stays.has(note) || !removable(note) || !upToDate(note) || (used[note.id] ?? 0) >= since) continue
      go.push(note)
      count--
      bytes -= sizeOf(note)
    }
    for (let i = 0; i < go.length && sync.lean && sync.state === 'online'; i += 500) {
      const some = go.slice(i, i + 500)
      await evict(some, since)
      // Some may have stayed after all, or come back.
      for (const note of some) if (!note.loaded) forgetText(note)
      // The page has to answer in between.
      await new Promise(ok => setTimeout(ok, 50))
    }
  } catch (error) { console.warn(error) } finally { tidying = false }
}
let tidyTimer = 0
const tidySoon = () => { tidyTimer ||= window.setTimeout(() => { tidyTimer = 0; void tidy() }, 6000) }
const onFull = sync.onFull
sync.onFull = () => { onFull(); if (sync.lean) void tidy(.5) }

setInterval(() => {
  if (sync.lean) for (const text of new Set(live.values())) { const note = noteOf(text); if (note) touch(note) }
  void tidy()
  // The last request has failed, and nothing else would ask again on a quiet connection.
  if (sync.lean && !current && sync.state === 'online') void fetchFacts()
  // Nobody has asked for them for a while: they belong to notes that are gone.
  const gone = [...early.keys()].filter(id => !notes.has(id))
  early = new Map()
  if (gone.length && current) void inMeta(meta => repack(meta, 'facts', gone.map(id => [id, undefined])))
}, 60_000)
