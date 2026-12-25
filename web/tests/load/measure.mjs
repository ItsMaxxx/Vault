// Load test: measures the real server and website with a large vault. Nothing runs this by itself.
//   node tests/load/make-vault.mjs <folder> 5000
//   cargo build --release && npm run build
//   node tests/load/measure.mjs <folder> ... [options]     (in `web`)
// --device server,desktop,phone   what to measure, all of it if nothing is said. The server is always started.
// --mode whole|lean    how the device works. Without it the website decides, and the plain connection asks for everything.
// --limit <seconds>    how long loading may take (900). Everything else gets at most a fifth of it. What takes longer is stopped and reported.
// --repeat <n>         the table shows the middle of all runs
// --json <file>        adds the results to those in the file
// --show               only prints the table of that file
// --profile <folder>   keeps a CPU profile of each step and says what took the time. Slower, so not for numbers to compare. Build with `--minify false`.
// --server, --web, --work <path>   other places for the program, the website and temporary files
import { chromium, devices } from '@playwright/test'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFile, cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { cpus, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import * as Y from 'yjs'
import { MARKS } from './make-vault.mjs'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const { values: options, positionals: vaults } = parseArgs({
  allowPositionals: true,
  options: {
    device: { type: 'string', default: 'server,desktop,phone' }, mode: { type: 'string' }, limit: { type: 'string', default: '900' }, repeat: { type: 'string', default: '1' },
    json: { type: 'string' }, show: { type: 'boolean' }, profile: { type: 'string' }, work: { type: 'string', default: tmpdir() },
    web: { type: 'string', default: join(root, 'web/dist') },
    server: { type: 'string', default: join(root, `target/release/vault-server${process.platform === 'win32' ? '.exe' : ''}`) }
  }
})
const LIMIT = Number(options.limit) * 1000, STEP = LIMIT / 5
const lean = options.mode === 'lean'
/** What is searched for, from very often to never. */
const QUERIES = ['und', 'Lavendelöl', 'Zimtstern', 'Quittenbrot', 'gibtesnicht', 'garten übersicht', 'schließt müßige', '"zeigt heute"', '#thema/küche', 'path:wissen garten', 'g', 'k']

// --- Measuring

class TooLong extends Error {}
/** The page may be too busy to answer at all, so nobody waits for it. */
const limited = (promise, ms) => Promise.race([promise, sleep(ms, undefined, { ref: false }).then(() => { throw new TooLong() })])

/** The results of one server or device. A step that fails or takes too long does not end the others. */
class Results {
  values = {}
  constructor(about) { this.about = about }
  set(name, value) {
    this.values[name] = value
    console.log(`  ${name}: ${shown(value)}`)
  }
  async step(name, work, limit = STEP) {
    const begin = performance.now()
    try {
      const value = await limited(work(), limit)
      if (value !== undefined) this.set(name, value)
      return true
    } catch (error) {
      const late = error instanceof TooLong || error.name === 'TimeoutError'
      this.set(name, late ? { stopped: Math.round(since(begin) / 1000) } : { failed: String(error.message).split('\n')[0] })
      return false
    }
  }
}
const since = begin => Math.round(performance.now() - begin)
const middle = list => list.toSorted((a, b) => a - b)[list.length >> 1]

/** The same work every time. If it takes longer than usual, something else is keeping the computer busy. */
function calibrate() {
  const once = () => {
    const begin = performance.now()
    let x = 1
    for (let i = 0; i < 2e7; i++) x = Math.imul(x ^ i, 16777619)
    return performance.now() - begin + (x === 0 ? 1 : 0)
  }
  return Math.round(Math.min(once(), once(), once()) * 10) / 10
}
function busy() {
  const now = () => cpus().reduce((sum, { times }) => ({ idle: sum.idle + times.idle, all: sum.all + Object.values(times).reduce((a, b) => a + b) }), { idle: 0, all: 0 })
  const before = now()
  return () => { const after = now(); return Math.round(100 * (1 - (after.idle - before.idle) / (after.all - before.all || 1))) }
}
async function conditions() {
  const load = busy()
  await sleep(2000)
  return { 'Last des PCs vorher (%)': load(), 'Vergleichsrechnung (ms)': calibrate() }
}
async function sizeOf(path) {
  const about = await stat(path).catch(() => undefined)
  if (!about?.isDirectory()) return about?.size ?? 0
  let sum = 0
  for (const name of await readdir(path)) sum += await sizeOf(join(path, name))
  return sum
}
const mb = bytes => Math.round(bytes / 1e5) / 10

// --- The server

class Server {
  url = ''
  constructor(dir) { this.dir = dir; this.notes = join(dir, 'notes') }
  /** Returns how long it took until devices can connect. */
  async start(limit = Math.max(LIMIT, 3_600_000)) {
    const begin = performance.now()
    const child = this.child = spawn(resolve(options.server), ['--state', join(this.dir, 'state'), '--web', resolve(options.web), '--notes', this.notes, '--port', new URL(this.url || 'http://x:0').port || '0'],
      { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true })
    this.url = await limited(new Promise((ok, no) => {
      let output = ''
      child.stdout.on('data', d => { output += d; const url = /Vault: (\S+)/.exec(output); if (url) ok(url[1]) })
      child.on('exit', code => no(new Error(`server ended with ${code}`)))
    }), limit)
    this.vault = (await (await fetch(`${this.url}/api/v1/session`)).json()).vaults[0].id
    return since(begin)
  }
  /** Until the server has read all notes for its index. Without one there is nothing to wait for. */
  async indexed() {
    const begin = performance.now()
    for (;;) {
      const answer = await fetch(`${this.url}/api/v1/vaults/${this.vault}/search?q=gibtesnicht&limit=1`)
      if (!answer.ok) return
      const { indexed, notes } = await answer.json()
      if (indexed >= notes) return since(begin)
      await sleep(250)
    }
  }
  async stop() {
    const { child } = this
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    const ended = new Promise(ok => child.once('exit', ok))
    child.kill()
    await ended
  }
  /** Memory in MB and used seconds of a processor. */
  async usage() {
    const { pid } = this.child
    if (process.platform === 'win32') {
      const { stdout } = await promisify(execFile)('powershell', ['-NoProfile', '-Command', `$p = Get-Process -Id ${pid}; "$($p.WorkingSet64) $($p.PeakWorkingSet64) $([int]($p.CPU * 1000))"`], { windowsHide: true })
      const [now, most, cpu] = stdout.trim().split(' ').map(Number)
      return { now: mb(now), most: mb(most), cpu: cpu / 1000 }
    }
    const status = await readFile(`/proc/${pid}/status`, 'utf8'), times = (await readFile(`/proc/${pid}/stat`, 'utf8')).replace(/^.*\) /, '').split(' ')
    const of = name => mb(Number(new RegExp(`${name}:\\s+(\\d+)`).exec(status)?.[1] ?? 0) * 1024)
    return { now: of('VmRSS'), most: of('VmHWM'), cpu: (Number(times[11]) + Number(times[12])) / 100 }
  }
}

