import { readCount } from './index'
import { factsUntil } from './lean'
import { Excerpt, onlyLetters, Query } from './match'
import { notes, sync } from './sync'

// Asks the server for what is not on this device. Rules: docs/speichern-und-abgleich.md, "Suchen".

/** A note that was found, with the first lines to show of it and how many more there are. */
export interface FarNote { id: string; score: number; lines: Excerpt[]; more: number }
export interface Answer {
  input: string
  /** The best ones, by the number of the note. */
  found: Map<string, FarNote>
  total: number
  /** How many notes the server has not read yet. */
  unread: number
}
interface Question { input: string; limit: number; until: number }

/** Nobody asks for every letter. */
const PAUSE = 150
const AGAIN = 3000
/** The next question of a window takes the place of the last one. */
const asker = Math.random().toString(36).slice(2)
let last: Question | undefined, answer: Answer | undefined
let failed = false
/** `last` has not been answered yet. Something new does not take its place, or a slow search would never end. */
let running = false
let askedAt = -Infinity
let timer = 0, again = 0
let current = new AbortController()
/** Called when there is an answer, or none will come. */
export const onFar = new Set<() => void>()

/** Whether there is anything the server knows and this device does not. A single letter is only looked for in names. */
export const isFar = (query: Query) => sync.lean && readCount < notes.size && query.length > 0 && !onlyLetters(query)

/** What the server has found, or why there is nothing yet. Asks if necessary. */
export function far(input: string, limit: number): Answer | 'waiting' | 'failed' | 'offline' {
  const now: Question = { input, limit, until: factsUntil() }
  const same = last?.input === input, there = same && answer?.input === input ? answer : undefined
  if (sync.state !== 'online') { stop(); return 'offline' }
  // As long as something new arrives all the time, now and then is enough.
  const old = same && !running && (last!.until !== now.until || failed), wait = askedAt + AGAIN - performance.now()
  if (old && wait > 0) again ||= window.setTimeout(tell, wait)
  if (!same || last!.limit < limit || old && wait <= 0) {
    stop()
    last = now
    running = true
    if (!same) { answer = undefined; failed = false }
    timer = window.setTimeout(() => void ask(now), same ? 0 : PAUSE)
  }
  return there ?? (failed ? 'failed' : 'waiting')
}
function tell() {
  again = 0
  for (const f of onFar) f()
}
function stop() {
  clearTimeout(timer)
  current.abort()
  last = undefined
  running = false
}
async function ask(question: Question) {
  askedAt = performance.now()
  current = new AbortController()
  const { signal } = current
  const query = new URLSearchParams({ q: question.input, limit: String(Math.min(question.limit, 1000)), window: asker })
  let now: Answer | undefined
  try {
    const r = await fetch(`/api/v1/vaults/${sync.vault}/search?${query}`, { signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) })
    if (r.ok) {
      const { found, total, indexed, notes } = await r.json() as { found: FarNote[]; total: number; indexed: number; notes: number }
      now = { input: question.input, found: new Map(found.map(f => [f.id, f])), total, unread: notes - indexed }
    }
  } catch {}
  if (signal.aborted || last !== question) return
  running = false
  failed = !now
  if (now) answer = now
  tell()
}
