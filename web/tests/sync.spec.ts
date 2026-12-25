import { chromium, Page } from '@playwright/test'
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from './fixture'
import { create, device, editor, has, openAt, openNote, saved, status, stored, text, type, wake, wire } from './page'

const PULL = 1, PUSH = 2, WRITTEN = 3, DIFF = 17, ACK = 18, PART = 21

const is = (...kinds: number[]) => (m: string | Buffer) => typeof m !== 'string' && kinds.includes(m[0])

/** IndexedDB refuses to store something: the next edit once or for good, that the server has the next one, or everything from now on. */
const refuse = (page: Page, what: 'next edit' | 'next edit for good' | 'next answer' | 'everything') => page.evaluate(what => {
  const { add, put } = IDBObjectStore.prototype
  let first: unknown
  const failing = (original: any) => function (this: IDBObjectStore, ...a: any) {
    const r = original.apply(this, a)
    first ??= a[0].data
    if (what !== 'next edit for good' || a[0].data === first) this.transaction.abort()
    if (what === 'next edit') IDBObjectStore.prototype.add = add
    if (what === 'next answer') IDBObjectStore.prototype.put = put
    return r
  }
  if (what !== 'next answer') IDBObjectStore.prototype.add = failing(add)
  if (what === 'everything' || what === 'next answer') IDBObjectStore.prototype.put = failing(put)
}, what)
/** In one step, unlike typing. */
const insert = (page: Page, what: string, at = 0) => page.evaluate(([what, at]) => (window as any).vault.getNote('Schlafdruck').insert(at, what), [what, at] as const)

test('changes survive a reload and a restart of the server', async ({ page, server }) => {
  await server.start()
  await openAt(page, server)
  await type(page, ' Bleibt.')
  await saved(page)
  await server.kill()
  await server.start()
  await page.reload()
  await expect(editor(page)).toContainText('Bleibt.')
  await saved(page)
})

test('many stored edits become one, but never the unconfirmed ones', async ({ page, server }) => {
  const entries = () => page.evaluate(async () => {
    const name = (await indexedDB.databases()).find(d => d.name!.startsWith('vault-') && d.name !== 'vault-meta')!.name!
    const db = await new Promise<IDBDatabase>(ok => { const r = indexedDB.open(name); r.onsuccess = () => ok(r.result) })
    const all = await new Promise<any[]>(ok => { const r = db.transaction('updates').objectStore('updates').getAll(); r.onsuccess = () => ok(r.result) })
    db.close()
    return [all.length, all.filter(e => e.pending).length]
  })
  await server.start()
  await openAt(page, server)
  await saved(page)
  const [before] = await entries()
  await type(page, 'x'.repeat(60))
  await saved(page)
  await page.evaluate(() => navigator.serviceWorker.ready)
  await server.kill()
  await expect(status(page)).toContainText('Keine Verbindung')
  await type(page, 'offen')
  const all = await text(page, 'Schlafdruck')
  expect(await entries()).toEqual([before + 65, 5])
  await page.reload()
  await expect.poll(entries).toEqual([before + 5, 5])
  await page.reload()
  await expect.poll(() => text(page, 'Schlafdruck')).toBe(all)
  await expect(status(page)).toContainText('5 Änderungen nur auf diesem Gerät')
})

test('two devices see each other type and the cursor stays in its place', async ({ page, browser, server }) => {
  await server.start()
  await openAt(page, server)
  const other = await device(browser, server)
  await editor(page).focus()
  await page.keyboard.press('Control+Home')
  await page.keyboard.press('ArrowDown')
  for (let i = 0; i < 11; i++) await page.keyboard.press('ArrowRight')
  await editor(other).focus()
  await other.keyboard.press('Control+Home')
  await other.keyboard.type('Vorne ')
  await has(page, 'Schlafdruck', 'Vorne ## Kurz')
  await page.keyboard.type('X')
  await has(other, 'Schlafdruck', '\nSchlafdruckX ist')
})

test('edits and new notes made offline survive a reload without network and arrive later', async ({ page, browser, server }) => {
  await server.start()
  await openAt(page, server)
  await saved(page)
  await page.evaluate(() => navigator.serviceWorker.ready)
  await server.kill()
  await expect(status(page)).toContainText('Keine Verbindung')
  await type(page, 'Unterwegs')
  await expect(status(page)).toContainText('nur auf diesem Gerät')
  await create(page, 'Reise/Packliste')
  await page.keyboard.type('Zahnbürste')
  await stored(page)
  await page.reload()
  await expect(editor(page)).toContainText('Zahnbürste')
  await has(page, 'Schlafdruck', 'Unterwegs')
  await expect(status(page)).toContainText('nur auf diesem Gerät')
  await server.start()
  await wake(page)
  await saved(page)
  const other = await device(browser, server, 'Packliste')
  await expect(editor(other)).toHaveText('Zahnbürste')
  await has(other, 'Schlafdruck', 'Unterwegs')
})