const PULL = 1, PUSH = 2, DIFF = 17, ACK = 18, UPDATE = 19, PART = 21
/** A device that only speaks the protocol: docs/speichern-und-abgleich.md, "Abgleich". */
class Line {
  bytes = 0
  parts = []
  listeners = new Set()
  number = 0
  static async open(server, more = {}) {
    const line = new Line()
    const begin = performance.now()
    line.socket = new WebSocket(`${server.url.replace('http', 'ws')}/api/v1/vaults/${server.vault}/sync`, { protocols: ['vault-sync.v1'], headers: { origin: server.url } })
    line.socket.binaryType = 'arraybuffer'
    line.socket.onmessage = e => line.receive(e.data)
    await new Promise((ok, no) => { line.socket.onopen = ok; line.socket.onerror = () => no(new Error('no connection')) })
    const welcome = line.next(m => m.t === 'welcome')
    line.send({ t: 'hello', proto: 1, ...more })
    line.welcome = await welcome
    line.took = since(begin)
    line.size = line.bytes
    return line
  }
  receive(data) {
    if (typeof data === 'string') {
      this.bytes += Buffer.byteLength(data)
      return this.tell(JSON.parse(data))
    }
    this.bytes += data.byteLength
    const frame = Buffer.from(data)
    this.parts.push(frame.subarray(25))
    if (frame[0] === PART) return
    const message = { kind: frame[0], id: frame.toString('hex', 1, 17), number: Number(frame.readBigInt64BE(17)), data: Buffer.concat(this.parts) }
    this.parts = []
    this.tell(message)
  }
  tell(message) { for (const f of this.listeners) f(message) }
  next(fits) {
    return new Promise(ok => {
      const listener = m => { if (fits(m)) { this.listeners.delete(listener); ok(m) } }
      this.listeners.add(listener)
    })
  }
  send(message) { this.socket.send(JSON.stringify(message)) }
  frame(kind, id, data, number = 0) {
    const head = Buffer.alloc(25)
    head[0] = kind
    Buffer.from(id.replaceAll('-', ''), 'hex').copy(head, 1)
    head.writeBigInt64BE(BigInt(number), 17)
    this.socket.send(Buffer.concat([head, data]))
  }
  find(path) { return this.welcome.docs.find(d => d.path === path)?.id }
  async read(id) {
    const answer = this.next(m => m.kind === DIFF && m.id === id.replaceAll('-', ''))
    this.frame(PULL, id, Buffer.alloc(0))
    const doc = new Y.Doc()
    Y.applyUpdate(doc, (await answer).data)
    return doc
  }
  /** Writes something at the end. Returns how long the server takes to confirm it. */
  async write(id, doc, text) {
    let update
    doc.once('update', u => { update = u })
    doc.getText('md').insert(doc.getText('md').length, text)
    const number = ++this.number, begin = performance.now()
    const answer = this.next(m => m.kind === ACK && m.number === number)
    this.frame(PUSH, id, update, number)
    await answer
    return performance.now() - begin
  }
  async ask(t, id, more = {}) {
    const re = ++this.number, begin = performance.now()
    const answer = this.next(m => m.re === re)
    this.send({ t, id, re, ...more })
    const { links, notes, reason } = await answer
    if (reason) throw new Error(reason)
    return { ms: since(begin), links, notes }
  }
  close() { this.socket.close() }
}

