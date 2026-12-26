import { Browser, Page } from '@playwright/test'
import { createHmac } from 'node:crypto'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, Server, test } from './fixture'
import { create, editor, has, openNote, saved, status, stored, type, wake, wire } from './page'

// Rules: docs/anmeldung.md.
test.use({ login: true })
test.skip(Boolean(process.env.VAULT_IMAGE), 'the image has no login yet')

const password = 'ein langes Passwort'

/** The app with the codes. The code before and the one after are valid as well, so a test has three without waiting. */
class App {
  private next = -1
  constructor(private secret: string) {}
  code() {
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
    const bits = [...this.secret].map(c => letters.indexOf(c).toString(2).padStart(5, '0')).join('')
    const step = Buffer.alloc(8)
    step.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + this.next++))
    const hash = createHmac('sha1', Buffer.from(bits.match(/.{8}/g)!.map(b => parseInt(b, 2)))).update(step).digest()
    return String((hash.readUInt32BE(hash[19] & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0')
  }
}

const dialog = (page: Page) => page.locator('#login')
/** The app of somebody who scans the picture. Its first code is the one before, so it must not run out while it is typed. */
async function scan(page: Page) {
  const app = new App((await dialog(page).locator('code').textContent())!)
  const left = 30_000 - Date.now() % 30_000
  // A timer may be a little early.
  if (left < 4_000) await page.waitForTimeout(left + 100)
  return app
}
const press = (page: Page, name: string) => dialog(page).getByRole('button', { name, exact: true }).click()

/** Goes through the setup like the owner, up to the codes on paper. */
async function setUp(page: Page, server: Server) {
  await page.goto(`${server.url}/#setup=${server.setupCode}`)
  await expect(dialog(page)).toBeVisible()
  // Nothing opens below the dialog that cannot be closed.
  await page.keyboard.press('Control+o')
  await expect(page.locator('#quick')).toBeHidden()
  await dialog(page).getByLabel('Passwort (').fill(password)
  await press(page, 'Weiter')
  const app = await scan(page)
  await expect.poll(() => dialog(page).locator('img').evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0)
  await dialog(page).getByLabel('Code, den die App').fill(app.code())
  await press(page, 'Weiter')
  const codes = (await dialog(page).locator('.codes').textContent())!.split('\n')
  expect(codes).toHaveLength(10)
  await press(page, 'Ich habe sie gesichert')
  return { app, codes }
}
async function owner(page: Page, server: Server) {
  await server.start()
  const account = await setUp(page, server)
  await press(page, 'Später, unter „Konto“')
  await openNote(page, 'Schlafdruck')
  await saved(page)
  return account
}
async function signIn(page: Page, code: string, recovery = false) {
  await dialog(page).getByLabel('Passwort').fill(password)
  if (recovery) await press(page, 'Kein Zugriff auf die App? Wiederherstellungscode benutzen')
  await dialog(page).getByLabel(recovery ? 'Wiederherstellungscode' : 'Code aus').fill(code)
  await press(page, 'Anmelden')
}
async function otherDevice(browser: Browser, server: Server, code: string) {
  const page = await (await browser.newContext()).newPage()
  await page.goto(server.url)
  await signIn(page, code)
  await openNote(page, 'Schlafdruck')
  await saved(page)
  return page
}
async function account(page: Page) {
  if (!await page.locator('#list').isVisible()) await page.locator('#menu').click()
  await page.locator('#account-open').click()
  await expect(page.locator('#info-title')).toHaveText('Konto')
}
const row = (page: Page, text: string) => page.locator('#info .row').filter({ hasText: text })
/** The page may just be loading again, which it does after it has deleted its notes or found another vault. */
async function databases(page: Page): Promise<(string | undefined)[]> {
  for (let tries = 0; ; tries++) {
    try { return await page.evaluate(async () => (await indexedDB.databases()).map(d => d.name)) } catch (error) {
      if (tries === 3 || !String(error).includes('Execution context was destroyed')) throw error
      await page.waitForLoadState()
    }
  }
}

/** The server does what it is asked for, but the answer never arrives. */
const loseAnswer = (page: Page, path: string) => page.route(`**/api/v1/${path}`, async route => { await route.fetch(); await route.abort() })

/** Changes the database of the server while it is stopped. */
async function meanwhile(server: Server, sql: string) {
  await server.stop()
  const db = new DatabaseSync(server.database('accounts.db'))
  db.exec(sql)
  db.close()
  await server.start()
}

test('setting up, then signing in elsewhere with password and code or with a passkey', async ({ page, server, browser, context }) => {
  await context.credentials.install()
  await server.start()
  const { app, codes } = await setUp(page, server)
  await press(page, 'Passkey anlegen')
  await expect(dialog(page)).toBeHidden()
  expect(new URL(page.url()).hash).toBe('')
  await openNote(page, 'Schlafdruck')
  await saved(page)

  const second = await (await browser.newContext()).newPage()
  await second.goto(server.url)
  await expect(second.locator('#entries a')).toHaveCount(0)
  await signIn(second, '000000')
  await expect(dialog(second).getByRole('alert')).toHaveText('Passwort oder Code stimmt nicht.')
  await signIn(second, app.code())
  await openNote(second, 'Schlafdruck')
  await type(second, 'Vom zweiten Gerät')
  await has(page, 'Schlafdruck', 'Vom zweiten Gerät')
  await expect(page.locator('#toast')).toContainText('Neu angemeldet: Chrome auf')

  const third = await browser.newContext()
  await third.credentials.install()
  for (const { rpId, ...key } of await context.credentials.get({ rpId: 'localhost' })) await third.credentials.create(rpId, key)
  const phone = await third.newPage()
  await phone.goto(server.url)
  await press(phone, 'Mit Passkey anmelden')
  await openNote(phone, 'Schlafdruck')
  await has(phone, 'Schlafdruck', 'Vom zweiten Gerät')
  await account(phone)
  await expect(phone.locator('#info .row').filter({ hasText: 'zuletzt benutzt' })).toHaveCount(1)
  await expect(row(phone, 'gerade verbunden')).toHaveCount(3)

  const fourth = await (await browser.newContext()).newPage()
  await fourth.goto(server.url)
  await signIn(fourth, codes[0], true)
  await saved(fourth)
  await account(fourth)
  await expect(row(fourth, 'Wiederherstellungscodes')).toContainText('noch 9 von 10')
})

test('a password manager can be used while a dialog is open, the page behind it cannot', async ({ page, server }) => {
  await server.start()
  await page.goto(`${server.url}/#setup=${server.setupCode}`)
  await expect(dialog(page)).toBeVisible()
  await expect(dialog(page).getByLabel('Passwort (')).toBeFocused()
  // Like Bitwarden: a frame of its own in the page, above everything.
  await page.evaluate(() => {
    const frame = document.createElement('iframe')
    frame.id = 'manager'
    frame.style.cssText = 'position: fixed; top: 10px; right: 10px; width: 200px; height: 80px; z-index: 2147483647'
    document.body.append(frame)
    const unlock = frame.contentDocument!.createElement('button')
    unlock.textContent = 'Entsperren'
    unlock.onclick = () => { unlock.textContent = 'Entsperrt' }
    frame.contentDocument!.body.append(unlock)
  })
  const unlock = page.frameLocator('#manager').getByRole('button')
  await unlock.click()
  await expect(unlock).toHaveText('Entsperrt')
  const reachable = (id: string) => page.locator(id).evaluate((e: HTMLElement) => { e.focus(); return document.activeElement === e })
  const behind = await page.locator('#list').isVisible() ? '#new' : '#menu'
  expect(await reachable(behind)).toBe(false)
  await page.locator('#manager').evaluate(e => e.remove())

  await setUp(page, server)
  await press(page, 'Später, unter „Konto“')
  await expect.poll(() => reachable(behind)).toBe(true)
  // The connection comes only now, and the account needs one.
  await saved(page)
  // Two dialogs, one above the other. Closing them gives the focus back.
  await account(page)
  await row(page, 'meldet alle anderen').getByRole('button').click()
  await expect(dialog(page).getByLabel('Passwort (')).toBeFocused()
  expect(await reachable('#info-close')).toBe(false)
  await page.keyboard.press('Escape')
  await expect(dialog(page)).toBeHidden()
  expect(await reachable('#info-close')).toBe(true)
  await page.keyboard.press('Escape')
  await expect(page.locator('#info')).toBeHidden()
  await expect(page.locator('#account-open')).toBeFocused()
  // A window that was closed while it asked for its content again does not come back.
  await account(page)
  let answer: (() => void) | undefined
  await page.route('**/api/v1/account', async route => { await new Promise<void>(go => { answer = go }); await route.continue() })
  await row(page, 'meldet alle anderen').getByRole('button').click()
  await expect.poll(() => Boolean(answer)).toBe(true)
  for (const id of ['#login', '#info']) {
    await page.keyboard.press('Escape')
    await expect(page.locator(id)).toBeHidden()
  }
  const answered = page.waitForResponse('**/api/v1/account')
  answer!()
  await answered
  await page.waitForTimeout(200)
  await expect(page.locator('#info')).toBeHidden()
  // A form closes its dialog by itself.
  await openNote(page, 'Schlafdruck')
  await page.locator('#rename').click()
  await expect(page.locator('#name-input')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.locator('#name')).toBeHidden()
  await expect(page.locator('#rename')).toBeFocused()
})

test('signed out, one can go on writing, and it is sent after signing in again', async ({ page, server, browser }) => {
  test.setTimeout(40_000)
  const { app } = await owner(page, server)
  const other = await otherDevice(browser, server, app.code())
  await account(page)
  page.on('dialog', d => d.accept())
  await row(page, 'zuletzt').or(row(page, 'gerade verbunden')).getByRole('button', { name: 'Abmelden', exact: true }).first().click()
  await expect(status(other)).toContainText('Abgemeldet')
  await type(other, 'Ohne Anmeldung')
  await create(other, 'Neue Notiz')
  await type(other, 'auch neu')
  await other.reload()
  await expect(editor(other)).toContainText('auch neu')
  await expect(status(other)).toContainText('nur auf diesem Gerät')
  await expect(dialog(other)).toBeHidden()
  const window = await other.context().newPage()
  await window.goto(server.url)
  await expect(status(window)).toContainText('Abgemeldet')
  await other.locator('#signin').click()
  await signIn(other, app.code())
  await saved(other)
  // The other window finds out by itself.
  await expect(status(window)).toContainText('Alles auf dem Server', { timeout: 20_000 })
  await has(page, 'Schlafdruck', 'Ohne Anmeldung')
  await has(page, 'Neue Notiz', 'auch neu')
  await page.locator('#info-close').click()
  await type(page, 'Mit Verbindung')
  await saved(page)

  await server.stop()
  const db = new DatabaseSync(server.database())
  const written = db.prepare(`SELECT a.offline, a.source FROM authorship a
    JOIN docs ON docs.id = a.doc_id WHERE docs.path = 'Schlafdruck.md' ORDER BY a.id`).all().map(r => [r.source, r.offline])
  db.close()
  expect(written).toEqual([['folder', null], ['device', 1], ['device', 0]])
})

test('a lost device deletes its notes', async ({ page, server, browser }) => {
  const { app } = await owner(page, server)
  const lost = await otherDevice(browser, server, app.code())
  // Two windows, and one of them has something that never got out.
  const window = await lost.context().newPage()
  await window.goto(lost.url())
  await saved(window)
  await lost.context().setOffline(true)
  await type(lost, 'Nie gesendet')
  await account(page)
  page.on('dialog', d => d.accept())
  await page.locator('#info').getByRole('button', { name: 'Sperren und löschen' }).click()
  await expect(row(page, 'wird gelöscht, sobald')).toHaveCount(1)
  // Without a connection it knows nothing of it. Also if its cookie is gone by then.
  await lost.waitForTimeout(300)
  await expect(editor(lost)).toContainText('Nie gesendet')
  await lost.context().clearCookies()
  await lost.context().setOffline(false)
  await wake(lost)
  for (const p of [lost, window]) {
    await expect(dialog(p)).toBeVisible()
    await expect(p.locator('#entries a')).toHaveCount(0)
  }
  expect((await databases(lost)).filter(n => n !== 'vault-meta')).toEqual([])
  await page.locator('#info-close').click()
  await account(page)
  await expect(row(page, 'gesperrt und gelöscht')).toHaveCount(1)
  expect(await page.evaluate(() => (window as any).vault.getNote('Schlafdruck').toString())).not.toContain('Nie gesendet')
})

test('attachments are gone from this browser after signing out, which warns of one that never got out', async ({ page, server }) => {
  await owner(page, server)
  await page.route('**/api/v1/vaults/*/uploads/**', r => r.abort())
  await openNote(page, 'Bilder und Anhänge')
  const picture = page.locator('#editor .picture img').first()
  await expect.poll(() => picture.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0)
  const address = await page.evaluate(() => `/api/v1/vaults/${location.hash.slice(1, 37)}/files/${encodeURIComponent('Koffein im Blut.png')}`)
  expect(await page.evaluate(a => fetch(a).then(r => r.status), address)).toBe(200)
  await page.evaluate(() => {
    const data = new DataTransfer()
    data.items.add(new File(['x'], 'x.zip'))
    document.querySelector('#editor .cm-content')!.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data }))
  })
  await expect(page.locator('#status')).toContainText('1 Anhang nur auf diesem Gerät')
  expect((await databases(page)).filter(n => n?.startsWith('files-'))).toHaveLength(1)
  const asked: string[] = []
  page.on('dialog', d => { asked.push(d.message()); d.accept() })
  await account(page)
  await row(page, 'entfernt auch die Notizen').getByRole('button').click()
  await expect(dialog(page)).toBeVisible()
  expect(asked[0]).toContain('noch nicht auf dem Server')
  expect((await databases(page)).filter(n => n !== 'vault-meta')).toEqual([])
  expect(await page.evaluate(a => fetch(a).then(r => r.status), address)).toBe(401)
})