test('two offline notes with the same name both stay', async ({ page, browser, server }) => {
  await server.start()
  const other = await device(browser, server)
  await openAt(page, server)
  await server.kill()
  for (const [p, content] of [[page, 'eins'], [other, 'zwei']] as const) {
    await expect(status(p)).toContainText('Keine Verbindung')
    await create(p, 'Doppelt')
    await p.keyboard.type(content)
    await expect(status(p)).toContainText('5 Änderungen nur auf diesem Gerät')
  }
  await server.start()
  await wake(page)
  await saved(page)
  await wake(other)
  await saved(other)
  // Who connects first keeps the name.
  await expect.poll(async () => [await text(page, 'Doppelt'), await text(page, 'Doppelt 2')].sort()).toEqual(['eins', 'zwei'])
})

test('an answer lost after saving leads to one copy of the text, not two', async ({ page, server }) => {
  await server.start()
  const line = await wire(page)
  await openAt(page, server)
  await saved(page)
  line.fromServer = m => !is(ACK)(m)
  let pushes = 0
  line.fromPage = m => { pushes += Number(is(PUSH, WRITTEN)(m)); return true }
  await type(page, ' Einmal.')
  await expect.poll(() => pushes).toBeGreaterThan(0)
  await expect(status(page)).toContainText('nur auf diesem Gerät')
  await line.cut()
  line.fromServer = () => true
  await line.join()
  await saved(page)
  expect((await text(page, 'Schlafdruck'))!.split('Einmal.')).toHaveLength(2)
  await page.reload()
  await saved(page)
  expect((await text(page, 'Schlafdruck'))!.split('Einmal.')).toHaveLength(2)
})

test('the server gets everything after a push went missing', async ({ page, browser, server }) => {
  await server.start()
  const line = await wire(page)
  await openAt(page, server)
  await saved(page)
  let lost = 0
  line.fromPage = m => !(is(PUSH, WRITTEN)(m) && !lost++)
  await type(page, 'A')
  await expect.poll(() => lost).toBe(1)
  await type(page, 'B')
  const other = await device(browser, server)
  await has(other, 'Schlafdruck', 'AB')
})

test('a note the server never heard of is created again', async ({ page, browser, server }) => {
  await server.start()
  const line = await wire(page)
  await openAt(page, server)
  await saved(page)
  line.fromPage = m => !(typeof m === 'string' && m.includes('"create"') && (line.fromPage = () => true))
  await create(page, 'Neuland')
  await page.keyboard.type('Inhalt')
  await saved(page)
  const other = await device(browser, server, 'Neuland')
  await expect(editor(other)).toHaveText('Inhalt')
})

