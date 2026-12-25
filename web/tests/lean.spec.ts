import { Page } from '@playwright/test'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, Server, test } from './fixture'
import { choose, here, inStore, settled, shrink } from './lean'
import { create, device, editor, has, openAt, openNote, reveal, saved, status, stored, text, type, wire, write } from './page'

// A device that has only what it needs. Rules: docs/speichern-und-abgleich.md, "Nur was gebraucht wird".

const PULL = 1, DIFF = 17, ACK = 18
const is = (...kinds: number[]) => (m: string | Buffer) => typeof m !== 'string' && kinds.includes(m[0])
const field = (page: Page) => page.locator('#filter')
const titles = (page: Page) => page.locator('#entries a.note > span:first-child')
const title = (page: Page) => page.locator('#title')
const loaded = (page: Page, name: string) => page.evaluate(n => (window as any).vault.findNote(n)?.loaded as boolean | undefined, name)
const idOf = (page: Page, name: string) => page.evaluate(n => (window as any).vault.findNote(n)?.id as string, name)
const ask = (page: Page, t: string, id: string, more = {}) => page.evaluate(([t, id, more]) => (window as any).vault.request(t, id, more), [t, id, more] as const)
async function go(page: Page, name: string) {
  await expect.poll(() => idOf(page, name)).toBeTruthy()
  await page.evaluate(id => { location.hash = `#${(window as any).vault.sync.vault}/${id}` }, await idOf(page, name))
}
async function search(page: Page, input: string) {
  if (!await page.locator('#list').isVisible()) await page.locator('#menu').click()
  await field(page).fill(input)
}
/** Ready for the start without a connection. */
const kept = (page: Page) => page.evaluate(() => navigator.serviceWorker.ready)

/** Opens a page that has only what it needs, with nothing on it but this note. */
async function small(page: Page, server: Server, name = 'Cola') {
  await openAt(page, server, name)
  await saved(page)
  await choose(page, 'lean')
  await shrink(page)
}

test('a small vault has all notes and stores nothing new', async ({ page, server }) => {
  await server.start()
  const line = await wire(page)
  const hello: object[] = []
  line.fromPage = m => { if (typeof m === 'string' && m.includes('hello')) hello.push(JSON.parse(m)); return true }
  await openAt(page, server)
  await saved(page)
  await line.cut()
  await line.join()
  await saved(page)
  expect(hello).toEqual([{ t: 'hello', proto: 1 }, { t: 'hello', proto: 1 }])
  const store = await inStore(page)
  expect(store.meta).toEqual(['seq'])
  expect(store.texts).toEqual(await here(page))
  expect(store.rows).toBe(await page.evaluate(() => (window as any).vault.notes.size))
})

test('only what is needed stays, and the rest is known all the same', async ({ page, browser, server }) => {
  await server.start()
  const whole = await device(browser, server)
  await saved(whole)
  await settled(whole)
  const facts = (page: Page) => page.evaluate(() => {
    const v = (window as any).vault
    return [...v.known].map(([note, { links, tags, aliases, properties }]: any) => ({ path: note.path, links, tags, aliases, properties, to: v.linksTo(note).map((l: any) => l.from.path).sort() })).sort((a, b) => a.path < b.path ? -1 : 1)
  })
  const tags = (page: Page) => page.evaluate(() => (window as any).vault.allTags())
  const [all, allTags] = [await facts(whole), await tags(whole)]
  const line = await wire(page)
  await small(page, server)
  expect(await here(page)).toEqual(['Getränke/Cola'])
  await expect.poll(async () => (await inStore(page)).texts).toEqual(['Getränke/Cola'])
  expect(await facts(page)).toEqual(all)
  expect(await tags(page)).toEqual(allTags)

  let hello: any, welcome: any
  line.fromPage = m => { if (typeof m === 'string' && m.includes('hello')) hello = JSON.parse(m); return true }
  line.fromServer = m => { if (typeof m === 'string' && m.includes('"welcome"')) welcome = JSON.parse(m); return true }
  await page.reload()
  await expect(editor(page)).toBeVisible()
  await settled(page)
  expect(hello).toMatchObject({ lean: true, run: expect.any(String), since: expect.any(Number) })
  expect(welcome).toMatchObject({ partial: true, docs: [], gone: [] })
  expect(await facts(page)).toEqual(all)
  expect(await tags(page)).toEqual(allTags)
  expect(await here(page)).toEqual(['Getränke/Cola'])
  // Everything is there again without a connection, but for the texts.
  await kept(page)
  await server.stop()
  await page.reload()
  await expect(editor(page)).toBeVisible()
  await expect.poll(() => facts(page)).toEqual(all)
})

