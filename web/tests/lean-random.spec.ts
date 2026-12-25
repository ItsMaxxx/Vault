import { Browser, Page } from '@playwright/test'
import { DatabaseSync } from 'node:sqlite'
import * as Y from 'yjs'
import { expect, Server, test } from './fixture'
import { settled, shrink } from './lean'
import { openAt, saved, wire, write } from './page'

// Devices with all notes and with only some of them, all of them writing, renaming, deleting, changing their mind and losing the connection.
// In the end everybody has the same, and nothing that was written is missing. More of them: SEEDS=4,5,6.
test.skip(({ isMobile }) => isMobile)

function random(seed: number) {
  let state = seed * 7919
  return (n: number) => { state = Math.imul(state ^ state >>> 13, 0x5bd1e995) + 0x3c6ef372 | 0; return ((state ^ state >>> 15) >>> 0) % n }
}

/** Does something at random in the page without waiting for it. Returns what it was, and what was written where. */
function change([seed, name]: [number, string]) {
  const v = (window as any).vault, w = window as any
  const below = (n: number) => { seed = seed + 0x6d2b79f5 | 0; let x = Math.imul(seed ^ seed >>> 15, 1 | seed); x = x + Math.imul(x ^ x >>> 7, 61 | x) ^ x; return ((x ^ x >>> 14) >>> 0) % n }
  const one = <T>(list: T[]) => list[below(list.length)]
  const did: string[] = [], written: [string, string][] = [], purged: string[] = []
  const all = [...v.notes.values()] as any[]
  const quiet = (p: Promise<unknown>) => p.catch(() => {})
  w.gone ??= []
  for (let i = 0; i < 1 + below(4); i++) {
    const note = one(all), what = below(30)
    if (!note || what < 2) {
      const path = `${one(['', 'Neu/', 'A/'])}${name} ${i}.md`
      const now = v.create(path)
      v.textOf(now).insert(0, `${name}.${i}# #neu/${below(3)} [[Notiz ${below(30)}]]\n`)
      written.push([now.id, `${name}.${i}#`])
      did.push(`new ${path}`)
    } else if (what < 16) {
      if (!note.loaded) { did.push(`fetch ${note.path}`); quiet(v.fetchText(note)); continue }
      const text = v.textOf(note), marker = `${name}.${i}#`
      // Not in the middle of another one.
      const starts = [0, ...[...text.toString().matchAll(/\n/g)].map(m => m.index + 1)]
      text.insert(one(starts), one([marker, `${marker}\n[[Notiz ${below(30)}]] #Tag/${below(4)}\n`, `${marker} Zimtstern `]))
      written.push([note.id, marker])
      did.push(`edit ${note.path}`)
    } else if (what < 18) { const path = `${one(['', 'A/', 'B b/'])}Name ${below(20)}.md`; did.push(`rename ${note.path} ${path}`); quiet(v.request('rename', note.id, { path })) }
    else if (what < 20) { did.push(`delete ${note.path}`); w.gone.push(note.id); quiet(v.request('delete', note.id)) }
    else if (what < 22 && w.gone.length) { did.push('restore'); quiet(v.request('restore', one(w.gone))) }
    else if (what < 23 && w.gone.length) { const id = one(w.gone) as string; did.push(`purge ${id}`); purged.push(id); quiet(v.request('purge', id)) }
    else if (what < 27) { Object.assign(v.KEEP, { notes: below(6), rests: -1000 }); did.push(`tidy ${v.KEEP.notes}`); quiet(v.tidy()) }
    else if (what < 28) { const list = v.choice.notes.length ? [] : [note.id]; did.push(`keep ${list.length}`); quiet(v.choose({ notes: list })) }
    else { const mode = one(['lean', 'lean', 'whole']); did.push(mode); quiet(v.choose({ mode })) }
  }
  return { did, written, purged }
}

async function open(browser: Browser, server: Server, mode: string) {
  const context = await browser.newContext()
  const start = async () => {
    const page = await context.newPage()
    const errors: string[] = []
    page.on('pageerror', e => errors.push(e.message))
    page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource|ERR_|WebSocket/.test(m.text())) errors.push(m.text()) })
    const line = await wire(page)
    await openAt(page, server, 'Notiz 1')
    return { page, line, errors }
  }
  const first = await start()
  await saved(first.page)
  await first.page.evaluate(() => navigator.serviceWorker.ready)
  await first.page.evaluate(mode => (window as any).vault.choose({ mode }), mode)
  return { first, start }
}

const QUERIES = ['notiz', 'zimtstern', 'wort7', 'grün -zimtstern', 'tag:neu', '#tag', 'path:neu', 'notiz 1 OR zimtstern', '"notiz 2"', 'a', 'gibtesnicht']
async function found(page: Page, input: string) {
  if (!await page.locator('#list').isVisible()) await page.locator('#menu').click()
  await page.locator('#filter').fill(input)
  await expect(page.locator('#entries')).not.toContainText('Der Server')
  return page.locator('#entries').innerText()
}