test.describe('two windows of one browser', () => {
  test('a window that was offline does not trust the number another window stored', async ({ page, context, browser, server }) => {
    await server.start()
    const line = await wire(page)
    await openAt(page, server)
    await saved(page)
    await line.cut()
    const second = await context.newPage()
    await openAt(second, server)
    const other = await device(browser, server)
    await type(other, ' Vom anderen Gerät.')
    await has(second, 'Schlafdruck', 'Vom anderen Gerät.')
    await line.join()
    await expect(editor(page)).toContainText('Vom anderen Gerät.')
    await saved(page)
  })

  test('a window sends what a closed one left behind and shows it', async ({ page, context, browser, server }) => {
    await server.start()
    await openAt(page, server)
    const second = await context.newPage()
    await openAt(second, server)
    await saved(second)
    await server.kill()
    await expect(status(second)).toContainText('Keine Verbindung')
    await type(second, 'Hinterlassen')
    await expect(status(second)).toContainText('12 Änderungen')
    await second.close()
    expect(await text(page, 'Schlafdruck')).not.toContain('Hinterlassen')
    await server.start()
    await wake(page)
    await expect(editor(page)).toContainText('Hinterlassen')
    await saved(page)
    await has(await device(browser, server), 'Schlafdruck', 'Hinterlassen')
  })

  test('a deletion seen by one window does not remove what the other one typed', async ({ page, context, browser, server }) => {
    await server.start()
    const line = await wire(page)
    await openAt(page, server)
    const second = await context.newPage()
    await openAt(second, server)
    await saved(second)
    await line.cut()
    await type(page, 'Gerettet')
    await expect(status(page)).toContainText('8 Änderungen')
    const other = await device(browser, server)
    await other.locator('#delete').click()
    await expect(other.locator('#toast')).toContainText('Papierkorb')
    await line.join()
    await saved(page)
    await has(other, 'Schlafdruck', 'Gerettet')
    await has(second, 'Schlafdruck', 'Gerettet')
    await second.reload()
    await has(second, 'Schlafdruck', '## Kurz\nSchlafdruck ist')
  })

  test('a slow welcome is not mistaken for a reset database', async ({ page, context, server }) => {
    await server.start()
    const line = await wire(page)
    const second = await context.newPage()
    await openAt(second, server)
    await openAt(page, server)
    await saved(page)
    await line.cut()
    let release = () => {}
    line.fromServer = m => {
      if (typeof m !== 'string' || !m.includes('"welcome"')) return true
      const socket = line.socket!
      release = () => socket.send(m)
      return false
    }
    await line.join()
    await expect.poll(() => release.toString()).toContain('send')
    await type(second, 'Weiter')
    await saved(second)
    release()
    await has(page, 'Schlafdruck', 'Weiter')
    await saved(page)
  })

  test('a change that arrives before the note is complete is not half stored', async ({ page, browser, server }) => {
    await server.start()
    const line = await wire(page)
    await openAt(page, server)
    await saved(page)
    await line.cut()
    const other = await device(browser, server)
    await type(other, 'Erstens')
    await saved(other)
    line.fromPage = m => !is(PULL)(m)
    await line.join()
    await expect(status(page)).toContainText('1 Notiz wird geladen')
    await type(other, 'Zweitens')
    await saved(other)
    await page.waitForTimeout(300)
    line.fromPage = () => true
    await page.reload()
    await has(page, 'Schlafdruck', 'ErstensZweitens')
  })
})

test('an offline edit wins against a deletion', async ({ page, browser, server }) => {
  await server.start()
  const line = await wire(page)
  await openAt(page, server)
  await openNote(page, 'Koffein')
  await saved(page)
  await line.cut()
  await type(page, 'Lebt noch')
  const other = await device(browser, server)
  for (const name of ['Koffein', 'Schlafdruck']) {
    await openNote(other, name)
    await other.locator('#delete').click()
    await expect(other.locator('#toast')).toContainText(name)
  }
  await expect.poll(() => text(other, 'Koffein')).toBeUndefined()
  await line.join()
  await saved(page)
  await has(other, 'Koffein', 'Lebt noch')
  // Nobody edited this one, so it is gone here as well.
  await expect.poll(() => text(page, 'Schlafdruck')).toBeUndefined()
})

/** Removes the open note for good, and waits until the server has forgotten it. */
async function purge(page: Page, name: string) {
  const [vault, id] = new URL(page.url()).hash.slice(1).split(/[/:]/)
  /** What the server answers to these orders, all about this note. */
  const order = (...kinds: string[]) => page.evaluate(async ([vault, id, kinds]) => {
    const socket = new WebSocket(`ws://${location.host}/api/v1/vaults/${vault}/sync`, 'vault-sync.v1')
    const answers: string[] = []
    await new Promise<void>(ok => {
      socket.onopen = () => {
        socket.send(JSON.stringify({ t: 'hello', proto: 1 }))
        kinds.forEach((t, re) => socket.send(JSON.stringify({ t, id, re })))
      }
      socket.onmessage = e => {
        const m = JSON.parse(e.data)
        if (m.re !== undefined) answers.push(m.reason ?? m.t)
        if (answers.length === kinds.length) ok()
      }
    })
    socket.close()
    return answers
  }, [vault, id, kinds] as const)
  expect(await order('delete', 'purge')).toEqual(['gone', 'gone'])
  // Its file has to go first.
  await expect.poll(() => order('delete')).toEqual(['unknown'])
  await expect.poll(() => text(page, name)).toBeUndefined()
}

test('an offline edit survives that its note was removed for good', async ({ page, browser, server }) => {
  await server.start()
  const line = await wire(page)
  await openAt(page, server)
  await openNote(page, 'Koffein')
  await saved(page)
  const before = await text(page, 'Koffein')
  await line.cut()
  await type(page, 'Nur hier')
  const other = await device(browser, server, 'Koffein')
  await purge(other, 'Koffein')
  await line.join()
  await saved(page)
  await has(other, 'Koffein', 'Nur hier')
  expect(await text(other, 'Koffein')).toBe(before + 'Nur hier')
  expect(await text(page, 'Koffein')).toBe(before + 'Nur hier')
})