test('a note that has not come yet is never shown as an empty one', async ({ page, server }) => {
  await server.start()
  const line = await wire(page)
  await small(page, server)
  line.fromServer = m => !is(DIFF)(m)
  await go(page, 'Koffein')
  await expect(page.locator('#editor')).toHaveText('Wird geladen …')
  await expect(page.locator('.cm-editor')).toHaveCount(0)
  await expect(page.locator('#attach')).toBeHidden()
  expect(await page.evaluate(() => { try { (window as any).vault.textOf((window as any).vault.findNote('Koffein')); return 'open' } catch { return 'closed' } })).toBe('closed')
  await line.cut()
  await expect(page.locator('#editor')).toHaveText('Diese Notiz ist nicht auf diesem Gerät. Zu sehen, sobald der Server erreichbar ist.')
  await expect(page.locator('.cm-editor')).toHaveCount(0)
  line.fromServer = () => true
  await line.join()
  await expect(editor(page)).toContainText('Koffein')
  await type(page, ' Weiter.')
  await saved(page)
  await has(page, 'Koffein', 'Weiter.')
})

test('what is embedded comes with the page, and says so when it cannot', async ({ page, server }) => {
  await write(server, 'Außen.md', 'Anfang\n\n![[Innen]]\n\n![[Zweite#Teil]]\n')
  await write(server, 'Innen.md', 'Innen steht das.\n\n![[Tief]]\n')
  await write(server, 'Tief.md', 'Ganz tief.\n')
  await write(server, 'Zweite.md', 'Oben\n\n# Teil\nNur dieser Teil.\n')
  await server.start()
  const line = await wire(page)
  await small(page, server)
  await line.cut()
  await go(page, 'Außen')
  await expect(page.locator('#editor')).toContainText('nicht auf diesem Gerät')
  await line.join()
  await expect(page.locator('#editor')).toContainText('Ganz tief.')
  await expect(page.locator('#editor')).toContainText('Nur dieser Teil.')
  await settled(page)
  // Whoever has seen it still has all of it.
  await shrink(page)
  await line.cut()
  await page.reload()
  await expect(page.locator('#editor')).toContainText('Ganz tief.')
  // The page is there, but not what is new in it.
  await type(page, '\n\n![[Koffein]]\n')
  await expect(page.locator('.embed-message')).toHaveText('„Koffein“ ist nicht auf diesem Gerät. Zu sehen, sobald der Server erreichbar ist.')
  await line.join()
  await expect(page.locator('.embed-message')).toHaveCount(0)
})

test('kept for the time without a connection: a note, a folder and what is embedded in them', async ({ page, server }) => {
  await write(server, 'Reise/Plan.md', '![[Packliste]]\n')
  await write(server, 'Reise/Tag 1.md', 'Früh los.\n')
  await write(server, 'Packliste.md', 'Zahnbürste\n')
  await server.start()
  await small(page, server)
  await go(page, 'Plan')
  await expect(page.locator('#editor')).toContainText('Zahnbürste')
  await status(page).click()
  await page.getByLabel('Ordner „Reise“').check()
  await page.locator('#info-close').click()
  await go(page, 'Koffein')
  await expect(editor(page)).toContainText('Koffein')
  await status(page).click()
  await page.getByLabel('Diese Notiz („Koffein“)').check()
  await expect(page.getByLabel('Ordner „Reise“')).toBeChecked()
  await page.locator('#info-close').click()
  await expect.poll(() => here(page)).toEqual(expect.arrayContaining(['Koffein', 'Packliste', 'Reise/Plan', 'Reise/Tag 1']))
  await go(page, 'Matcha')
  await expect(editor(page)).toBeVisible()
  await page.reload()
  await settled(page)
  await shrink(page, 4).catch(() => {})
  expect(await here(page)).toEqual(expect.arrayContaining(['Koffein', 'Packliste', 'Reise/Plan', 'Reise/Tag 1']))
  // A new one in the folder comes by itself.
  await write(server, 'Reise/Tag 2.md', 'Spät zurück.\n')
  await expect.poll(() => loaded(page, 'Tag 2'), { timeout: 15_000 }).toBe(true)
  await kept(page)
  await server.stop()
  await page.reload()
  await go(page, 'Tag 1')
  await expect(editor(page)).toContainText('Früh los.')
  // Nobody wants to keep it any more.
  await status(page).click()
  await page.getByLabel('Ordner „Reise“').uncheck()
  await expect(page.getByLabel('Diese Notiz („Tag 1“)')).not.toBeChecked()
  await expect(page.getByLabel('„Koffein“')).toBeChecked()
})