test('signing out removes the notes from this browser', async ({ page, server }) => {
  const { app } = await owner(page, server)
  const asked: string[] = []
  page.on('dialog', d => { asked.push(d.message()); d.accept() })
  await page.evaluate(() => localStorage.setItem('mode', 'inline'))
  const window = await page.context().newPage()
  await window.goto(page.url())
  await saved(window)
  await account(page)
  await row(page, 'entfernt auch die Notizen').getByRole('button').click()
  await expect(dialog(page)).toBeVisible()
  expect(asked[0]).toContain('Auf dem Server bleiben sie')
  expect((await databases(page)).filter(n => n !== 'vault-meta')).toEqual([])
  expect(await page.evaluate(() => localStorage.length)).toBe(0)
  await expect(dialog(window)).toBeVisible()
  await expect(window.locator('#entries a')).toHaveCount(0)
  await window.close()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await expect(dialog(page)).toBeVisible()
  await signIn(page, app.code())
  await openNote(page, 'Schlafdruck')
  await expect(editor(page)).not.toBeEmpty()
})

test('signing out removes the notes of all vaults and warns of what waits in another one', async ({ page, server }) => {
  await owner(page, server)
  const list = page.locator('#list')
  const menu = async () => { if (!await list.isVisible()) await page.locator('#menu').click(); await page.locator('#vault-open').click() }
  await menu()
  await page.getByRole('button', { name: 'Neuer Vault' }).click()
  await page.locator('#name-input').fill('Wissen')
  await page.locator('#name-ok').click()
  await expect(page.locator('#vault-name')).toHaveText('Wissen')
  await saved(page)
  await page.evaluate(() => navigator.serviceWorker.ready)
  await page.reload()
  await saved(page)
  await server.stop()
  await wake(page)
  await expect(status(page)).toContainText('Keine Verbindung')
  await create(page, 'Nur hier')
  await type(page, 'x')
  await menu()
  await page.locator('#info button.vault', { hasText: 'notizen' }).click()
  await expect(status(page)).toContainText('„Wissen“')
  // The server takes nothing for that vault, so it goes on waiting.
  await page.routeWebSocket(/\/sync$/, ws => { if (ws.url().includes(page.url().split('#')[1].slice(0, 36))) ws.connectToServer(); else ws.close() })
  await server.start()
  await page.reload()
  await expect(page.locator('#account-open')).toBeAttached()
  await expect(status(page)).toContainText('„Wissen“')
  expect((await databases(page)).filter(n => n?.startsWith('vault-') && n !== 'vault-meta')).toHaveLength(2)
  const asked: string[] = []
  page.on('dialog', d => { asked.push(d.message()); d.accept() })
  await expect(status(page)).not.toContainText(/Verbinde|Keine Verbindung/)
  await account(page)
  await row(page, 'entfernt auch die Notizen').getByRole('button').click()
  await expect(dialog(page)).toBeVisible()
  expect(asked[0]).toContain('gehen sie verloren')
  expect((await databases(page)).filter(n => n !== 'vault-meta')).toEqual([])
})