test('a second window without a connection keeps the whole text of a note that was removed for good', async ({ page, browser, server }) => {
  await server.start()
  await openAt(page, server)
  const second = await page.context().newPage()
  const line = await wire(second)
  await openAt(second, server, 'Koffein')
  await saved(second)
  const before = await text(second, 'Koffein')
  await line.cut()
  const other = await device(browser, server, 'Koffein')
  await purge(other, 'Koffein')
  // The first window has removed what both have stored, and the second one does not know.
  await expect.poll(() => text(page, 'Koffein')).toBeUndefined()
  await type(second, 'Nur hier')
  await second.close()
  for (const p of [page, other]) await expect.poll(() => text(p, 'Koffein'), { timeout: 15_000 }).toBe(before + 'Nur hier')
  await saved(page)
})

test('an edit without the text it was made in still arrives', async ({ page, browser, server }) => {
  await server.start()
  const line = await wire(page)
  await openAt(page, server, 'Koffein')
  await saved(page)
  await line.cut()
  await type(page, 'Nur hier 🍵')
  const other = await device(browser, server, 'Koffein')
  await purge(other, 'Koffein')
  // As an earlier version of this website has left it.
  await page.evaluate(async () => {
    const answer = <T>(r: IDBRequest<T>) => new Promise<T>((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = no })
    let removed = 0
    for (const { name } of await indexedDB.databases()) {
      const db = await answer(indexedDB.open(name!))
      if (db.objectStoreNames.contains('updates')) {
        const tx = db.transaction(['docs', 'updates'], 'readwrite')
        for (const e of await answer(tx.objectStore('updates').getAll())) {
          if (!e.pending && e.path === 'Koffein.md' || !e.pending && e.doc === location.hash.slice(1).split(/[/:]/)[1]) { tx.objectStore('updates').delete(e.key); removed++ }
        }
        tx.objectStore('docs').delete(location.hash.slice(1).split(/[/:]/)[1])
        await new Promise(ok => { tx.oncomplete = ok })
      }
      db.close()
    }
    if (!removed) throw new Error('nothing stored')
  })
  line.connected = true
  await page.goto('about:blank')
  await page.goto(server.url)
  await saved(page)
  for (const p of [page, other]) await expect.poll(() => text(p, 'Koffein')).toBe('Nur hier 🍵')
  // Also for this device alone.
  await page.reload()
  await saved(page)
  expect(await text(page, 'Koffein')).toBe('Nur hier 🍵')
})

test('an older database stops the sync and throws nothing away', async ({ page, server }) => {
  await server.start()
  await server.stop()
  await cp(server.state, join(server.dir, 'old'), { recursive: true })
  await server.start()
  await openAt(page, server)
  await type(page, 'Neuer Stand')
  await saved(page)
  await server.kill()
  await rm(server.state, { recursive: true })
  await cp(join(server.dir, 'old'), server.state, { recursive: true })
  await server.start()
  await wake(page)
  await expect(status(page)).toContainText('zurückgesetzt')
  await type(page, '!')
  await expect(status(page)).toContainText('1 Änderung nur auf diesem Gerät')
  await page.reload()
  await expect(editor(page)).toContainText('Neuer Stand!')
  await expect(status(page)).toContainText('zurückgesetzt')
})

test('a different database starts fresh and offers what the old one never got', async ({ page, server }) => {
  await server.start()
  await openAt(page, server)
  await saved(page)
  await server.kill()
  await expect(status(page)).toContainText('Keine Verbindung')
  await type(page, 'Nie angekommen')
  await expect(status(page)).toContainText('14 Änderungen')
  await rm(server.state, { recursive: true })
  await server.start()
  await wake(page)
  await expect(status(page)).toContainText('früheren Vault')
  await has(page, 'Schlafdruck', 'Schlafdruck ist')
  expect(await text(page, 'Schlafdruck')).not.toContain('Nie angekommen')
  await status(page).click()
  await page.locator('#info summary', { hasText: 'Schlafdruck' }).click()
  await expect(page.locator('#info pre')).toContainText('Nie angekommen')
  page.on('dialog', d => d.accept())
  await page.getByText('Von diesem Gerät löschen').click()
  await saved(page)
  // Closing the dialog also goes back in the history, a moment later.
  await expect.poll(() => page.evaluate(() => history.state)).toBeNull()
  await page.reload()
  await saved(page)
})