test('what was not sent never goes, not even in another window', async ({ page, browser, server }) => {
  await server.start()
  const line = await wire(page)
  await small(page, server, 'Koffein')
  const other = await page.context().newPage()
  const otherLine = await wire(other)
  await openAt(other, server, 'Matcha')
  await otherLine.cut()
  await type(other, ' Aus dem zweiten Fenster.')
  // The first window has it as well, but does not know how old it is in the other one.
  await go(page, 'Matcha')
  await expect(editor(page)).toContainText('kochendem')
  await go(page, 'Koffein')
  await page.reload()
  await settled(page)
  await line.cut()
  await type(page, ' Offline geschrieben.')
  await shrink(page).catch(() => {})
  expect(await here(page)).toContain('Koffein')
  await line.join()
  await saved(page)
  await other.close()
  const third = await device(browser, server, 'Koffein')
  await has(third, 'Koffein', 'Offline geschrieben.')
  await has(third, 'Matcha', 'Aus dem zweiten Fenster.')
})

test('a window goes on writing in a note that another one took off the device', async ({ page, browser, server }) => {
  await server.start()
  await small(page, server, 'Koffein')
  const other = await page.context().newPage()
  const line = await wire(other)
  await openAt(other, server, 'Matcha')
  await saved(other)
  await line.cut()
  // Without a word from the other window, as if it had slept for a long time.
  await page.evaluate(async () => { const v = (window as any).vault; await v.fetchText(v.findNote('Matcha')) })
  await shrink(page)
  await expect.poll(async () => (await inStore(page)).texts).toEqual(['Koffein'])
  await type(other, ' Trotzdem.')
  expect((await inStore(page)).pending).toBeGreaterThan(0)
  await kept(other)
  await other.reload()
  // The whole text is with the edit, so it can still be read.
  await expect(editor(other)).toContainText('Trotzdem.')
  await expect(editor(other)).toContainText('kochendem')
  await line.join()
  await saved(other)
  await has(await device(browser, server, 'Matcha'), 'Matcha', 'Trotzdem.')
  await go(page, 'Matcha')
  await expect(editor(page)).toContainText('Trotzdem.')
})

test('deleted, purged, renamed and brought back elsewhere while its text is not here', async ({ page, browser, server }) => {
  await server.start()
  const line = await wire(page)
  await small(page, server)
  const other = await device(browser, server, 'Koffein')
  const ids = Object.fromEntries(await Promise.all(['Adenosin', 'Espresso', 'Cola', 'Matcha'].map(async name => [name, await idOf(other, name)])))
  await line.cut()
  for (const [t, name] of [['delete', 'Adenosin'], ['delete', 'Espresso'], ['purge', 'Espresso'], ['delete', 'Matcha'], ['restore', 'Matcha']]) expect(await ask(other, t, ids[name])).toMatchObject({ refused: '' })
  expect(await ask(other, 'rename', ids.Cola, { path: 'Neu/Limonade.md' })).toMatchObject({ refused: '' })
  await line.join()
  const names = (page: Page) => page.evaluate(() => (window as any).vault.allNotes().map((n: any) => n.path) as string[])
  await expect.poll(() => names(page)).toEqual(await names(other))
  await settled(page)
  // The same while connected.
  await ask(other, 'restore', ids.Adenosin)
  await ask(other, 'delete', ids.Matcha)
  await ask(other, 'purge', ids.Matcha)
  await expect.poll(async () => (await names(page)).join()).toBe((await names(other)).join())
  await expect.poll(() => names(page)).toContain('Adenosin.md')
  await go(page, 'Adenosin')
  await expect(editor(page)).toContainText('Adenosin')
  await go(page, 'Limonade')
  await expect(title(page)).toContainText('Limonade')
  await expect(editor(page)).toBeVisible()
  await page.reload()
  await settled(page)
  expect(await names(page)).toEqual(await names(other))
})

