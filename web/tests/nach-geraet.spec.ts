import { chromium, Page } from '@playwright/test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, Server, test } from './fixture'
import { device, editor, has, openAt, openNote, saved, status, stored, text, wake, wire } from './page'

test.skip(({ isMobile }) => isMobile)
const pause = (ms: number) => new Promise(ok => setTimeout(ok, ms))
const insert = (page: Page, what: string, name = 'Schlafdruck') => page.evaluate(([n, w]) => (window as any).vault.getNote(n).insert(0, w), [name, what])
const failOnce = (page: Page) => page.evaluate(() => {
  const add = IDBObjectStore.prototype.add
  IDBObjectStore.prototype.add = function (...a) { IDBObjectStore.prototype.add = add; const r = add.apply(this, a as any); this.transaction.abort(); return r }
})

test('G1 after one failed write the page does not say for good that the device cannot store', async ({ page, server }) => {
  test.setTimeout(60_000)
  await server.start()
  await openAt(page, server)
  await saved(page)
  await failOnce(page)
  await insert(page, 'Einmal ')
  await expect(status(page)).toContainText('kann nichts speichern')
  for (let i = 0; i < 10; i++) { await insert(page, `${i} `); await pause(300) }
  await pause(5000)
  const kept = await page.evaluate(async () => {
    const name = (await indexedDB.databases()).find(d => d.name !== 'vault-meta')!.name!
    const db = await new Promise<IDBDatabase>(ok => { const r = indexedDB.open(name); r.onsuccess = () => ok(r.result) })
    const all = await new Promise<any[]>(ok => { const r = db.transaction('updates').objectStore('updates').getAll(); r.onsuccess = () => ok(r.result) })
    db.close()
    return { entries: all.length, pending: all.filter(e => e.pending).length }
  })
  console.log('G1:', await status(page).textContent(), kept)
  await expect(status(page)).not.toContainText('kann nichts speichern')
})

test('G2 after one failed write a window still sends what a closed one left behind', async ({ page, context, server }) => {
  test.setTimeout(60_000)
  await server.start()
  await openAt(page, server)
  await saved(page)
  await failOnce(page)
  await insert(page, 'Einmal ')
  await pause(1000)
  const second = await context.newPage()
  const line = await wire(second)
  await openAt(second, server)
  await saved(second)
  await line.cut()
  await insert(second, 'Hinterlassen ')
  await stored(second)
  await second.close()
  await pause(15_000)
  const file = await readFile(join(server.notes, 'Schlafdruck.md'), 'utf8')
  console.log('G2:', await status(page).textContent(), '| on server', file.includes('Hinterlassen'))
  expect(file).toContain('Hinterlassen')
})

test('G3 a browser that forbids websites to store anything still shows the notes', async ({ server }) => {
  await server.start()
  const dir = await mkdtemp(join(tmpdir(), 'vault-profil-'))
  await mkdir(join(dir, 'Default'))
  await writeFile(join(dir, 'Default/Preferences'), JSON.stringify({ profile: { default_content_setting_values: { cookies: 2 } } }))
  const context = await chromium.launchPersistentContext(dir, { headless: true, channel: 'chromium' })
  try {
    const page = await context.newPage()
    const errors: string[] = []
    page.on('pageerror', e => errors.push(e.message))
    await page.goto(server.url)
    await pause(4000)
    console.log('G3:', JSON.stringify(await page.locator('body').innerText()).slice(0, 200), errors)
    await expect(page.locator('#entries a').first()).toBeAttached()
  } finally { await context.close(); await rm(dir, { recursive: true, force: true }) }
})