async function measureServer(server, results, first) {
  const step = results.step.bind(results)
  results.set('Erstes Einlesen (ms)', first)
  // Windows takes long to open a file for the first time, most likely because of its virus scanner. That is no work of the server.
  await server.stop()
  for (const own of [join(server.dir, 'state'), join(server.notes, '.vault')]) await rm(own, { recursive: true, maxRetries: 10, retryDelay: 200 })
  results.set('Einlesen, wenn Windows die Dateien schon kennt (ms)', await server.start())
  const usage = await server.usage()
  results.set('Speicher nach dem Einlesen (MB)', usage.now)
  results.set('Speicher höchstens beim Einlesen (MB)', usage.most)
  results.set('Prozessorzeit beim Einlesen (s)', usage.cpu)
  results.set('Datenbank (MB)', mb(await sizeOf(join(server.dir, 'state'))))
  let line
  if (!await step('Begrüßung (ms)', async () => { line = await Line.open(server, lean ? { lean: true } : {}); return line.took })) return
  results.set('Begrüßung (MB)', Math.round(line.size / 1e4) / 100)
  if (lean) await measureLeanServer(server, line, results)

  await step('Alle Texte holen, 20 zugleich (ms)', async () => {
    const begin = performance.now(), before = line.bytes
    const ids = line.welcome.docs.map(d => d.id)
    let at = 0, open = 0
    await new Promise(ok => {
      const more = m => {
        if (m && m.kind !== DIFF) return
        if (m) open--
        while (open < 20 && at < ids.length) { open++; line.frame(PULL, ids[at++], Buffer.alloc(0)) }
        if (!open) { line.listeners.delete(more); ok() }
      }
      line.listeners.add(more)
      more()
    })
    results.set('Alle Texte (MB)', mb(line.bytes - before))
    return since(begin)
  }, LIMIT)

  const small = line.find(MARKS.small)
  const doc = await line.read(small)
  const writes = async n => { const all = []; for (let i = 0; i < n; i++) { all.push(await line.write(small, doc, i ? 'x' : '\nx')); await sleep(50) } return all.map(ms => Math.round(ms * 10) / 10) }
  await step('Änderung bestätigt, Mitte (ms)', async () => { const all = await writes(40); results.set('Änderung bestätigt, längste (ms)', Math.max(...all)); return middle(all) })
  await step('Änderung im Ordner kommt an (ms)', async () => {
    const id = line.find(MARKS.large).replaceAll('-', ''), arrives = line.next(m => m.kind === UPDATE && m.id === id), begin = performance.now()
    await appendFile(join(server.notes, MARKS.large), '\nVon außen dazu.\n')
    await arrives
    return since(begin)
  })
  await step('Umbenennen, 200 Notizen verlinken dorthin (ms)', async () => {
    const done = line.ask('rename', line.find(MARKS.hub), { path: 'Messung/Oft verlinkt.md' })
    // Somebody else goes on writing meanwhile.
    await sleep(20)
    const waited = line.write(small, doc, 'y')
    const { ms, links, notes } = await done
    results.set('Umbenennen: Links / Notizen geändert', `${links} / ${notes}`)
    results.set('Umbenennen: so lange wartet eine andere Änderung (ms)', Math.round(await waited))
    return ms
  })
  await step('Umbenennen rückgängig (ms)', async () => (await line.ask('undo', line.find(MARKS.hub))).ms)
  await step('Umbenennen, niemand verlinkt dorthin (ms)', async () => {
    const { ms } = await line.ask('rename', line.find(MARKS.alone), { path: 'Messung/Weiter ohne Verweise.md' })
    await line.ask('undo', line.find(MARKS.alone))
    return ms
  })
  // Until the files of the renamed notes are written. A round through a large folder takes long, and the pause after it just as long.
  await sleep(30_000)
  await step('Untätig: ausgelastete Prozessorkerne (%)', async () => {
    const before = (await server.usage()).cpu, begin = performance.now()
    await sleep(60_000)
    return Math.round(1e5 * ((await server.usage()).cpu - before) / since(begin))
  })
  results.set('Speicher danach (MB)', (await server.usage()).now)
  line.close()
  await server.stop()
  await step('Neustart (ms)', () => server.start())
  results.set('Speicher nach dem Neustart (MB)', (await server.usage()).now)
}