test.describe('a device that cannot store', () => {
  test('one edit that was not stored comes back from the server', async ({ page, browser, server }) => {
    await server.start()
    await openAt(page, server)
    await saved(page)
    await refuse(page, 'next edit')
    await insert(page, 'Einmal ')
    const other = await device(browser, server)
    await has(other, 'Schlafdruck', 'Einmal')
    await expect(status(page)).not.toContainText(/Gerät\b.*nur|geladen/)
    await page.evaluate(() => navigator.serviceWorker.ready)
    await server.kill()
    await page.reload()
    await has(page, 'Schlafdruck', 'Einmal')
    await server.start()
    await wake(page)
    await wake(other)
    await saved(other)
    await insert(other, 'zwischen', 3)
    await has(page, 'Schlafdruck', 'Einzwischenmal')
    await saved(page)
  })

  for (const what of ['next edit', 'next answer'] as const) test(`one failed write is forgotten once everything is stored: ${what}`, async ({ page, context, browser, server }) => {
    test.setTimeout(40_000)
    await server.start()
    await openAt(page, server)
    await saved(page)
    const second = await context.newPage()
    const line = await wire(second)
    await openAt(second, server)
    await saved(second)
    await line.cut()
    await refuse(page, what)
    await insert(page, 'Einmal ')
    await expect(status(page)).toContainText('kann nichts speichern')
    await expect(status(page)).toHaveText(/^Alles auf dem Server/, { timeout: 15_000 })
    // It also takes care of closed windows again.
    await insert(second, 'Hinterlassen ')
    await stored(second)
    await second.close()
    const other = await device(browser, server)
    await expect.poll(() => text(other, 'Schlafdruck'), { timeout: 10_000 }).toContain('Hinterlassen')
    await has(other, 'Schlafdruck', 'Einmal')
    await expect(status(page)).toHaveText(/^Alles auf dem Server/, { timeout: 10_000 })
    await page.evaluate(() => navigator.serviceWorker.ready)
    await server.kill()
    await page.reload()
    await has(page, 'Schlafdruck', 'Einmal')
  })

  test('an edit that misses an earlier one is sent again when that one is there', async ({ page, context, server }) => {
    test.setTimeout(40_000)
    await server.start()
    const up = await wire(page)
    await openAt(page, server)
    await saved(page)
    const second = await context.newPage()
    const line = await wire(second)
    await openAt(second, server)
    await saved(second)
    await line.cut()
    await refuse(second, 'next edit for good')
    await insert(second, 'Erstens ')
    await insert(second, 'Zweitens ', 8)
    let pushes = 0
    up.fromPage = m => { pushes += Number(is(PUSH, WRITTEN)(m)); return true }
    // This window finds only the second edit, and the server cannot use it.
    await expect.poll(() => pushes, { timeout: 10_000 }).toBe(2)
    await expect(status(page)).toContainText('1 Änderung nur auf diesem Gerät')
    await line.join()
    await has(page, 'Schlafdruck', 'Erstens Zweitens')
    await saved(page)
  })

  test('a browser that forbids websites to store anything still shows and sends notes', async ({ browser, server, isMobile }) => {
    test.skip(isMobile)
    await server.start()
    const profile = join(server.dir, 'profile')
    await mkdir(join(profile, 'Default'), { recursive: true })
    await writeFile(join(profile, 'Default/Preferences'), JSON.stringify({ profile: { default_content_setting_values: { cookies: 2 } } }))
    const context = await chromium.launchPersistentContext(profile, { headless: true, channel: 'chromium' })
    try {
      const page = await context.newPage()
      const errors: string[] = []
      page.on('pageerror', e => errors.push(e.message))
      await openAt(page, server)
      await type(page, ' Ohne Speicher.')
      await page.evaluate(() => scrollBy(0, 10))
      await expect(status(page)).toHaveText(/^Dieses Gerät kann nichts speichern( · geöffnet in \d+ ms)?$/)
      await has(await device(browser, server), 'Schlafdruck', 'Ohne Speicher.')
      expect(errors).toEqual([])
    } finally { await context.close() }
  })

  test('a full storage does not stop the connection', async ({ page, browser, server }) => {
    await server.start()
    const line = await wire(page)
    await openAt(page, server)
    await saved(page)
    const other = await device(browser, server)
    await refuse(page, 'everything')
    await insert(page, 'Erstens ')
    await has(other, 'Schlafdruck', 'Erstens')
    await insert(page, 'Zweitens ')
    await has(other, 'Schlafdruck', 'Zweitens')
    await line.cut()
    await insert(page, 'Drittens ')
    await line.join()
    await has(other, 'Schlafdruck', 'Drittens')
    await insert(other, 'Viertens ')
    await has(page, 'Schlafdruck', 'Viertens')
    await expect(status(page)).toHaveText(/^Dieses Gerät kann nichts speichern( · geöffnet in \d+ ms)?$/)
  })

  test('an edit that is only in memory is sent again after the line broke', async ({ page, browser, server }) => {
    await server.start()
    const line = await wire(page)
    await openAt(page, server)
    await saved(page)
    await refuse(page, 'next edit')
    let lost = 0
    line.fromPage = m => !(is(PUSH, WRITTEN)(m) && ++lost)
    await insert(page, 'Unterwegs ')
    await expect.poll(() => lost).toBe(1)
    await line.cut()
    line.fromPage = () => true
    await line.join()
    await has(await device(browser, server), 'Schlafdruck', 'Unterwegs')
  })

  test('one failed read while connecting does not end the sync', async ({ page, server }) => {
    await server.start()
    const line = await wire(page)
    await openAt(page, server)
    await saved(page)
    await page.evaluate(() => {
      const original = IDBDatabase.prototype.transaction
      IDBDatabase.prototype.transaction = function (...a: any) {
        if (a[0] !== 'meta') return original.apply(this, a)
        IDBDatabase.prototype.transaction = original
        throw new DOMException('Connection lost', 'UnknownError')
      }
    })
    await line.cut()
    await line.join()
    await saved(page)
  })

  test('everything is stored again after the browser has closed the database', async ({ page, browser, server }) => {
    test.setTimeout(40_000)
    await server.start()
    await openAt(page, server)
    await saved(page)
    const other = await device(browser, server)
    await page.evaluate(() => navigator.serviceWorker.ready)
    const cdp = await page.context().newCDPSession(page)
    const clear = () => cdp.send('Storage.clearDataForOrigin', { origin: server.url, storageTypes: 'indexeddb' })
    // The first times while an edit is being written.
    for (const word of ['Eins ', 'Zwei ']) {
      await Promise.all([insert(page, word), clear()])
      await has(other, 'Schlafdruck', word)
      await saved(page)
      await page.waitForTimeout(2500)
    }
    await clear()
    await insert(page, 'Trotzdem ')
    await has(other, 'Schlafdruck', 'Trotzdem')
    await saved(page)
    // The window looks every two seconds.
    await page.waitForTimeout(2500)
    await server.kill()
    await page.reload()
    await has(page, 'Schlafdruck', 'Trotzdem')
    await has(page, 'Koffein', 'Kurz')
  })
})

