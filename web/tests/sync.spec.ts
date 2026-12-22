import { Page, WebSocketRoute } from '@playwright/test'
import { cp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from './fixture'
import { create, device, editor, has, openAt, openNote, saved, status, stored, text, type, wake } from './page'

const PULL = 1, PUSH = 2, ACK = 18

/** A switch in the line between one window and the server. */
async function wire(page: Page) {
  const line = {
    connected: true,
    fromServer: (_: string | Buffer) => true,
    fromPage: (_: string | Buffer) => true,
    socket: undefined as WebSocketRoute | undefined,
    async cut() { line.connected = false; await line.socket?.close(); await expect(status(page)).toContainText('Keine Verbindung') },
    async join() { line.connected = true; await wake(page) }
  }
  await page.routeWebSocket(/\/api\/v1\/sync/, async ws => {
    if (!line.connected) return ws.close()
    line.socket = ws
    const server = ws.connectToServer()
    ws.onMessage(m => { if (line.fromPage(m)) server.send(m) })
    server.onMessage(m => { if (line.fromServer(m)) ws.send(m) })
  })
  return line
}
const is = (kind: number) => (m: string | Buffer) => typeof m !== 'string' && m[0] === kind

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
    const name = (await indexedDB.databases()).find(d => d.name !== 'vault-meta')!.name!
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
  await expect.poll(() => text(page, 'Doppelt 2')).toBe('zwei')
  expect(await text(page, 'Doppelt')).toBe('eins')
})

test('an answer lost after saving leads to one copy of the text, not two', async ({ page, server }) => {
  await server.start()
  const line = await wire(page)
  await openAt(page, server)
  await saved(page)
  line.fromServer = m => !is(ACK)(m)
  let pushes = 0
  line.fromPage = m => { pushes += Number(is(PUSH)(m)); return true }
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
  line.fromPage = m => !(is(PUSH)(m) && !lost++)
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
  await page.reload()
  await saved(page)
})