test('a note that is open is deleted and brought back elsewhere', async ({ page, browser, server }) => {
  await server.start()
  await small(page, server, 'Koffein')
  const other = await device(browser, server)
  const id = await idOf(other, 'Koffein')
  await ask(other, 'delete', id)
  await expect(page.locator('#editor')).toContainText('Diese Notiz gibt es nicht mehr')
  await ask(other, 'restore', id)
  await expect(editor(page)).toContainText('Koffein')
  await type(page, ' Wieder da.')
  await has(other, 'Koffein', 'Wieder da.')
})

test('it breaks off in the middle of the change to all notes, and goes on', async ({ page, server }) => {
  for (let i = 0; i < 60; i++) await write(server, `Viele/Notiz ${i}.md`, `Text ${i} [[Notiz ${i + 1}]]\n`)
  await server.start()
  const line = await wire(page)
  await small(page, server)
  const count = await page.evaluate(() => (window as any).vault.notes.size)
  let come = 0
  line.fromServer = m => !is(DIFF)(m) || ++come <= 25
  await page.evaluate(() => { void (window as any).vault.choose({ mode: 'whole' }) })
  await expect.poll(async () => (await here(page)).length).toBeGreaterThan(20)
  await line.cut()
  line.fromServer = () => true
  // In between it changes its mind twice.
  await page.evaluate(() => (window as any).vault.choose({ mode: 'lean' }))
  await page.evaluate(() => (window as any).vault.choose({ mode: 'whole' }))
  await page.reload()
  await saved(page).catch(() => {})
  await line.join()
  await expect.poll(async () => (await here(page)).length, { timeout: 15_000 }).toBe(count)
  await saved(page)
  expect((await inStore(page)).texts).toHaveLength(count)
  // Then nothing is left of the other way.
  await page.evaluate(() => (window as any).vault.tidy())
  expect([...new Set((await inStore(page)).meta)].sort()).toEqual(['choice', 'lean', 'seq'])
  await kept(page)
  await server.stop()
  await page.reload()
  await expect.poll(async () => (await here(page)).length).toBe(count)
})

test('it breaks off while the server says what is in the notes', async ({ page, server }) => {
  for (let i = 0; i < 40; i++) await write(server, `Viele/Notiz ${i}.md`, `#Tee/${i % 3} [[Koffein]]\n`)
  await server.start()
  let calls = 0
  await page.route(/\/facts/, async route => {
    const url = new URL(route.request().url())
    url.searchParams.set('limit', '7')
    if (++calls % 3 === 2) return route.abort()
    await route.continue({ url: url.href })
  })
  const line = await wire(page)
  await openAt(page, server, 'Cola')
  await saved(page)
  await page.evaluate(() => (window as any).vault.choose({ mode: 'lean' }))
  for (let i = 0; i < 30 && !await page.evaluate(() => (window as any).vault.upWithFacts()); i++) {
    if (i % 2) { await line.cut(); await line.join() }
    await page.waitForTimeout(100)
    await page.evaluate(() => (window as any).vault.fetchFacts())
  }
  await settled(page)
  await shrink(page)
  await page.reload()
  await settled(page)
  expect(await here(page)).toEqual(['Getränke/Cola'])
  expect(await page.evaluate(() => { const v = (window as any).vault; return [v.known.size === v.notes.size, v.linksTo(v.findNote('Koffein')).filter((l: any) => l.from.path.startsWith('Viele/')).length] })).toEqual([true, 40])
})