test('G4 a reload asks before it loses a letter, and only then', async ({ page, server }) => {
  test.setTimeout(120_000)
  await server.start()
  await openAt(page, server)
  await saved(page)
  await page.evaluate(() => navigator.serviceWorker.ready)
  let asked = 0, code = 0x4e00, silent = 0, warned = 0
  page.on('dialog', d => { asked++; void d.accept() })
  for (let i = 0; i < 60; i++) {
    const chars = Array.from({ length: 6 }, () => String.fromCharCode(code++))
    await editor(page).focus()
    await page.keyboard.press('Control+End')
    asked = 0
    await page.keyboard.type(chars.join(''))
    await page.reload()
    await expect(editor(page)).toBeVisible()
    await saved(page)
    const here = (await text(page, 'Schlafdruck'))!
    if (chars.some(c => !here.includes(c))) asked ? warned++ : silent++
  }
  console.log(`G4: letters lost without a question in ${silent} of 60 rounds, after a question in ${warned}`)
  expect(silent).toBe(0)
})

test('G5 one failed write of an answer does not leave a change "only on this device" for good', async ({ page, server }) => {
  test.setTimeout(60_000)
  await server.start()
  await openAt(page, server)
  await saved(page)
  // Not the edit, but the note that the server has it.
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function (...a) { IDBObjectStore.prototype.put = put; const r = put.apply(this, a as any); this.transaction.abort(); return r }
  })
  await insert(page, 'Einmal ')
  await pause(15_000)
  const file = await readFile(join(server.notes, 'Schlafdruck.md'), 'utf8')
  console.log('G5:', await status(page).textContent(), '| on server', file.includes('Einmal'))
  expect(file).toContain('Einmal')
  await expect(status(page)).not.toContainText('nur auf diesem Gerät')
})

for (const load of ['one edit', 'typing'] as const) test(`G6 nothing is stuck when the browser closes the database in the middle of a write: ${load}`, async ({ page, server }, { repeatEachIndex }) => {
  test.setTimeout(90_000)
  await server.start()
  await openAt(page, server)
  await saved(page)
  const cdp = await page.context().newCDPSession(page)
  let stuck = 0, lost = 0, rounds = 0
  for (let i = 0; i < 8; i++) {
    rounds++
    const words: string[] = []
    const clear = () => cdp.send('Storage.clearDataForOrigin', { origin: server.url, storageTypes: 'indexeddb' })
    if (load === 'one edit') { words.push(`r${i};`); await Promise.all([insert(page, `r${i};`), clear()]) }
    else {
      const all = Promise.all(Array.from({ length: 40 }, async (_, k) => { await pause(k * 5); const w = `r${i}.${k};`; words.push(w); await insert(page, w) }))
      await pause(20 + i * 20)
      await clear()
      await all
    }
    await pause(5000)
    const file = await readFile(join(server.notes, 'Schlafdruck.md'), 'utf8')
    const gone = words.filter(w => !file.includes(w))
    lost += gone.length
    if ((await status(page).textContent())!.includes('Speichert')) stuck++
  }
  console.log(`G6 ${load}: "Speichert" still there after 5 s in ${stuck} of ${rounds} rounds, ${lost} edits never sent |`, await status(page).textContent())
  expect({ stuck, lost }).toEqual({ stuck: 0, lost: 0 })
})

test('G7 a rename that changes more than a thousand notes is not reported as a broken connection', async ({ page, server }) => {
  test.setTimeout(120_000)
  await Promise.all(Array.from({ length: 1100 }, (_, i) => writeFile(join(server.notes, `Blatt ${i}.md`), `Siehe [[Schlafdruck]] ${i}\n`)))
  await server.start()
  let sockets = 0
  page.on('websocket', () => sockets++)
  await openAt(page, server)
  await expect(status(page)).toContainText('Alles auf dem Server', { timeout: 60_000 })
  const before = sockets
  await page.locator('#rename').click()
  await page.locator('#name-input').fill('Neuer Name')
  await page.locator('#name-ok').click()
  await expect(page.locator('#title')).toHaveText('Neuer Name', { timeout: 30_000 })
  await pause(3000)
  const toast = await page.locator('#toast').isVisible() ? await page.locator('#toast-text').textContent() : ''
  await expect(status(page)).toContainText('Alles auf dem Server', { timeout: 60_000 })
  console.log(`G7: message "${toast}", new connections ${sockets - before}`)
  expect(toast).toBe('')
})
