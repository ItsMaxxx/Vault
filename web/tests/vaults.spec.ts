import type { Browser, Page } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, Server, test } from './fixture'
import { create, device, editor, has, openAt, openNote, saved, status, text, type, wake } from './page'

// docs/speichern-und-abgleich.md, "Mehrere Vaults".

const vaultName = (page: Page) => page.locator('#vault-name')
async function menu(page: Page) {
  if (!await page.locator('#list').isVisible()) await page.locator('#menu').click()
  await page.locator('#vault-open').click()
}
async function newVault(page: Page, name: string) {
  await menu(page)
  await page.getByRole('button', { name: 'Neuer Vault' }).click()
  await page.locator('#name-input').fill(name)
  await page.locator('#name-ok').click()
}
async function choose(page: Page, name: string) {
  await menu(page)
  await page.locator('#info button.vault', { hasText: name }).click()
  await expect(vaultName(page)).toHaveText(name)
}
const listed = (page: Page) => page.locator('#entries a.note > span:first-child').allTextContents()
const file = (server: Server, path: string) => readFile(join(server.state, 'vaults', path), 'utf8').catch(() => '')
const settled = (page: Page) => page.evaluate(() => navigator.serviceWorker.ready.then(() => {}))
/** The first page to load is not yet kept by the service worker. */
async function kept(page: Page) {
  await settled(page)
  await page.reload()
  await saved(page)
  await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true)
}
async function withTwo(page: Page, server: Server) {
  await server.start()
  await openAt(page, server)
  await saved(page)
  await newVault(page, 'Wissen')
  await expect(vaultName(page)).toHaveText('Wissen')
  await saved(page)
}
async function second(browser: Browser, server: Server) {
  const page = await device(browser, server)
  await saved(page)
  return page
}

test('a new vault is empty and keeps its notes, names and links to itself', async ({ page, server }) => {
  await withTwo(page, server)
  expect(await listed(page)).toEqual([])
  await create(page, 'Schlafdruck')
  await type(page, 'Aus der [[Koffein]]-Datenbank #wissen')
  await saved(page)
  await expect.poll(() => file(server, 'Wissen/Schlafdruck.md')).toContain('Datenbank')
  // A note of the other vault is neither linked nor found.
  await editor(page).getByText('Koffein').click({ modifiers: ['Control'] })
  await expect(page.locator('#toast')).toContainText('„Koffein“ gibt es noch nicht')

  const address = page.url()
  await choose(page, 'Notizen')
  await saved(page)
  expect(await listed(page)).toContain('Koffein')
  expect(await text(page, 'Schlafdruck')).not.toContain('Datenbank')
  await page.locator('#filter').fill('Datenbank')
  await expect(page.locator('#entries')).not.toContainText('#wissen')
  expect(await readFile(join(server.notes, 'Schlafdruck.md'), 'utf8')).not.toContain('Datenbank')

  // The address of a note leads into its vault, also with the back button and in a new window.
  await page.goBack()
  await expect(vaultName(page)).toHaveText('Wissen')
  const other = await page.context().newPage()
  await other.goto(address)
  await expect(vaultName(other)).toHaveText('Wissen')
  await expect(editor(other)).toContainText('Datenbank')
  await other.goto(server.url)
  await expect(vaultName(other)).toHaveText('Wissen')
})