test.describe('storage that does not work', () => {
  const refuse = (page: Page, on = true) => page.evaluate(on => {
    const w = window as any, { add, put } = w.stores ??= { add: IDBObjectStore.prototype.add, put: IDBObjectStore.prototype.put }
    const failing = (original: any) => function (this: IDBObjectStore, ...a: any) { const r = original.apply(this, a); this.transaction.abort(); return r }
    IDBObjectStore.prototype.add = on ? failing(add) : add
    IDBObjectStore.prototype.put = on ? failing(put) : put
  }, on)

  test('is full', async ({ page, browser, server }) => {
    await server.start()
    await small(page, server)
    await refuse(page)
    await go(page, 'Koffein')
    await expect(editor(page)).toContainText('Koffein')
    await type(page, ' Voll.')
    await has(await device(browser, server, 'Koffein'), 'Koffein', 'Voll.')
    await expect(status(page)).toContainText('Dieses Gerät kann nichts speichern')
    await page.evaluate(() => (window as any).vault.choose({ mode: 'whole' }))
    await expect.poll(() => page.evaluate(() => (window as any).vault.undone.unloaded.size)).toBe(0)
    await refuse(page, false)
    await saved(page)
    expect((await inStore(page)).texts).toEqual(await here(page))
    expect((await inStore(page)).pending).toBe(0)
  })

  test('was cleared by the browser', async ({ page, server }) => {
    await server.start()
    await small(page, server)
    await go(page, 'Koffein')
    await expect(editor(page)).toBeVisible()
    await page.evaluate(async () => {
      const name = (await indexedDB.databases()).find(d => d.name!.startsWith('vault-') && d.name !== 'vault-meta')!.name!
      const db = await new Promise<IDBDatabase>(ok => { const r = indexedDB.open(name); r.onsuccess = () => ok(r.result) })
      const tx = db.transaction(['docs', 'updates', 'meta'], 'readwrite')
      for (const s of ['docs', 'updates', 'meta']) tx.objectStore(s).clear()
      await new Promise(ok => { tx.oncomplete = ok })
      db.close()
    })
    await type(page, ' Noch da.')
    await saved(page)
    await page.reload()
    await expect(editor(page)).toContainText('Noch da.')
    await settled(page)
  })
})

test('a server that knows nothing of this gets everything asked as before', async ({ page, server }) => {
  await server.start()
  const line = await wire(page)
  let old = false
  await page.routeWebSocket(/\/sync$/, ws => {
    line.socket = ws
    const server = ws.connectToServer()
    server.onMessage(m => {
      if (!old || typeof m !== 'string' || !m.includes('"welcome"')) return ws.send(m)
      const { lean, size, run, ...rest } = JSON.parse(m)
      ws.send(JSON.stringify(rest))
    })
    // It takes no notice of what it does not know.
    ws.onMessage(m => server.send(old && typeof m === 'string' && m.includes('"hello"') ? '{"t":"hello","proto":1}' : m))
  })
  await small(page, server)
  const all = await page.evaluate(() => (window as any).vault.notes.size)
  old = true
  await page.reload()
  await expect.poll(async () => (await here(page)).length).toBe(all)
  await saved(page)
  await status(page).click()
  await expect(page.locator('#info')).not.toContainText('Nur was ich brauche')
  await page.locator('#info-close').click()
  old = false
  await page.reload()
  await expect.poll(() => page.evaluate(() => (window as any).vault.sync.lean)).toBe(true)
  await saved(page)
})

test('the choice counts for all windows and stays', async ({ page, server }) => {
  await server.start()
  await openAt(page, server, 'Cola')
  await saved(page)
  const other = await page.context().newPage()
  await openAt(other, server, 'Koffein')
  await saved(other)
  await status(page).click()
  await expect(page.locator('#info')).toContainText(/Alle \d+ sind mit ihrem Text auf diesem Gerät/)
  await expect(page.getByLabel('Automatisch')).toBeChecked()
  await page.getByLabel('Nur was ich brauche').check()
  await expect(page.locator('#info')).toContainText('Offline behalten')
  await expect.poll(() => other.evaluate(() => (window as any).vault.sync.lean)).toBe(true)
  await settled(page)
  await shrink(page)
  await expect(page.locator('#info')).toContainText(/Notizen1 von \d+ sind mit ihrem Text auf diesem Gerät/)
  await page.reload()
  await status(page).click()
  await expect(page.getByLabel('Nur was ich brauche')).toBeChecked()
  await page.getByLabel('Automatisch').check()
  await expect(page.locator('#info')).toContainText(/Alle \d+ sind mit ihrem Text auf diesem Gerät/)
  await expect.poll(() => other.evaluate(() => (window as any).vault.sync.lean)).toBe(false)
  await expect.poll(async () => (await here(other)).length).toBe(await page.evaluate(() => (window as any).vault.notes.size))
})

test('above the limit a new device has only what it needs, by itself', async ({ page, server }) => {
  await server.start()
  await page.addInitScript(() => {
    // The page has its limit before it connects.
    const { fetch } = window
    window.fetch = (...a) => { const v = (window as any).vault; if (v && !v.set) { v.set = true; Object.assign(v.LIMIT, { notes: 5 }); Object.assign(v.KEEP, { notes: 3, rests: -1000 }) } return fetch(...a) }
  })
  await openAt(page, server, 'Cola')
  await settled(page)
  expect(await here(page)).toEqual(['Getränke/Cola'])
  await status(page).click()
  await expect(page.getByLabel('Automatisch')).toBeChecked()
  await expect(page.locator('#info')).toContainText('Offline behalten')
})