/** What only a server with an index can do: docs/speichern-und-abgleich.md. */
async function measureLeanServer(server, line, results) {
  if (!line.welcome.lean) return results.set('Verzeichnis', { failed: 'the server has none' })
  const at = `${server.url}/api/v1/vaults/${server.vault}`
  const ask = async path => { const answer = await fetch(`${at}/${path}`); if (!answer.ok) throw new Error(`status ${answer.status}`); return answer.json() }
  await results.step('Begrüßung mit bekanntem Stand (ms)', async () => {
    const again = await Line.open(server, { lean: true, run: line.welcome.run, since: line.welcome.seq, seen: line.welcome.seq })
    results.set('Begrüßung mit bekanntem Stand (kB)', Math.round(again.size / 100) / 10)
    again.close()
    return again.took
  })
  await results.step('Verzeichnis vollständig nach (ms)', () => server.indexed(), LIMIT)
  await results.step('Verzeichnis holen (ms)', async () => {
    const begin = performance.now()
    let gen = '', from = 0, bytes = 0
    for (;;) {
      // Counted as sent, so nothing may unpack it on the way.
      const answer = await fetch(`${at}/facts?gen=${gen}&since=${from}&limit=1000`)
      bytes += Number(answer.headers.get('content-length') ?? 0)
      const facts = await answer.json()
      if (!facts.more) { if (bytes) results.set('Verzeichnis (MB)', mb(bytes)); return since(begin) }
      gen = facts.gen
      from = facts.n
    }
  })
  for (const query of QUERIES) {
    await results.step(`Suche am Server: ${query} (ms)`, async () => {
      const all = []
      for (let i = 0; i < 3; i++) { const begin = performance.now(); await ask(`search?q=${encodeURIComponent(query)}&limit=50`); all.push(since(begin)) }
      return middle(all)
    })
  }
}

// --- The website

/** Runs in the page before everything else. */
function watch() {
  const load = window.load = {
    long: [], keys: [], missing: [],
    /** The longest time the page stood still since then, and how much of it could be felt. */
    still(from) {
      const all = load.long.filter(([at, ms]) => at + ms >= from).map(([, ms]) => ms)
      return { longest: Math.round(Math.max(0, ...all)), blocked: Math.round(all.reduce((sum, ms) => sum + ms - 50, 0)) }
    },
    /** Does something and waits until what it draws has not changed for a while. */
    async drawn(where, run, quiet = 700) {
      const begin = performance.now()
      let first = 0, last = 0
      const seen = new MutationObserver(() => { last = performance.now(); first ||= last })
      seen.observe(document.querySelector(where), { childList: true, subtree: true, characterData: true, attributes: true })
      await run()
      // The page has to paint it as well.
      await new Promise(ok => requestAnimationFrame(() => setTimeout(ok)))
      const painted = performance.now()
      while (performance.now() - Math.max(last, painted) < quiet) await new Promise(ok => setTimeout(ok, 50))
      seen.disconnect()
      if (!first) return { ms: Math.round(painted - begin) }
      const late = last > painted ? last : painted
      return { ms: Math.round((first > painted ? first : painted) - begin), all: Math.round(late - begin) }
    },
    type(field, text) { field.value = text; field.dispatchEvent(new InputEvent('input', { bubbles: true })) }
  }
  new PerformanceObserver(list => { for (const e of list.getEntries()) load.long.push([e.startTime, e.duration]) }).observe({ type: 'longtask', buffered: true })
  new PerformanceObserver(list => { for (const e of list.getEntries()) if (e.name === 'keydown') load.keys.push(e.duration) }).observe({ type: 'event', durationThreshold: 16 })
  addEventListener('DOMContentLoaded', () => setInterval(() => {
    const missing = /(\d+) Notiz\S* w\S+ geladen/.exec(document.getElementById('status')?.textContent ?? '')?.[1]
    if (missing) load.missing.push([Math.round(performance.now()), Number(missing)])
  }, 1000))
}