test('nothing typed directly before a reload is lost', async ({ page, server }) => {
  await server.start()
  await openAt(page, server)
  for (let round = 0; round < 3; round++) {
    await saved(page)
    // An edit has to wait while IndexedDB is still busy with the answer before it. Then only the question of the browser helps.
    await page.waitForTimeout(100)
    const reloaded = page.waitForEvent('load')
    await page.evaluate(round => {
      for (let i = 0; i < 30; i++) (window as any).vault.getNote('Schlafdruck').insert(0, `${round}.${i} `)
      location.reload()
    }, round)
    await reloaded
    await has(page, 'Schlafdruck', Array.from({ length: 30 }, (_, i) => `${round}.${29 - i} `).join(''))
  }
})

test('an open window sends what a closed one without connection left behind', async ({ page, context, browser, server }) => {
  await server.start()
  await openAt(page, server)
  const second = await context.newPage()
  const line = await wire(second)
  await openAt(second, server)
  await saved(second)
  await line.cut()
  await insert(second, 'Hinterlassen ')
  await create(second, 'Neue Idee')
  await stored(second)
  await second.close()
  // It looks every few seconds, perhaps just between the two.
  await expect(status(page)).toContainText(/[12] Änderung(en)? nur auf diesem Gerät/)
  const other = await device(browser, server)
  await expect.poll(() => text(other, 'Neue Idee'), { timeout: 10_000 }).toBe('')
  await has(other, 'Schlafdruck', 'Hinterlassen')
  await saved(page)
})

test('a new note of a closed window is found although the clock was set back', async ({ page, context, server }) => {
  await server.start()
  await page.addInitScript(() => {
    const now = performance.now.bind(performance)
    performance.now = () => now() + ((window as any).ahead ?? 0)
  })
  await openAt(page, server)
  await saved(page)
  // All numbers are looked at once at the start, and then once a minute.
  await page.waitForTimeout(2500)
  const second = await context.newPage()
  await second.addInitScript(() => { const now = Date.now; Date.now = () => now() - 864e5 })
  const line = await wire(second)
  await openAt(second, server)
  await saved(second)
  await line.cut()
  await create(second, 'Von gestern')
  await stored(second)
  await second.close()
  await page.waitForTimeout(5000)
  expect(await text(page, 'Von gestern')).toBeUndefined()
  await page.evaluate(() => { (window as any).ahead = 61_000 })
  await expect.poll(() => text(page, 'Von gestern'), { timeout: 10_000 }).toBe('')
  await saved(page)
  await expect.poll(() => readFile(join(server.notes, 'Von gestern.md'), 'utf8').catch(() => undefined)).toBe('')
})