test('signing out also works if the answer to it gets lost', async ({ page, server, browser }) => {
  // Waits for what Vault only does after a while.
  test.slow()
  const { app } = await owner(page, server)
  const other = await otherDevice(browser, server, app.code())
  await loseAnswer(page, 'logout')
  page.on('dialog', d => d.accept())
  await account(page)
  await row(page, 'entfernt auch die Notizen').getByRole('button').click()
  await expect(dialog(page)).toBeVisible()
  expect((await databases(page)).filter(n => n !== 'vault-meta')).toEqual([])
  await account(other)
  await expect(other.locator('#info .row', { hasText: 'dieses Gerät' })).toHaveCount(1)
  await expect(row(other, 'abgemeldet')).toHaveCount(0)
})

test('a lost device that cannot delete its notes shows nothing of them and tries again', async ({ page, server, browser }) => {
  const { app } = await owner(page, server)
  const lost = await otherDevice(browser, server, app.code())
  await lost.evaluate(() => { indexedDB.open = indexedDB.deleteDatabase = () => { throw new Error('broken') } })
  page.on('dialog', d => d.accept())
  await account(page)
  await page.locator('#info').getByRole('button', { name: 'Sperren und löschen' }).click()
  await expect(lost.locator('body')).toHaveText(/^Dieses Gerät ist abgemeldet, aber seine Notizen ließen sich nicht löschen/)
  await page.locator('#info-close').click()
  await account(page)
  await expect(row(page, 'wird gelöscht, sobald')).toHaveCount(1)
  await lost.reload()
  await expect(dialog(lost)).toBeVisible()
  expect((await databases(lost)).filter(n => n !== 'vault-meta')).toEqual([])
  await page.locator('#info-close').click()
  await account(page)
  await expect(row(page, 'gesperrt und gelöscht')).toHaveCount(1)
})

