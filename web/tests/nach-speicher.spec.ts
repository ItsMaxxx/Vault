import { Page } from '@playwright/test'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import * as Y from 'yjs'
import { expect, Server, test } from './fixture'
import { editor, openAt, openNote, saved, status, text, wake, wire } from './page'

// The random test of the review before, on devices whose storage fails at random: writes that abort, and a database
// that the browser closes and empties. Every single character exists only once, so a lost or doubled one is noticed.
// NACH_FAIL is the share of writes that fail, in percent.
const FAIL = Number(process.env.NACH_FAIL ?? 15)
test.skip(({ isMobile }) => isMobile)

/** Nothing is waiting any more, whether the device can store or not. */
const SETTLED = /^(Alles auf dem Server|Dieses Gerät kann nichts speichern)( · geöffnet in \d+ ms)?$/
const NAMES = ['Eins', 'Zwei', 'Drei']
const STEPS = Number(process.env.NACH_STEPS ?? 45)
const pause = (ms: number) => new Promise(ok => setTimeout(ok, ms))
const inFile = (server: Server, name: string) => readFile(join(server.notes, `${name}.md`), 'utf8').catch(() => undefined)

function random(seed: number) {
  return (n: number) => {
    seed = seed + 0x6d2b79f5 | 0
    let x = Math.imul(seed ^ seed >>> 15, 1 | seed)
    x = x + Math.imul(x ^ x >>> 7, 61 | x) ^ x
    return ((x ^ x >>> 14) >>> 0) % n
  }
}

type Where = 'end' | 'start' | 'any'
const place = (page: Page, pick: number, where: Where) => page.evaluate(([pick, where]) => {
  const [[view]] = [...(window as any).vault.live]
  const { doc } = view.state
  const line = doc.line(pick % doc.lines + 1)
  let at = where === 'end' ? line.to : where === 'start' ? line.from : pick % (doc.length + 1)
  // Not between the halves of a character, which a keyboard cannot do either.
  if (/[\udc00-\udfff]/.test(doc.sliceString(at, at + 1))) at--
  view.focus()
  view.dispatch({ selection: { anchor: at } })
}, [pick, where] as const)

/** Deletes up to 12 characters of a line and returns them, in one step, so that nothing can come in between. */
const cutOut = (page: Page, pick: number) => page.evaluate(pick => {
  const [[view]] = [...(window as any).vault.live]
  const { doc } = view.state
  const line = doc.line(pick % doc.lines + 1)
  const chars = [...line.text]
  if (!chars.length) return ''
  const from = pick % chars.length
  const gone = chars.slice(from, from + 1 + pick % 12).join('')
  const start = line.from + chars.slice(0, from).join('').length
  view.dispatch({ changes: { from: start, to: start + gone.length }, userEvent: 'delete.selection' })
  return gone
}, pick)