/** Runs in a page without the website: stores all notes in the way `sync.ts` does, but many at once. */
async function fill(vault) {
  const result = r => new Promise((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error) })
  const open = (name, create) => { const r = indexedDB.open(name, 1); r.onupgradeneeded = () => create(r.result); return result(r) }
  const begin = performance.now()
  await result(indexedDB.deleteDatabase(`vault-${vault}`))
  const db = await open(`vault-${vault}`, db => {
    db.createObjectStore('docs', { keyPath: 'id' })
    const updates = db.createObjectStore('updates', { keyPath: 'key', autoIncrement: true })
    updates.createIndex('doc', 'doc')
    updates.createIndex('pending', 'pending')
    db.createObjectStore('meta')
  })
  const socket = new WebSocket(`${location.origin.replace('http', 'ws')}/api/v1/vaults/${vault}/sync`, 'vault-sync.v1')
  socket.binaryType = 'arraybuffer'
  socket.onopen = () => socket.send(JSON.stringify({ t: 'hello', proto: 1 }))
  await new Promise(ok => {
    let list = [], at = 0, open = 0, parts = [], ready = []
    const bytes = id => id.replaceAll('-', '').match(/../g).map(x => parseInt(x, 16))
    const store = () => {
      const tx = db.transaction(['docs', 'updates', 'meta'], 'readwrite')
      for (const [doc, data] of ready) { tx.objectStore('docs').put({ ...doc, isNew: false }); tx.objectStore('updates').add({ doc: doc.id, data, pending: 0 }) }
      ready = []
      return tx
    }
    const more = () => {
      while (open < 20 && at < list.length) {
        const frame = new Uint8Array(25)
        frame[0] = 1
        frame.set(bytes(list[at++].id), 1)
        open++
        socket.send(frame)
      }
      if (ready.length >= 1000) store()
      if (open) return
      const tx = store()
      tx.objectStore('meta').put(seq, 'seq')
      tx.oncomplete = ok
    }
    let seq = 0
    const byId = new Map()
    socket.onmessage = e => {
      if (typeof e.data === 'string') {
        const m = JSON.parse(e.data)
        if (m.t !== 'welcome') return
        list = m.docs
        seq = m.seq
        for (const doc of list) byId.set(String(bytes(doc.id)), doc)
        return more()
      }
      const frame = new Uint8Array(e.data)
      parts.push(frame.subarray(25))
      if (frame[0] === 21) return
      ready.push([byId.get(String([...frame.subarray(1, 17)])), whole(parts)])
      parts = []
      open--
      more()
    }
    const whole = parts => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let at = 0; for (const p of parts) { out.set(p, at); at += p.length } return out }
  })
  socket.close()
  db.close()
  const meta = await open('vault-meta', db => db.createObjectStore('meta'))
  await result(meta.transaction('meta', 'readwrite').objectStore('meta').put(vault, 'vault'))
  meta.close()
  return Math.round(performance.now() - begin)
}

const PHONE = devices['Galaxy S24']
/** The simulated phone gets the same page with a quarter of the speed. */
const SLOWER = 4