test('a browser that knows an earlier vault shows the codes and offers what was never sent', async ({ page, server }) => {
  await owner(page, server)
  await server.stop()
  await type(page, 'Nie gesendet')
  await rm(server.state, { recursive: true })
  await rm(join(server.notes, '.vault'), { recursive: true })
  await server.start()
  await wake(page)
  await expect(page.locator('#signin')).toHaveText('Einrichten')
  // The new link in the same tab.
  await page.evaluate(code => { location.hash = `#setup=${code}` }, server.setupCode)
  await expect(dialog(page)).toBeVisible()
  expect(page.url()).not.toContain(server.setupCode)
  await dialog(page).getByLabel('Passwort (').fill(password)
  await press(page, 'Weiter')
  await dialog(page).getByLabel('Code, den die App').fill((await scan(page)).code())
  await press(page, 'Weiter')
  await expect(dialog(page).locator('.codes')).toBeVisible()
  await wake(page)
  await page.waitForTimeout(1500)
  await expect(dialog(page).locator('.codes')).toBeVisible()
  await press(page, 'Ich habe sie gesichert')
  await press(page, 'Später, unter „Konto“')

  await expect(status(page)).toContainText('Ungesicherte Notizen aus einem früheren Vault')
  // On a phone the list lies above it.
  const list = page.getByRole('button', { name: 'Liste schließen' })
  if (await list.isVisible()) await list.click()
  await status(page).click()
  await expect(page.locator('#info pre')).toContainText('Nie gesendet')
  await page.locator('#info-close').click()
  const asked: string[] = []
  page.on('dialog', d => { asked.push(d.message()); d.dismiss() })
  await account(page)
  await row(page, 'entfernt auch die Notizen').getByRole('button').click()
  await expect.poll(() => asked.join()).toContain('gehen sie verloren')
  await page.reload()
  await expect(status(page)).toContainText('Ungesicherte Notizen aus einem früheren Vault')
})