test('a note deleted elsewhere disappears from all windows although one is slower', async ({ page, context, browser, server }) => {
  await server.start()
  const line = await wire(page)
  await openAt(page, server)
  await saved(page)
  const second = await context.newPage()
  await openAt(second, server)
  await saved(second)
  const other = await device(browser, server)
  const late: (string | Buffer)[] = []
  line.fromServer = m => { late.push(m); return false }
  await insert(page, 'Zuletzt ')
  await has(other, 'Schlafdruck', 'Zuletzt')
  await other.locator('#delete').click()
  await expect(other.locator('#toast')).toContainText('Papierkorb')
  await expect(second.locator('#editor')).toContainText('gibt es nicht mehr')
  line.fromServer = () => true
  for (const m of late) line.socket!.send(m)
  await expect(page.locator('#editor')).toContainText('gibt es nicht mehr')
  await saved(second)
  await saved(page)
})

test('a letter typed while a deleted note comes back is not missing', async ({ page, browser, server }) => {
  await server.start()
  const line = await wire(page)
  await openAt(page, server)
  await saved(page)
  const other = await device(browser, server)
  // Deletion and return arrive together, as when a third device was just typing in the note.
  let held: string | Buffer | undefined
  line.fromServer = m => {
    if (typeof m !== 'string') return true
    if (m.includes('"gone"')) { held = m; return false }
    if (held && m.includes('"doc"')) { line.socket!.send(held); held = undefined }
    return true
  }
  await page.evaluate(() => {
    const view = [...(window as any).vault.live.keys()].find((v: any) => v.dom.parentElement.id === 'editor')
    const parse = JSON.parse
    JSON.parse = (...a: [any]) => {
      const m = parse(...a)
      if (m.t === 'doc') {
        JSON.parse = parse
        setTimeout(() => view.dispatch({ changes: { from: 0, insert: 'Q' }, userEvent: 'input.type' }), 10)
      }
      return m
    }
  })
  await other.locator('#delete').click()
  await other.locator('#toast-action').click()
  await has(other, 'Schlafdruck', 'Q')
  await has(page, 'Schlafdruck', 'Q')
  await saved(page)
})

test('a sheet stays open when its note is deleted and comes back at once', async ({ page, browser, server }) => {
  await server.start()
  const line = await wire(page)
  await openAt(page, server, 'Koffein und Schlaf')
  await saved(page)
  await page.selectOption('#mode', 'sheet')
  await page.locator('.embed[data-target="Koffein"]').click()
  const other = await device(browser, server, 'Koffein')
  let held: string | Buffer | undefined, back = false
  line.fromServer = m => {
    if (typeof m !== 'string') return true
    if (m.includes('"gone"')) { held = m; return false }
    if (held && m.includes('"doc"')) { line.socket!.send(held); held = undefined; back = true }
    return true
  }
  await other.locator('#delete').click()
  await other.locator('#toast-action').click()
  await expect.poll(() => back).toBe(true)
  await has(other, 'Koffein', '## Kurz')
  await other.evaluate(() => (window as any).vault.getNote('Koffein').insert(0, 'Wieder da '))
  await expect(page.locator('#sheet-editor')).toContainText('Wieder da')
  await expect(page.locator('#toast')).toBeHidden()
})

test('a refused rename is reported although somebody else types in the note', async ({ page, browser, server }) => {
  await server.start()
  const line = await wire(page)
  await openAt(page, server)
  await saved(page)
  const other = await device(browser, server)
  let refusal: string | Buffer | undefined
  line.fromServer = m => !(typeof m === 'string' && m.includes('"refused"') && (refusal = m))
  await page.locator('#rename').click()
  await page.locator('#name-input').fill('Koffein')
  await page.locator('#name-ok').click()
  await expect.poll(() => refusal).toBeTruthy()
  await insert(other, 'Dazwischen ')
  await has(page, 'Schlafdruck', 'Dazwischen')
  line.socket!.send(refusal!)
  await expect(page.locator('#toast')).toContainText('gibt es schon')
})