async function measureDevice(server, results, kind) {
  const profile = join(server.dir, `browser-${kind}`)
  const context = await chromium.launchPersistentContext(profile, { ...kind === 'phone' ? PHONE : devices['Desktop Chrome'], headless: true })
  // One that hangs must not keep the others waiting.
  context.setDefaultTimeout(STEP)
  const page = context.pages()[0] ?? await context.newPage()
  const cdp = await context.newCDPSession(page)
  await page.addInitScript(watch)
  const slow = rate => kind === 'phone' ? cdp.send('Emulation.setCPUThrottlingRate', { rate }) : undefined
  await slow(SLOWER)
  results.set('Vergleichsrechnung in der Seite (ms)', await page.evaluate(`(${calibrate})()`))
  /** Seconds of a processor the page has used, not counting threads of the browser. Other programs hardly change it. */
  await cdp.send('Performance.enable')
  const used = async () => (await cdp.send('Performance.getMetrics')).metrics.find(m => m.name === 'ThreadTime').value
  const line = await Line.open(server)
  const id = name => line.find(MARKS[name])
  const at = name => `#${server.vault}/${id(name)}`
  const until = (work, arg, timeout = STEP) => page.waitForFunction(work, arg, { timeout, polling: 100 }).then(handle => handle.jsonValue())
  const step = async (name, work, limit) => {
    if (!options.profile) return results.step(name, work, limit)
    await cdp.send('Profiler.enable')
    await cdp.send('Profiler.setSamplingInterval', { interval: 1000 })
    await cdp.send('Profiler.start')
    const ok = await results.step(name, work, limit)
    await explain(cdp, `${results.about.notes}-${kind}-${name}`)
    return ok
  }

  /** Until all notes have been read, a search says how many are missing. It is drawn again only then, so asking takes no time. */
  const allSearched = () => /^Nichts gefunden\.$/.test(document.getElementById('entries').textContent) && Math.round(performance.now())
  /** From the start of the page: list, open note, everything there, everything read. Returns how far it got. */
  const begin = async (prefix, go) => {
    const from = performance.now(), load = busy(), before = await used()
    const got = {}
    const reach = async (name, fits) => {
      const left = Math.max(1000, LIMIT - since(from))
      got[name] = await results.step(`${prefix}: ${name} (ms)`, () => until(fits, undefined, left), left)
      await results.step(`${prefix}: ${name}, Prozessorzeit der Seite (s)`, async () => {
        const now = await used()
        // A new address may get a new process.
        return Math.round(10 * (now < before ? now : now - before)) / 10
      })
    }
    const all = async () => {
      await go()
      await reach('Liste da', () => document.querySelector('#entries a.note') && Math.round(performance.now()))
      if (options.mode && prefix === 'Neues Gerät') {
        await results.step('Einstellung gewählt', async () => {
          await page.locator('#status').click()
          await page.getByLabel(lean ? 'Nur was ich brauche' : 'Alle Notizen auf diesem Gerät').check()
          await page.locator('#info-close').click()
        })
      }
      await reach('offene Notiz da', () => document.querySelector('#editor .cm-content') && Math.round(performance.now()))
      await reach('alles da', () => document.getElementById('status').textContent.includes('Alles auf dem Server') && Math.round(performance.now()))
      if (!got['alles da']) return
      await page.evaluate(() => window.load.type(document.getElementById('filter'), 'gibtesnicht'))
      await reach('alles gelesen', allSearched)
    }
    if (options.profile) await step(`${prefix}: insgesamt`, all, 2 * LIMIT)
    else await all()
    results.set(`${prefix}: Last des PCs dabei (%)`, load())
    await results.step(`${prefix}: Seite steht still, längste (ms)`, async () => {
      const { longest, blocked } = await page.evaluate(() => window.load.still(0))
      results.set(`${prefix}: Seite steht still, zusammen (ms)`, blocked)
      return longest
    })
    return got
  }

  const first = await begin('Neues Gerät', () => page.goto(`${server.url}/${at('alone')}`, { waitUntil: 'commit' }))
  results.values['Neues Gerät: Verlauf'] = await limited(page.evaluate(() => window.load.missing), STEP).catch(() => [])
  if (!first['alles da']) {
    const [, left] = results.values['Neues Gerät: Verlauf'].at(-1) ?? []
    results.set('Neues Gerät: fehlende Notizen beim Abbruch', left ?? { failed: 'the page does not answer' })
    if (lean) throw new Error('nothing more to measure')
    // What comes after the loading is measured all the same, with what a device has that did load everything.
    await slow(1)
    await results.step('Gerät von Hand gefüllt (ms)', async () => {
      await limited(page.goto(`${server.url}/api/v1/health`), 60_000)
      return page.evaluate(fill, server.vault)
    }, LIMIT)
    await slow(SLOWER)
  }
  await results.step('Speicher im Browser (MB)', async () => mb((await page.evaluate(() => navigator.storage.estimate())).usageDetails?.indexedDB ?? 0))
  results.set('Speicher im Browser auf der Platte (MB)', mb(await sizeOf(join(profile, 'Default/IndexedDB'))))
  const memory = async name => results.step(name, async () => {
    await cdp.send('HeapProfiler.collectGarbage')
    return mb((await cdp.send('Runtime.getHeapUsage')).usedSize)
  })
  if (first['alles da']) await memory('Arbeitsspeicher der Seite nach dem Laden (MB)')

  const again = await begin('Neu geöffnet', () => first['alles da'] ? page.reload({ waitUntil: 'commit' }) : page.goto(`${server.url}/${at('alone')}`, { waitUntil: 'commit' }))
  if (!again['alles gelesen']) {
    await slow(1)
    await results.step('Rest ohne Drosselung (ms)', async () => {
      const from = performance.now()
      await until(allSearched, undefined, LIMIT)
      return since(from)
    }, LIMIT)
    await slow(SLOWER)
  }
  await results.step('Suchfeld leer', () => page.evaluate(() => window.load.type(document.getElementById('filter'), '')))
  await memory('Arbeitsspeicher der Seite (MB)')
  await step('Untätig: Seite steht still in 10 s (ms)', async () => {
    const from = await page.evaluate(() => performance.now())
    await sleep(10_000)
    const { longest, blocked } = await page.evaluate(from => window.load.still(from), from)
    results.set('Untätig: Seite steht still, längste (ms)', longest)
    return blocked
  })

  // On a phone the list lies above the page.
  await results.step('Liste', async () => { if (kind === 'phone') await page.locator('#menu').click() })
  results.values.Treffer = {}
  for (const query of QUERIES) {
    await step(`Suche: ${query} (ms)`, async () => {
      const { ms, all, found, titles } = await page.evaluate(async query => {
        const field = document.getElementById('filter')
        const time = await window.load.drawn('#entries', () => window.load.type(field, query))
        const entries = document.getElementById('entries')
        return { ...time, found: entries.querySelector('p.muted')?.textContent, titles: [...entries.querySelectorAll('a.note')].map(a => a.innerText) }
      }, query)
      // The same notes in the same order, now and later. The numbers of the notes are new with every server.
      results.values.Treffer[query] = { found, order: createHash('sha256').update(titles.join('\n')).digest('hex').slice(0, 12) }
      if (all > ms + 100) results.set(`Suche: ${query}, bis nichts mehr dazukommt (ms)`, all)
      return ms
    })
  }
  await step('Suche leeren, ganze Liste (ms)', () => page.evaluate(async () => (await window.load.drawn('#entries', () => window.load.type(document.getElementById('filter'), ''))).ms))
  await step('Tags zeigen (ms)', () => page.evaluate(async () => {
    const button = document.getElementById('tags-open')
    const { ms } = await window.load.drawn('#entries', () => button.click())
    button.click()
    return ms
  }))
  await results.step('Liste schließen', async () => { if (kind === 'phone') await page.locator('#list-close').click() })

  for (const [name, note] of [['kleine Notiz', 'small'], ['Notiz mit 150 kB', 'large'], ['Seite mit 25 Embeds', 'page'], ['Base über alle Notizen', 'base'], ['wieder die kleine Notiz', 'small']]) {
    await step(`Öffnen: ${name} (ms)`, async () => {
      const { ms, all } = await page.evaluate(hash => window.load.drawn('#editor', async () => {
        location.hash = hash
        const wanted = decodeURIComponent(hash)
        while (!document.querySelector('#editor .cm-content') || decodeURIComponent(location.hash) !== wanted) await new Promise(ok => setTimeout(ok, 5))
        await new Promise(ok => setTimeout(ok))
      }), at(note))
      // The text comes from the server, and so do the embeds.
      if (lean) results.set(`Öffnen: ${name}, bis nichts mehr dazukommt (ms)`, all ?? ms)
      return ms
    })
  }
  const typed = async text => {
    await page.evaluate(() => { window.load.keys = [] })
    await page.keyboard.type(text, { delay: 120 })
    await sleep(300)
    return page.evaluate(() => window.load.keys)
  }
  await step('Tippen: Taste bis zum Bild, längste (ms)', async () => {
    await page.locator('#editor .cm-content').first().focus()
    await page.keyboard.press('Control+End')
    const text = ' Das hier ist nur zum Messen geschrieben und bleibt stehen.'
    const keys = await typed(text)
    // Anything below 16 ms is not reported by the browser.
    results.set('Tippen: Taste bis zum Bild, Mitte (ms)', middle([...keys, ...Array(Math.max(0, text.length - keys.length)).fill(16)]))
    return Math.max(16, ...keys)
  })
  await step('Vorschläge nach [[ (ms)', async () => {
    await page.keyboard.type(' [')
    const ms = page.evaluate(async () => {
      const begin = performance.now()
      while (!document.querySelector('.cm-tooltip-autocomplete li')) await new Promise(ok => setTimeout(ok, 5))
      await new Promise(ok => requestAnimationFrame(() => setTimeout(ok)))
      return Math.round(performance.now() - begin)
    })
    await page.keyboard.type('[')
    return ms
  })
  await step('Vorschläge nach [[gart: Seite steht still, längste (ms)', async () => {
    const from = await page.evaluate(() => performance.now())
    await typed('gart')
    return page.evaluate(from => window.load.still(from).longest, from)
  })
  await results.step('Vorschläge schließen', async () => { await page.keyboard.press('Escape'); for (let i = 0; i < 7; i++) await page.keyboard.press('Backspace') })
  await step('Schnellöffner auf (ms)', () => page.evaluate(async () => (await window.load.drawn('#quick-list', () => document.getElementById('quick-open').click())).ms))
  for (const text of ['g', 'gart', 'garten übersicht']) {
    await step(`Schnellöffner: ${text} (ms)`, () => page.evaluate(async text => (await window.load.drawn('#quick-list', () => window.load.type(document.getElementById('quick-input'), text))).ms, text))
  }
  await results.step('Schnellöffner zu', () => page.locator('#quick-close').click())

  await step('Neue Notiz von einem anderen Gerät: Seite steht still (ms)', async () => {
    const from = await page.evaluate(() => performance.now())
    const [new_, path] = [crypto.randomUUID(), `Messung/Neu ${kind}.md`]
    line.send({ t: 'create', id: new_, path })
    // It may take a while until the page gets to it, and then nothing answers.
    let blocked, before = -1
    for (let i = 0; i < 3 || blocked !== before; i++) {
      await sleep(2000)
      before = blocked
      blocked = (await page.evaluate(from => window.load.still(from), from)).blocked
    }
    await line.ask('delete', new_)
    return blocked
  })
  await step('Umbenennen mit 200 Links, bis die Seite es meldet (ms)', async () => {
    await page.evaluate(hash => { location.hash = hash }, at('hub'))
    await page.locator('#title', { hasText: 'Viel verlinkt' }).waitFor()
    await page.locator('#rename').click()
    await page.locator('#name-input').fill('Messung/Oft verlinkt')
    const from = performance.now()
    await page.locator('#name-ok').click()
    await page.locator('#toast-text', { hasText: 'angepasst' }).waitFor()
    return since(from)
  })
  await results.step('Zurück benannt', async () => {
    await page.locator('#toast-action').click({ timeout: 5000 }).catch(() => line.ask('rename', id('hub'), { path: MARKS.hub }))
    await page.locator('#title', { hasText: 'Viel verlinkt' }).waitFor()
    await until(() => document.getElementById('status').textContent.includes('Alles auf dem Server'))
  })
  line.close()
  await results.step('Server aus', async () => { await server.stop(); await page.locator('#status', { hasText: 'Keine Verbindung' }).waitFor() })
  await server.start()
  await step('Wieder verbunden (ms)', async () => {
    const from = performance.now()
    let bytes = 0
    page.on('websocket', socket => socket.on('framereceived', ({ payload }) => { bytes += payload.length }))
    await page.evaluate(() => { dispatchEvent(new Event('online')) })
    await until(() => document.getElementById('status').textContent.includes('Alles auf dem Server'))
    results.set('Wieder verbunden: empfangen (MB)', Math.round(bytes / 1e4) / 100)
    return since(from)
  })
  await limited(context.close(), 30_000).catch(() => context.browser()?.close())
}