test('the setup never ends in a dialog that leads nowhere', async ({ page, server, browser }) => {
  await server.start()
  await page.goto(`${server.url}/#setup=${server.setupCode}`)
  await expect(dialog(page).getByLabel('Einrichtungscode')).toHaveCount(0)
  // The code from the link is outdated.
  await server.stop()
  await server.start()
  await dialog(page).getByLabel('Passwort (').fill(password)
  await press(page, 'Weiter')
  await expect(dialog(page).getByRole('alert')).toContainText('Der Einrichtungscode stimmt nicht')
  await dialog(page).getByLabel('Einrichtungscode').fill(server.setupCode)
  await dialog(page).getByLabel('Passwort (').fill(password)
  await press(page, 'Weiter')
  await dialog(page).getByLabel('Code, den die App').fill((await scan(page)).code())
  await loseAnswer(page, 'setup')
  await press(page, 'Weiter')
  await expect(dialog(page)).toBeHidden()
  await expect(page.locator('#toast')).toContainText('Wiederherstellungscodes konnten nicht gezeigt werden')
  await openNote(page, 'Schlafdruck')

  // Somebody waits with the wrong form while the login is reset.
  const other = await (await browser.newContext()).newPage()
  await other.goto(server.url)
  await expect(other.locator('#login-title')).toHaveText('Anmelden')
  await server.stop()
  await writeFile(join(server.database(), '..', 'anmeldung-zuruecksetzen'), '')
  await server.start()
  await wake(other)
  await expect(other.locator('#login-title')).toHaveText('Vault einrichten')
  await expect(dialog(other).getByLabel('Einrichtungscode')).toBeVisible()
})