test('an address from before there were several vaults leads to the first one', async ({ page, server }) => {
  await server.start()
  await openAt(page, server)
  const note = page.url().replace(/#[^/]+\//, '#')
  await newVault(page, 'Wissen')
  await expect(vaultName(page)).toHaveText('Wissen')
  await saved(page)
  await page.goto(note)
  await expect(vaultName(page)).toHaveText('Notizen')
  await expect(page.locator('#title')).toContainText('Schlafdruck')
  await expect(editor(page)).toBeVisible()
})

test('two devices without a connection write into both vaults, and nothing lands in the wrong one', async ({ page, browser, server }) => {
  test.slow()
  await withTwo(page, server)
  await create(page, 'Gemeinsam')
  await type(page, 'Anfang.')
  await saved(page)
  const other = await second(browser, server)
  await choose(other, 'Wissen')
  await openNote(other, 'Gemeinsam')
  await saved(other)
  for (const p of [page, other]) await kept(p)

  await server.stop()
  for (const [p, who] of [[page, 'Erstes'], [other, 'Zweites']] as const) {
    await wake(p)
    await expect(status(p)).toContainText('Keine Verbindung')
    await openNote(p, 'Gemeinsam')
    await type(p, ` ${who} in Wissen.`)
    await create(p, `Neu ${who}`)
    await type(p, `Neu von ${who}`)
    await choose(p, 'Notizen')
    await openNote(p, 'Schlafdruck')
    await type(p, ` ${who} in Notizen.`)
    // It says what waits in the vault that is not open.
    await expect(status(p)).toContainText(/„Wissen“: \d+ Änderungen nur auf diesem Gerät/, { timeout: 15_000 })
  }
  await server.start()
  for (const p of [page, other]) {
    await wake(p)
    // Also what waits in the other vault gets out, without anybody opening it.
    await expect(status(p)).toContainText('Alles auf dem Server', { timeout: 30_000 })
  }
  for (const who of ['Erstes', 'Zweites']) {
    await expect.poll(() => file(server, 'Wissen/Gemeinsam.md'), { timeout: 10_000 }).toContain(`${who} in Wissen.`)
    await expect.poll(() => file(server, `Wissen/Neu ${who}.md`)).toBe(`Neu von ${who}`)
    await expect.poll(() => readFile(join(server.notes, 'Schlafdruck.md'), 'utf8')).toContain(`${who} in Notizen.`)
  }
  expect(await file(server, 'Wissen/Gemeinsam.md')).not.toContain('in Notizen')
  expect(await readFile(join(server.notes, 'Schlafdruck.md'), 'utf8')).not.toContain('in Wissen')
  for (const p of [page, other]) {
    await choose(p, 'Wissen')
    await saved(p)
    for (const who of ['Erstes', 'Zweites']) await has(p, 'Gemeinsam', `${who} in Wissen.`)
    expect((await listed(p)).sort()).toEqual(['Gemeinsam', 'Neu Erstes', 'Neu Zweites'])
  }
})

test('a vault that was never open here says so without a connection', async ({ page, browser, server }) => {
  await withTwo(page, server)
  const other = await second(browser, server)
  await kept(other)
  await server.stop()
  await wake(other)
  await expect(status(other)).toContainText('Keine Verbindung')
  await menu(other)
  await other.locator('#info button.vault', { hasText: 'Wissen' }).click()
  await expect(other.locator('#toast')).toContainText('noch nie offen')
  await expect(vaultName(other)).toHaveText('Notizen')
})

test('names can be changed, and every window learns it', async ({ page, browser, server }) => {
  await withTwo(page, server)
  const other = await second(browser, server)
  await menu(page)
  await page.locator('#info .row', { hasText: 'Notizen' }).getByRole('button', { name: 'Umbenennen' }).click()
  await page.locator('#name-input').fill('wissen')
  await page.locator('#name-ok').click()
  await expect(page.locator('#name-problem')).toContainText('gibt es schon')
  await page.locator('#name-input').fill('Privat')
  await page.locator('#name-ok').click()
  await expect(vaultName(other)).toHaveText('Privat')
  await expect(other.locator('#title')).toContainText('Privat')
  await other.reload()
  await expect(vaultName(other)).toHaveText('Privat')
})

test('with one vault nothing in the header changes', async ({ page, server }) => {
  await server.start()
  await openAt(page, server)
  await expect(page.locator('#title')).not.toContainText('Notizen')
  await expect(page.locator('body')).not.toHaveClass(/several/)
})