// --- What took the time

async function explain(cdp, name) {
  const { profile } = await cdp.send('Profiler.stop')
  await mkdir(options.profile, { recursive: true })
  await writeFile(join(options.profile, `${name.replace(/[^\p{L}\p{N}-]+/gu, '_')}.cpuprofile`), JSON.stringify(profile))
  const nodes = new Map(profile.nodes.map(n => [n.id, { ...n, self: 0 }]))
  for (const [i, id] of profile.samples.entries()) nodes.get(id).self += profile.timeDeltas[i] / 1000
  const own = new Map(), all = new Map()
  const add = (map, key, ms) => map.set(key, (map.get(key) ?? 0) + ms)
  /** `trail`: a function that calls itself counts once. */
  const visit = (node, trail) => {
    const { functionName, url, lineNumber } = node.callFrame
    const key = `${functionName || '(anonymous)'}${url ? ` ${url.split('/').pop()}:${lineNumber + 1}` : ''}`
    let sum = node.self
    const inner = trail.includes(key) ? trail : [...trail, key]
    for (const child of node.children ?? []) sum += visit(nodes.get(child), inner)
    add(own, key, node.self)
    if (inner !== trail) add(all, key, sum)
    return sum
  }
  visit(nodes.get(profile.nodes[0].id), [])
  const top = (map, n) => [...map].filter(([key]) => !/^\((root|program|idle)\)/.test(key)).sort((a, b) => b[1] - a[1]).slice(0, n).map(([key, ms]) => `${Math.round(ms)} ${key}`)
  console.log(`    alone:  ${top(own, 8).join('  |  ')}\n    in all: ${top(all, 14).join('  |  ')}`)
}