test('it is noted when something was written and whether without a connection', async ({ page, server }) => {
  const line = await wire(page)
  await owner(page, server)
  let lost = 0
  line.fromPage = m => typeof m === 'string' || m[0] !== 3 || !++lost
  await type(page, 'Verbunden')
  await expect.poll(() => lost).toBeGreaterThan(0)
  await line.cut()
  await page.evaluate(() => { const real = Date.now; Date.now = () => real() - 6 * 60_000 })
  await type(page, 'Morgens')
  await page.evaluate(() => { const shifted = Date.now; Date.now = () => shifted() + 6 * 60_000 })
  await type(page, 'Abends')
  line.fromPage = () => true
  await line.join()
  await saved(page)
  await server.stop()
  const db = new DatabaseSync(server.database())
  const written = db.prepare("SELECT until - start AS letters, offline FROM authorship WHERE source = 'device' ORDER BY id").all().map(r => [r.letters, r.offline])
  db.close()
  expect(written).toEqual([['Verbunden'.length, 0], ['Morgens'.length, 1], ['Abends'.length, 1]])
})

test('what one user has not sent never goes out in the name of another', async ({ page, server }) => {
  const { codes } = await owner(page, server)
  await server.stop()
  await type(page, 'Nur von mir')
  await server.start()
  // As if somebody else had an account and signed in here.
  await meanwhile(server, `PRAGMA foreign_keys = OFF; UPDATE users SET id = randomblob(16);
    UPDATE recovery_codes SET user_id = (SELECT id FROM users); UPDATE devices SET state = 'ended'`)
  await wake(page)
  await expect(status(page)).toContainText('Abgemeldet')
  await stored(page)
  const before = await databases(page)
  await page.locator('#signin').click()
  await signIn(page, codes[0], true)
  await expect.poll(async () => (await databases(page)).length).toBe(before.length + 2)
  await saved(page)
  await expect(status(page)).toHaveText(/^Alles auf dem Server/)
  await expect(editor(page)).not.toContainText('Nur von mir')
})