for (const seed of (process.env.SEEDS ?? '1,2,3').split(',').map(Number)) {
  test(`whole and lean devices end with the same, ${seed}`, async ({ browser, server }) => {
    test.setTimeout(240_000)
    const below = random(seed)
    for (let i = 0; i < 30; i++) await write(server, `${i % 3 ? '' : 'A/'}Notiz ${i}.md`, `# Notiz ${i}\nWort${i % 9} grün [[Notiz ${(i * 7) % 30}]] #Tag/${i % 4}\n${i % 5 ? '' : `\n![[Notiz ${i + 1}]]\n`}`)
    await server.start()
    const [lean, whole, other] = [await open(browser, server, 'lean'), await open(browser, server, 'whole'), await open(browser, server, 'lean')]
    const windows = [lean.first, whole.first, other.first, await other.start()]
    const written: [id: string, marker: string][] = [], purged = new Set<string>()
    const log: string[] = []
    for (let round = 0; round < 40; round++) {
      for (const [i, { page, line, errors }] of windows.entries()) {
        if (!below(5)) await (line.connected ? line.cut() : line.join())
        const now = await page.evaluate(change, [seed * 1e6 + round * 10 + i, `w${i}r${round}`] as [number, string])
        written.push(...now.written)
        for (const id of now.purged) purged.add(id)
        log.push(`${round} ${i}${line.connected ? '' : ' offline'}: ${now.did.join(', ')}`)
        if (!below(15)) {
          await expect(page.locator('#status')).not.toContainText('Speichert')
          await page.reload()
          await page.waitForFunction(() => (window as any).vault?.notes.size)
          log.push(`${round} ${i}: loaded again`)
        }
        expect(errors, log.slice(-20).join('\n')).toEqual([])
      }
      if (!below(12)) { await server.kill(); await server.start(); log.push('server killed') }
    }
    for (const { line, page } of windows) if (!line.connected) await line.join(); else await page.evaluate(() => { dispatchEvent(new Event('online')) })
    for (const { page } of windows) { await saved(page).catch(() => {}); await settled(page) }
    await lean.first.page.evaluate(() => (window as any).vault.choose({ mode: 'lean', notes: [] }))
    await whole.first.page.evaluate(() => (window as any).vault.choose({ mode: 'whole' }))
    await other.first.page.evaluate(() => (window as any).vault.choose({ mode: 'lean', notes: [] }))
    // The other window hears of it a little later.
    await expect.poll(() => windows[3].page.evaluate(() => (window as any).vault.sync.lean)).toBe(true)
    await server.stop()
    await server.start()
    for (const { page } of windows) { await page.reload(); await saved(page); await settled(page) }
    await shrink(windows[0].page, 2)

    const state = (page: Page) => page.evaluate(() => {
      const v = (window as any).vault
      return { notes: v.allNotes().map((n: any) => `${n.path} ${n.id}`), tags: v.allTags(), links: v.allNotes().map((n: any) => [n.path, v.linksTo(n).map((l: any) => [l.from.path, l.places.map((p: any) => [p.from, p.line])]).sort()]) }
    })
    const should = await state(windows[1].page)
    for (const { page } of windows) await expect.poll(async () => state(page), { timeout: 10_000 }).toEqual(should)
    for (const input of QUERIES) {
      const all = await found(windows[1].page, input)
      for (const { page } of [windows[0], windows[2]]) await expect.poll(() => found(page, input), { message: input }).toBe(all)
    }
    const texts = (page: Page) => page.evaluate(async () => {
      const v = (window as any).vault, out: Record<string, string> = {}
      for (const note of v.allNotes()) out[note.id] = await v.fetchText(note) ? v.textNow(note) : 'not here'
      return out
    })
    const all = await texts(windows[1].page)
    for (const { page } of windows) expect(await texts(page)).toEqual(all)

    // Also in the trash.
    await server.stop()
    const db = new DatabaseSync(server.database())
    const rows = db.prepare('SELECT id, deleted_at, state FROM docs').all() as { id: Uint8Array; deleted_at: number | null; state: Uint8Array }[]
    db.close()
    const stored = new Map(rows.map(r => {
      const doc = new Y.Doc()
      Y.applyUpdate(doc, r.state)
      return [Buffer.from(r.id).toString('hex'), { text: doc.getText('md').toString(), there: r.deleted_at === null }]
    }))
    const hex = (id: string) => id.replaceAll('-', '')
    expect(Object.entries(all).filter(([id, text]) => stored.get(hex(id))?.text !== text)).toEqual([])
    expect([...stored.values()].filter(s => s.there)).toHaveLength(Object.keys(all).length)
    expect(written.filter(([id, marker]) => !purged.has(id) && stored.get(hex(id))?.text.split(marker).length !== 2).map(w => w.join(' ')), log.join('\n')).toEqual([])
    expect(written.length).toBeGreaterThan(50)
  })
}