// --- Results

function shown(value) {
  if (value?.stopped) return `> ${value.stopped} s, abgebrochen`
  if (value?.failed) return `Fehler: ${value.failed}`
  return typeof value === 'object' ? JSON.stringify(value) : typeof value === 'number' ? value.toLocaleString('de') : String(value)
}
/** One table for each kind of device: what was measured, and a column for each size. */
function show(runs) {
  for (const group of new Set(runs.map(r => `${r.device}${r.mode ? ` (${r.mode})` : ''}`))) {
    const own = runs.filter(r => `${r.device}${r.mode ? ` (${r.mode})` : ''}` === group)
    const sizes = [...new Set(own.map(r => r.notes))].sort((a, b) => a - b)
    const names = [...new Set(own.flatMap(r => Object.keys(r.values)))].filter(name => !['Treffer', 'Neues Gerät: Verlauf'].includes(name))
    console.log(`\n## ${group}\n\n| | ${sizes.map(n => `${n.toLocaleString('de')} Notizen`).join(' | ')} |\n| --- |${' ---: |'.repeat(sizes.length)}`)
    for (const name of names) {
      const cells = sizes.map(size => {
        const values = own.filter(r => r.notes === size).map(r => r.values[name]).filter(v => v !== undefined)
        const numbers = values.filter(v => typeof v === 'number')
        return numbers.length > values.length / 2 ? shown(middle(numbers)) : shown(values[0] ?? '')
      })
      console.log(`| ${name} | ${cells.join(' | ')} |`)
    }
  }
}

const runs = options.json && existsSync(options.json) ? JSON.parse(await readFile(options.json, 'utf8')) : []
if (!options.show) {
  if (!vaults.length) throw new Error('node measure.mjs <folder with notes> ...')
  const kinds = options.device.split(',')
  for (let round = 0; round < Number(options.repeat); round++) {
    for (const vault of vaults) {
      const server = new Server(await mkdtemp(join(options.work, 'vault-last-')))
      try {
        await cp(vault, server.notes, { recursive: true, preserveTimestamps: true })
        const notes = (await readdir(vault, { recursive: true })).filter(name => /\.(md|base)$/.test(name)).length
        const measure = async (device, work) => {
          console.log(`\n${notes.toLocaleString('de')} Notizen, ${device}`)
          const results = new Results({ notes })
          Object.assign(results.values, await conditions())
          console.log(`  ${JSON.stringify(results.values)}`)
          await work(results)
          runs.push({ notes, device, mode: options.mode, at: new Date().toISOString(), profiled: Boolean(options.profile) || undefined, values: results.values })
          if (options.json) await writeFile(options.json, JSON.stringify(runs, null, 1))
        }
        let started = false
        const start = () => { started = true; return server.start() }
        if (kinds.includes('server')) await measure('server', async results => measureServer(server, results, await start()))
        for (const kind of ['desktop', 'phone']) {
          if (!kinds.includes(kind)) continue
          if (!started) { await start(); await server.indexed() }
          await measure(kind, results => measureDevice(server, results, kind))
        }
      } catch (error) {
        console.error(error)
        process.exitCode = 1
      }
      await server.stop()
      await rm(server.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })
    }
  }
}
show(runs)
process.exit()