test('changing how one signs in needs a fresh login', async ({ page, server, context }) => {
  await context.credentials.install()
  const { app } = await owner(page, server)
  await meanwhile(server, 'UPDATE devices SET confirmed_at = confirmed_at - 600000')
  await wake(page)
  await saved(page)
  await account(page)
  await row(page, 'Wiederherstellungscodes').getByRole('button').click()
  await expect(page.locator('#login-title')).toHaveText('Zur Sicherheit noch einmal anmelden')
  await page.locator('#login-close').click()
  await expect(dialog(page)).toBeHidden()
  await page.locator('#info').getByRole('button', { name: 'Passkey anlegen' }).click()
  await signIn(page, app.code())
  await expect(page.locator('#toast')).toContainText('Passkey gespeichert')
  await expect(row(page, 'noch nie benutzt')).toHaveCount(1)
  await expect(row(page, 'dieses Gerät')).toHaveCount(1)

  // What is said about the dialog on top has to be seen there.
  await row(page, 'Wiederherstellungscodes').getByRole('button').click()
  await press(page, 'Kopieren')
  await expect(page.locator('#toast')).toContainText(/opier/)
  await page.locator('#toast').click({ trial: true })
  await press(page, 'Ich habe sie gesichert')

  await row(page, 'meldet alle anderen').getByRole('button').click()
  await dialog(page).getByLabel('Passwort (').fill('ein anderes Passwort')
  await press(page, 'Ändern')
  await expect(page.locator('#toast')).toContainText('Das Passwort ist geändert')
  await row(page, 'die alte App gilt').getByRole('button').click()
  const next = await scan(page)
  await dialog(page).getByLabel('Code, den').fill(next.code())
  await press(page, 'Weiter')
  await expect(page.locator('#toast')).toContainText('Codes der neuen App')
  page.on('dialog', d => d.accept())
  await row(page, 'noch nie benutzt').getByRole('button').click()
  await expect(row(page, 'noch nie benutzt')).toHaveCount(0)
})

test('a passkey only counts if the finger or the PIN was checked', async ({ page, server, context }) => {
  // The authenticator of Chrome, because it also signs without checking if the page does not ask for it.
  await page.addInitScript(() => {
    const real = navigator.credentials.get.bind(navigator.credentials)
    navigator.credentials.get = o => {
      if ((window as any).careless) o!.publicKey!.userVerification = 'discouraged'
      return real(o)
    }
  })
  const cdp = await context.newCDPSession(page)
  await cdp.send('WebAuthn.enable')
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true }
  })
  await owner(page, server)
  await account(page)
  await page.locator('#info').getByRole('button', { name: 'Passkey anlegen' }).click()
  await expect(page.locator('#toast')).toContainText('Passkey gespeichert')
  await context.clearCookies()
  await page.reload()
  await page.locator('#signin').click()
  await page.evaluate(() => { (window as any).careless = true })
  await press(page, 'Mit Passkey anmelden')
  await expect(dialog(page).getByRole('alert')).toHaveText('Dieser Passkey passt nicht zu diesem Vault.')
  await page.evaluate(() => { (window as any).careless = false })
  // Wrong passwords do not keep the passkey out, and signing in starts the count again.
  const guess = (times: number) => page.evaluate(async times => {
    let last = 0
    for (let i = 0; i < times; i++) {
      const body = JSON.stringify({ password: 'geraten geraten', code: '1', name: '' })
      last = (await fetch('/api/v1/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body })).status
    }
    return last
  }, times)
  expect(await guess(6)).toBe(429)
  await press(page, 'Mit Passkey anmelden')
  await saved(page)
  expect(await guess(4)).toBe(403)
})

test.describe('without a login', () => {
  test.use({ login: false })
  test('what was written before there was a login is offered after it', async ({ page, server }) => {
    await server.start()
    const url = server.url.replace('127.0.0.1', 'localhost')
    await page.goto(url)
    await openNote(page, 'Schlafdruck')
    await saved(page)
    await server.stop()
    await type(page, ' Vor der Anmeldung.')
    await expect(status(page)).toContainText('nur auf diesem Gerät')
    await stored(page)
    await page.goto('about:blank')
    Object.assign(server, { login: true, url })
    await server.start()
    await setUp(page, server)
    await press(page, 'Später, unter „Konto“')
    await expect(status(page)).toContainText('Ungesicherte Notizen aus einem früheren Vault')
  })

  test('nobody is asked for one', async ({ page, server }) => {
    await server.start()
    await page.goto(server.url)
    await openNote(page, 'Schlafdruck')
    await saved(page)
    for (const id of ['account-open', 'signin', 'login']) await expect(page.locator(`#${id}`)).toBeHidden()
  })
})