test('long notes travel in pieces', async ({ page, browser, server }) => {
  const long = 'Zeile mit Text\n'.repeat(5000)
  await writeFile(join(server.notes, 'Lang.md'), long)
  await server.start()
  const line = await wire(page)
  const seen = { largest: 0, down: 0, up: 0 }
  const watch = (way: 'down' | 'up') => (m: string | Buffer) => {
    if (typeof m !== 'string') seen.largest = Math.max(seen.largest, m.length)
    if (is(PART)(m)) seen[way]++
    return true
  }
  line.fromServer = watch('down')
  line.fromPage = watch('up')
  await openAt(page, server, 'Lang')
  expect(await text(page, 'Lang')).toBe(long)
  await insert(page, long)
  const other = await device(browser, server)
  await expect.poll(async () => (await text(other, 'Schlafdruck'))?.startsWith(long)).toBe(true)
  await saved(page)
  expect(seen).toEqual({ largest: 25 + 16 * 1024, down: 4, up: 4 })
})

test('a note comes although the line breaks while the device is still storing its name', async ({ page, browser, server }) => {
  await server.start()
  const line = await wire(page)
  await openAt(page, server)
  await saved(page)
  const other = await device(browser, server)
  // The next thing to store takes a while.
  await page.evaluate(() => {
    const { transaction } = IDBDatabase.prototype
    IDBDatabase.prototype.transaction = function (...a: any) {
      const tx = transaction.apply(this, a)
      if (a[1] !== 'readwrite') return tx
      IDBDatabase.prototype.transaction = transaction
      const end = performance.now() + 700, store = tx.objectStore('meta')
      const wait = () => { if (performance.now() < end) store.get('x').onsuccess = wait }
      wait()
      return tx
    }
  })
  const heard = new Promise<void>(ok => { line.fromServer = m => { if (typeof m === 'string' && m.includes('"doc"')) ok(); return true } })
  await other.evaluate(() => { const v = (window as any).vault; v.textOf(v.create('Gerade erst.md')).insert(0, 'Angekommen') })
  await heard
  await line.cut()
  await page.waitForTimeout(900)
  await line.join()
  await has(page, 'Gerade erst', 'Angekommen')
  await saved(page)
})

test('an opened note is fetched before all others', async ({ page, server }) => {
  for (let i = 10; i < 60; i++) await writeFile(join(server.notes, `Blatt ${i}.md`), `Inhalt ${i}`)
  await server.start()
  const line = await wire(page)
  const waiting: (string | Buffer)[] = []
  const pulls: string[] = []
  line.fromServer = m => !is(DIFF)(m) || !waiting.push(m)
  line.fromPage = m => { if (is(PULL)(m)) pulls.push((m as Buffer).subarray(1, 17).toString('hex')); return true }
  await page.goto(server.url)
  await expect.poll(() => waiting.length).toBe(20)
  const ids = await page.locator('#entries a').evaluateAll(all => all.map(a => (a as HTMLAnchorElement).hash.split('/')[1]))
  const last = ids.find(id => !pulls.includes(id.replaceAll('-', '')))!
  await page.locator(`#entries a[href$="/${last}"]`).click()
  await expect(page.locator('#editor')).toHaveText('Wird geladen …')
  line.socket!.send(waiting.shift()!)
  await expect.poll(() => pulls.length).toBe(21)
  expect(pulls.at(-1)).toBe(last.replaceAll('-', ''))
})

test('a note the server does not accept is kept and not sent again', async ({ page, server }) => {
  await server.start()
  const line = await wire(page)
  await openAt(page, server)
  await saved(page)
  let pushes = 0
  line.fromPage = m => {
    if (!is(PUSH, WRITTEN)(m)) return true
    pushes++
    const id = (m as Buffer).subarray(1, 17).toString('hex').replace(/(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-')
    line.socket!.send(JSON.stringify({ t: 'refused', id, op: 'push', reason: 'broken' }))
    return false
  }
  await insert(page, 'Eins ')
  await expect(status(page)).toContainText('1 Notiz nimmt der Server nicht an · 1 Änderung nur auf diesem Gerät')
  await insert(page, 'Zwei ')
  await expect(status(page)).toContainText('2 Änderungen nur auf diesem Gerät')
  await page.waitForTimeout(200)
  expect(pushes).toBe(1)
  await page.reload()
  await has(page, 'Schlafdruck', 'Zwei Eins')
})

test('the browser is asked once to keep the notes, after the first own edit', async ({ page, server }) => {
  await page.addInitScript(() => {
    (window as any).asked = 0
    navigator.storage.persist = async () => { (window as any).asked++; return true }
  })
  await server.start()
  await openAt(page, server)
  await saved(page)
  expect(await page.evaluate(() => (window as any).asked)).toBe(0)
  await type(page, 'ab')
  await saved(page)
  expect(await page.evaluate(() => (window as any).asked)).toBe(1)
})