for (const where of ['end', 'any'] as const) test(`no character is lost or doubled while the storage of the devices fails, typed at: ${where}`, async ({ browser, server }, { repeatEachIndex }) => {
  test.setTimeout(240_000)
  // Every third one lies outside of the first 65536 and has two halves in JavaScript, like an emoji.
  let next = 0
  const unique = () => { const n = next++; return String.fromCodePoint(n % 3 ? 0x4e00 + n : 0x20000 + n) }
  const initial = NAMES.map(() => Array.from({ length: 8 }, () => Array.from({ length: 12 }, unique).join('')).join('\n') + '\n')
  for (const [i, name] of NAMES.entries()) await writeFile(join(server.notes, `${name}.md`), initial[i])
  await server.start()
  const typed: { by: number; chars: string[] }[] = []
  const deleted = new Set<string>()
  /** Typed directly before a reload. */
  const hurried = new Set<string>()
  let reloads = 0, cuts = 0, emptied = 0, failed = 0

  // Four windows on three devices; the last one shares its browser with the first and has a slow line.
  const contexts = await Promise.all([0, 1, 2].map(() => browser.newContext()))
  const windows = await Promise.all([0, 1, 2, 3].map(async n => {
    const page = await contexts[n % 3].newPage()
    const line = await wire(page)
    await page.addInitScript(fail => {
      const w = window as any
      w.failing = fail
      w.failed = 0
      for (const name of ['add', 'put'] as const) {
        const original = IDBObjectStore.prototype[name]
        IDBObjectStore.prototype[name] = function (...a: any) {
          const r = original.apply(this, a)
          if (Math.random() * 100 < w.failing && this.transaction.db.name !== 'vault-meta') { w.failed++; this.transaction.abort() }
          return r
        } as any
      }
    }, FAIL)
    const seed = random(repeatEachIndex * 4 + n + 1000)
    if (n === 3) {
      line.fromServer = m => { const s = line.socket!; setTimeout(() => s.send(m), 250); return false }
    }
    await openAt(page, server, NAMES[n % 3])
    await expect(status(page)).toHaveText(SETTLED, { timeout: 15_000 })
    await page.evaluate(() => navigator.serviceWorker.ready)
    return { page, line, n, async work() {
      for (let i = 0; i < STEPS; i++) {
        const what = seed(15)
        if (what === 0) { cuts++; await (line.connected ? line.cut() : line.join()) }
        else if (what === 1) await openNote(page, NAMES[seed(3)])
        else if (what === 14) {
          if (seed(2)) continue
          emptied++
          const cdp = await page.context().newCDPSession(page)
          await cdp.send('Storage.clearDataForOrigin', { origin: server.url, storageTypes: 'indexeddb' })
          await cdp.detach()
          await pause(2500)
        } else if (what === 2) for (const c of await cutOut(page, seed(100_000))) deleted.add(c)
        else {
          const chars = Array.from({ length: 2 + seed(6) }, unique)
          await place(page, seed(100_000), where)
          await page.keyboard.type(chars.join(''), { delay: seed(3) * 15 })
          typed.push({ by: n, chars })
        }
        // Immediately after the last key, whatever is going on. With PRUEF_WAIT only when the page says that it has stored everything.
        if (what === 3) {
          // What only this window knows is lost with it, and the page says so. So only reload when nothing is left.
          const clean = await expect.poll(async () => /Speichert|nur auf diesem|Keine Verbindung|Verbinde/.test((await status(page).textContent())!), { timeout: 3000 }).toBe(false).then(() => true, () => false)
          if (!clean) continue
          reloads++
          failed += await page.evaluate(() => (window as any).failed)
          for (const c of typed.at(-1)!.by === n ? typed.at(-1)!.chars : typed.findLast(t => t.by === n)!.chars) hurried.add(c)
          await page.reload()
          await expect(editor(page)).toBeVisible({ timeout: 15_000 })
        }
        await pause(seed(200))
      }
      if (!line.connected) await line.join()
    } }
  }))

  let working = true
  const kills = (async () => {
    while (working) {
      await pause(3000)
      await server.kill()
      await pause(500)
      await server.start()
    }
  })()
  await Promise.all(windows.map(w => w.work()))
  working = false
  await kills
  for (const { page } of windows) { failed += await page.evaluate(() => { const w = window as any; w.failing = 0; return w.failed }) }
  for (const { page } of windows) { await wake(page); await expect(status(page)).toHaveText(SETTLED, { timeout: 40_000 }) }
  await pause(1000)

  const all = async (read: (name: string) => Promise<string | undefined>) => Promise.all(NAMES.map(read))
  const first = await all(name => text(windows[0].page, name))
  const apart: string[] = []
  for (const { page, n } of windows) {
    await expect.poll(() => all(name => text(page, name)), { timeout: 10_000 }).toEqual(first).catch(() => apart.push(`window ${n}`))
  }
  await expect.poll(() => all(name => inFile(server, name)), { timeout: 15_000 }).toEqual(first).catch(() => apart.push('files'))

  // After a reload nobody lacks anything.
  for (const { page, n } of windows) {
    await page.addInitScript(() => { (window as any).failing = 0 })
    await page.reload()
    await expect(status(page)).toContainText('Alles auf dem Server', { timeout: 15_000 })
    if (JSON.stringify(await all(name => text(page, name))) !== JSON.stringify(first)) apart.push(`window ${n} after a reload`)
  }
  // And now everything is stored.
  for (const { page, line, n } of windows) {
    line.connected = false
    await page.reload()
    await expect(editor(page)).toBeVisible({ timeout: 15_000 })
    if (JSON.stringify(await all(name => text(page, name))) !== JSON.stringify(first)) apart.push(`storage of window ${n}`)
  }
  await server.stop()
  const db = new DatabaseSync(server.database())
  const rows = db.prepare('SELECT path, state FROM docs').all() as { path: string; state: Uint8Array }[]
  db.close()
  const stored = await all(async name => {
    const doc = new Y.Doc()
    Y.applyUpdate(doc, rows.find(r => r.path === `${name}.md`)!.state)
    return doc.getText('md').toString()
  })
  if (JSON.stringify(stored) !== JSON.stringify(first)) apart.push('database')

  const together = [...first.join('')].filter(c => c !== '\n')
  const amount = new Map<string, number>()
  for (const c of together) amount.set(c, (amount.get(c) ?? 0) + 1)
  const expected = [...initial.join('').replaceAll('\n', ''), ...typed.flatMap(t => t.chars)]
  const lost = expected.filter(c => !amount.has(c) && !deleted.has(c))
  const doubled = [...amount].filter(([, n]) => n > 1).map(([c]) => c)
  const back = [...deleted].filter(c => amount.has(c))
  const strange = together.filter(c => !expected.includes(c))
  // The first text keeps its order.
  const order = [...initial.join('')].filter(c => amount.has(c) && c !== '\n').join('') === together.filter(c => initial.join('').includes(c)).join('')

  // The explanation of the authors: letters of somebody else stand inside a marker. Its own letters keep their order.
  const at = new Map(together.map((c, i) => [c, i]))
  const owner = new Map(typed.flatMap(t => t.chars.map(c => [c, t.by] as const)))
  let split = 0, wrongOrder = 0, ownInside = 0
  for (const { by, chars } of typed) {
    const places = chars.filter(c => at.has(c)).map(c => at.get(c)!)
    if (places.some((p, i) => i && p < places[i - 1])) wrongOrder++
    if (places.length < 2) continue
    const inside = together.slice(places[0], places.at(-1)! + 1).filter(c => !chars.includes(c))
    if (inside.length) split++
    if (inside.length && inside.every(c => owner.get(c) === by)) ownInside++
  }
  console.log(`${where} ${repeatEachIndex}: ${expected.length} characters, ${typed.length} markers, ${deleted.size} deleted, ${reloads} reloads, ${cuts} cuts, ${failed} failed writes, emptied ${emptied} times, `
    + `lost ${lost.length} (directly before a reload ${lost.filter(c => hurried.has(c)).length}), doubled ${doubled.length}, back ${back.length}, strange ${strange.length}, order ${order}, split markers ${split} (only own letters inside ${ownInside}, wrong order ${wrongOrder}), apart [${apart}]`)
  expect({ lost, doubled, back, strange, order, wrongOrder, apart }).toEqual({ lost: [], doubled: [], back: [], strange: [], order: true, wrongOrder: 0, apart: [] })
})