test('the history says on which device something was written', async ({ page, browser, server }) => {
  test.slow()
  const own = await wire(page)
  const { app } = await owner(page, server)
  const other = await (await browser.newContext({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) Safari/604.1' })).newPage()
  const line = await wire(other)
  await other.goto(server.url)
  await signIn(other, app.code())
  await openNote(other, 'Schlafdruck')
  await saved(other)
  await line.cut()
  await type(other, '\nUnterwegs 🍵 notiert.')
  await line.join()
  await saved(other)
  await has(page, 'Schlafdruck', 'notiert.')
  await type(page, ' Zu Hause ergänzt.')
  await saved(page)
  await page.locator('#rename').click()
  await page.locator('#name-input').fill('Druck')
  await page.locator('#name-ok').click()
  await expect(page.locator('#title')).toContainText('Druck')
  // Renaming offers to undo it as well. That must not be hit instead while the server is still deleting.
  await expect(page.locator('#toast')).toContainText('angepasst')
  const held: (string | Buffer)[] = []
  own.fromServer = m => { held.push(m); return false }
  setTimeout(() => { own.fromServer = () => true; for (const m of held) own.socket!.send(m) }, 1500)
  await page.locator('#delete').click()
  await expect(page.locator('#toast')).toBeHidden({ timeout: 300 })
  await page.locator('#toast').getByText('Rückgängig').click()
  await expect(editor(page)).toContainText('Zu Hause')

  await page.locator('#history-open').click()
  const entries = page.locator('#info .versions > *:not(h2)')
  const chrome = /Chrome auf (Windows|Android|Linux|Mac)/
  await expect(entries.nth(0)).toContainText('Vor dem Löschen')
  // Not that they have deleted it.
  await expect(entries.nth(0)).toContainText('geschrieben: ')
  await expect(entries.nth(0)).toContainText('Safari auf iPhone, ohne Verbindung')
  await expect(entries.nth(0)).toContainText(chrome)
  await expect(entries.nth(1)).toContainText('Umbenannt')
  await expect(entries.nth(1)).toContainText(chrome)
  await expect(entries.nth(1)).not.toContainText('geschrieben: ')
  await entries.last().click()
  // Off until somebody wants to know.
  await expect(page.locator('#compare .by')).toHaveCount(0)
  await page.locator('#compare-who input').check()
  await expect(page.locator('#compare .by')).toContainText('Safari auf iPhone, ohne Verbindung')
  await expect(page.locator('#compare .by')).toContainText(chrome)
  // Every part has the number of its writer, also behind a letter that counts as two.
  const parts = page.locator('#compare .line.new ins')
  await expect(parts.filter({ hasText: 'Zu Hause' })).toHaveText(/^ Zu Hause ergänzt\.\d$/)
  await expect(parts.filter({ hasText: 'Unterwegs' })).toHaveText(/^Unterwegs 🍵 notiert\.\d$/)
  expect(await parts.filter({ hasText: 'Zu Hause' }).getAttribute('title')).toMatch(chrome)

  // The window with the account does not come up instead of what was opened after it.
  await page.locator('#compare-close').click()
  await page.locator('#info-close').click()
  let go = () => {}
  const wait = new Promise<void>(ok => { go = ok })
  await page.route(/\/api\/v1\/account$/, async route => { await wait; await route.continue() })
  if (!await page.locator('#list').isVisible()) await page.locator('#menu').click()
  await page.locator('#account-open').click()
  await page.locator('#trash-open').click()
  await expect(page.locator('#info-title')).toHaveText('Papierkorb')
  const answer = page.waitForResponse(/\/api\/v1\/account$/)
  go()
  await answer
  await page.waitForTimeout(300)
  await expect(page.locator('#info-title')).toHaveText('Papierkorb')

  // Signed out while the window is open.
  await meanwhile(server, 'DELETE FROM devices')
  await expect(status(page)).toContainText('Abgemeldet', { timeout: 15_000 })
})