test('the server is asked for what is not here', async ({ page, browser, server }) => {
  for (let i = 0; i < 6; i++) await write(server, `Weit/Fund ${i}.md`, `Oben\n\n${'Nadelbaum im Wald\n\n'.repeat(i + 1)}`)
  await server.start()
  const whole = await device(browser, server)
  await saved(whole)
  const line = await wire(page)
  await small(page, server)
  const list = (page: Page) => page.locator('#entries').innerText()
  for (const input of ['nadelbaum', 'koffein', 'kaffee -tee', 'tag:beispiel', 'schlaf OR nadelbaum', '"im Wald"', 'path:weit', 'n']) {
    await search(whole, input)
    await search(page, input)
    await expect.poll(() => list(page), { message: input }).toBe(await list(whole))
  }
  // More of the lines, once its text is here.
  await search(page, 'nadelbaum')
  await page.locator('#entries .source', { hasText: 'Fund 5' }).getByText('3 weitere').click()
  await expect(page.locator('#entries .source', { hasText: 'Fund 5' }).locator('a:not(.note)')).toHaveCount(6)
  // A place in one that is not here yet.
  await page.locator('#entries .source', { hasText: 'Fund 2' }).locator('a:not(.note)').nth(1).click()
  await expect(title(page)).toContainText('Fund 2')
  await expect(page.locator('.cm-line.found-line')).toHaveText('Nadelbaum im Wald')
  // What was just written here counts before the server knows it.
  await line.cut()
  await create(page, 'Eben erst')
  await type(page, 'Nadelbaum')
  await search(page, 'nadelbaum')
  await expect(page.locator('#entries')).toContainText('Eben erst')
  await expect(page.locator('#entries')).toContainText(/Ohne Verbindung: Im Text durchsucht sind nur die \d+ von \d+ Notizen auf diesem Gerät\./)
  await search(page, 'cola')
  await expect(titles(page).first()).toHaveText('Cola')
  await line.join()
  await search(page, 'nadelbaum')
  await expect(titles(page)).toHaveCount(7)
  await expect(page.locator('#entries')).not.toContainText('Ohne Verbindung')
})

test('a server that cannot search says nothing wrong', async ({ page, server }) => {
  await server.start()
  await small(page, server)
  await page.route(/\/search\?/, route => route.fulfill({ status: 503, json: { error: 'too_slow' } }))
  await search(page, 'koffein')
  await expect(page.locator('#entries')).toContainText('Der Server antwortet gerade nicht: Im Text durchsucht sind nur die')
  await expect(titles(page).first()).toHaveText('Koffein')
  await page.unroute(/\/search\?/)
  await expect(page.locator('#entries')).not.toContainText('Der Server antwortet', { timeout: 10_000 })
})

test('headings, templates, history and a search on the page of what is not here', async ({ page, server, isMobile }) => {
  await write(server, 'Viele Überschriften.md', '# Erste\nx\n\n# Zweite\ny\n')
  await write(server, 'Außen.md', 'Anfang\n\n![[Innen]]\n')
  await write(server, 'Innen.md', 'Nadel darin\n')
  await server.start()
  await small(page, server)
  await type(page, '\n[[Viele Überschriften#')
  await expect(page.locator('.cm-tooltip-autocomplete li')).toHaveText(['Erste', 'Zweite'])
  await page.keyboard.press('Escape')
  await page.keyboard.type('Erste]] ')
  await page.keyboard.press('Enter')
  await page.waitForTimeout(100)
  expect(await loaded(page, 'Besprechung')).toBe(false)
  await page.keyboard.type('/besprechung')
  await page.locator('.cm-tooltip-autocomplete li').first().click()
  await expect.poll(() => text(page, 'Cola')).toContain('Erste]]')
  await expect.poll(async () => (await text(page, 'Cola'))!.split('Erste]]')[1].length).toBeGreaterThan(40)
  await go(page, 'Außen')
  await expect(page.locator('#editor')).toContainText('Nadel darin')
  if (isMobile) await page.locator('#menu').click()
  await field(page).fill('nadel')
  await page.locator('#only').check()
  await expect(titles(page)).toHaveText(['Innen'])
})
