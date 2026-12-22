import { Page } from '@playwright/test'
import { appendFile, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import * as Y from 'yjs'
import { expect, Server, test } from './fixture'
import { editor, has, openAt, openNote, saved, text, type, wake, wire } from './page'

// Browser, server, database and folder together. The size of the screen makes no difference here.
test.skip(({ isMobile }) => isMobile)

const NAMES = ['Eins', 'Zwei', 'Drei']
const pause = (ms: number) => new Promise(ok => setTimeout(ok, ms))
const inFile = (server: Server, name: string) => readFile(join(server.notes, `${name}.md`), 'utf8').catch(() => undefined)

/** Small and repeatable random numbers. */
function random(seed: number) {
  return (n: number) => {
    seed = seed + 0x6d2b79f5 | 0
    let x = Math.imul(seed ^ seed >>> 15, 1 | seed)
    x = x + Math.imul(x ^ x >>> 7, 61 | x) ^ x
    return ((x ^ x >>> 14) >>> 0) % n
  }
}

/**
 * Puts the cursor at the start of a random line, or selects one of the first words, which may be deleted.
 * Not at the end: there somebody else may be in the middle of a marker, and nobody can say whose next letter comes first.
 */
const place = (page: Page, pick: number, word: boolean) => page.evaluate(([pick, word]) => {
  const [[view]] = [...(window as any).vault.live]
  const { doc } = view.state
  const words = [...doc.toString().matchAll(/Wort\d+ /g)]
  const line = doc.line(pick % doc.lines + 1)
  const found = words[pick % (words.length || 1)]
  view.focus()
  view.dispatch({ selection: word && found ? { anchor: found.index, head: found.index + found[0].length } : { anchor: line.from } })
  return Boolean(word && found)
}, [pick, word] as const)

test('three devices, connections that break and a killed server leave one text everywhere', async ({ browser, server }, { repeatEachIndex }) => {
  test.setTimeout(90_000)
  const words = Array.from({ length: 40 }, (_, i) => `Wort${i} ${i % 5 === 4 ? '\n' : ''}`).join('')
  for (const name of NAMES) await writeFile(join(server.notes, `${name}.md`), words)
  await server.start()
  const typed: string[] = []

  const devices = await Promise.all([0, 1, 2].map(async n => {
    const context = await browser.newContext()
    const page = await context.newPage()
    const line = await wire(page)
    await openAt(page, server, NAMES[n])
    await saved(page)
    await page.evaluate(() => navigator.serviceWorker.ready)
    const next = random(repeatEachIndex * 3 + n)
    const cut = async () => { await line.cut(); await context.setOffline(true) }
    const join = async () => { await context.setOffline(false); await line.join() }
    return { page, line, async work() {
      for (let i = 0; i < 45; i++) {
        const what = next(12)
        if (what === 0) await (line.connected ? cut() : join())
        else if (what === 1) await openNote(page, NAMES[next(3)])
        else if (what === 2 && await place(page, next(1000), true)) await page.keyboard.press('Delete')
        else {
          const marker = `<${n}:${i}>`
          await place(page, next(1000), false)
          await page.keyboard.type(marker, { delay: next(3) * 15 })
          typed.push(marker)
        }
        // The first device closes and opens its page without a connection.
        if (n === 0 && i === 25) {
          if (line.connected) await cut()
          await expect(page.locator('#status')).not.toContainText('Speichert')
          await page.reload()
          await expect(editor(page)).toBeVisible()
        }
        await pause(next(200))
      }
      if (!line.connected) await join()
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
  await Promise.all(devices.map(d => d.work()))
  working = false
  await kills
  for (const { page } of devices) { await wake(page); await saved(page) }

  const all = async (read: (name: string) => Promise<string | undefined>) => Promise.all(NAMES.map(read))
  const first = await all(name => text(devices[0].page, name))
  for (const { page } of devices) await expect.poll(() => all(name => text(page, name))).toEqual(first)
  await expect.poll(() => all(name => inFile(server, name)), { timeout: 15_000 }).toEqual(first)

  const together = first.join('')
  expect(typed.length).toBeGreaterThan(60)
  expect(typed.filter(marker => together.split(marker).length !== 2)).toEqual([])
  expect(together.match(/<\d:\d+>/g)).toHaveLength(typed.length)

  await server.stop()
  const db = new DatabaseSync(server.database())
  const rows = db.prepare('SELECT path, state FROM docs').all() as { path: string; state: Uint8Array }[]
  db.close()
  expect(await all(async name => {
    const doc = new Y.Doc()
    Y.applyUpdate(doc, rows.find(r => r.path === `${name}.md`)!.state)
    return doc.getText('md').toString()
  })).toEqual(first)
})

test('the folder and an open page follow each other', async ({ page, server }) => {
  await server.start()
  await openAt(page, server)
  await saved(page)
  const file = join(server.notes, 'Schlafdruck.md')
  await appendFile(file, 'Von außen.\n')
  await expect(editor(page)).toContainText('Von außen.', { timeout: 10_000 })
  await type(page, 'Aus dem Browser')
  await expect.poll(() => inFile(server, 'Schlafdruck'), { timeout: 10_000 }).toBe(await text(page, 'Schlafdruck'))

  await rename(file, join(server.notes, 'Müdigkeit.md'))
  await expect(page.locator('#title')).toHaveText('Müdigkeit', { timeout: 10_000 })
  await page.keyboard.type('!')
  await has(page, 'Müdigkeit', 'Aus dem Browser!')
  await expect.poll(() => inFile(server, 'Müdigkeit'), { timeout: 10_000 }).toContain('Aus dem Browser!')
  expect(await inFile(server, 'Schlafdruck')).toBeUndefined()
})
