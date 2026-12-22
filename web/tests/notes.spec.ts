import { Page } from '@playwright/test'
import { cp, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, Server, test } from './fixture'
import { create, device, editor, has, openAt, openNote, saved, status, text, type } from './page'

const embed = (page: Page, target: string) => page.locator(`.embed[data-target="${target}"]`)
const toast = (page: Page) => page.locator('#toast')
async function rename(page: Page, name: string) {
  await page.locator('#rename').click()
  await page.locator('#name-input').fill(name)
  await page.locator('#name-ok').click()
}
async function write(server: Server, path: string, content: string) {
  await mkdir(join(server.notes, path, '..'), { recursive: true })
  await writeFile(join(server.notes, path), content)
}

test('names match by file name, by path and by its end', async ({ page, server }) => {
  await write(server, 'Tief/Unten/Gru\u0308n.md', 'tief')
  await write(server, 'Kurz/Gru\u0308n.md', 'kurz')
  await write(server, 'Alt/Gru\u0308n.md', 'alt')
  await server.start()
  await openAt(page, server)
  const found: Record<string, string | undefined> = {
    'gr\u00fcn': 'alt', 'GR\u00dcN.md': 'alt', 'kurz/gr\u00fcn': 'kurz', 'Unten/Gr\u00fcn': 'tief', 'Tief/Unten/Gr\u00fcn.md': 'tief', 'ten/Gr\u00fcn': undefined, 'r\u00fcn': undefined
  }
  for (const [name, content] of Object.entries(found)) await expect.poll(() => text(page, name), name).toBe(content)
})

test('an embed follows its note: created, filled, renamed, deleted', async ({ page, browser, server }) => {
  await server.start()
  await openAt(page, server)
  await type(page, '\n![[Neuling]]\n![[Neuling#Teil]]\n')
  await expect(embed(page, 'Neuling')).toHaveText('„Neuling“ gibt es nicht.')
  const other = await device(browser, server)
  await create(other, 'Vorher')
  await type(other, 'Hallo')
  await saved(other)
  await expect(embed(page, 'Neuling')).toHaveText('„Neuling“ gibt es nicht.')
  await rename(other, 'Neuling')
  await expect(embed(page, 'Neuling')).toContainText('Hallo')
  await expect(embed(page, 'Neuling#Teil')).toHaveText('„Teil“ gibt es in „Neuling“ nicht.')
  await type(other, '\n# Teil\nInhalt')
  await expect(embed(page, 'Neuling#Teil')).toContainText('Inhalt')
  // The server changes the links to it as well.
  await rename(other, 'Altling')
  await expect(embed(page, 'Altling')).toContainText('Hallo')
  await other.locator('#delete').click()
  await expect(embed(page, 'Altling')).toHaveText('„Altling“ gibt es nicht.')
})

test('the open page follows its note: renamed, deleted, brought back', async ({ page, browser, server }) => {
  await server.start()
  await openAt(page, server)
  const other = await device(browser, server)
  await rename(other, 'Abend/M\u00fcdigkeit')
  await expect(page.locator('#title')).toHaveText('M\u00fcdigkeitAbend')
  await other.locator('#delete').click()
  await expect(page.locator('#editor')).toContainText('gibt es nicht mehr')
  await toast(other).getByText('Rückgängig').click()
  await expect(editor(page)).toContainText('Schlafdruck ist')
  await expect(editor(other)).toContainText('Schlafdruck ist')
  await type(page, 'Weiter')
  await has(other, 'Müdigkeit', 'Weiter')
})

test('renaming to a taken or impossible name says why', async ({ page, server }) => {
  await server.start()
  await openAt(page, server)
  await rename(page, 'koffein')
  await expect(toast(page)).toContainText('gibt es schon')
  await rename(page, 'Was?')
  await expect(toast(page)).toContainText('Dieser Name geht nicht')
  await expect(page.locator('#title')).toHaveText('Schlafdruck')
})

test('text typed right before deleting does not bring the note back', async ({ page, server }) => {
  await server.start()
  await openAt(page, server)
  await saved(page)
  await editor(page).focus()
  await page.keyboard.type('Rest')
  await page.locator('#delete').click()
  await expect(toast(page)).toContainText('Papierkorb')
  await page.waitForTimeout(300)
  expect(await text(page, 'Schlafdruck')).toBeUndefined()
})

test('a deleted note comes back from the trash', async ({ page, server }) => {
  await server.start()
  await openAt(page, server)
  await page.locator('#delete').click()
  await expect(toast(page)).toContainText('Papierkorb')
  if (!await page.locator('#list').isVisible()) await page.locator('#menu').click()
  await page.locator('#trash-open').click()
  await page.locator('#info .row', { hasText: 'Schlafdruck' }).getByRole('button').click()
  await expect(page.locator('#title')).toHaveText('Schlafdruck')
  await expect(editor(page)).toContainText('Schlafdruck ist')
})

test('an old version can be read and brought back', async ({ page, browser, server }) => {
  await server.start()
  await openAt(page, server)
  const before = await text(page, 'Schlafdruck')
  const other = await device(browser, server)
  await type(page, '<b>Unfug</b>')
  await saved(page)
  await page.locator('#history-open').click()
  await page.locator('.versions button').last().click()
  await expect(page.locator('#info pre')).toHaveText(before!)
  await page.getByText('Diese Fassung wiederherstellen').click()
  await expect.poll(() => text(page, 'Schlafdruck')).toBe(before)
  await expect.poll(() => text(other, 'Schlafdruck')).toBe(before)
  // What was replaced is a version too, and its text is never read as HTML.
  await page.locator('#history-open').click()
  await page.locator('.versions button').first().click()
  await expect(page.locator('#info pre')).toContainText('<b>Unfug</b>')
})

test('without a connection rename, delete, trash and history say that they need one', async ({ page, server }) => {
  await server.start()
  await openAt(page, server)
  await saved(page)
  await server.kill()
  await expect(status(page)).toContainText('Keine Verbindung')
  for (const id of ['rename', 'delete', 'history-open', 'trash-open']) {
    if (id === 'trash-open' && !await page.locator('#list').isVisible()) await page.locator('#menu').click()
    await page.locator('#toast').evaluate((e: HTMLElement) => { e.hidden = true })
    await page.locator(`#${id}`).click()
    await expect(toast(page), id).toContainText('nur mit Verbindung')
  }
  expect(await text(page, 'Schlafdruck')).toContain('Schlafdruck ist')
})

test('swapping one emoji for a similar one keeps both whole', async ({ page, browser, server }) => {
  await server.start()
  await openAt(page, server, 'Koffein')
  const cdp = await page.context().newCDPSession(page)
  await editor(page).focus()
  await page.keyboard.press('Control+End')
  for (const emoji of ['😀', '😁', '😂']) await cdp.send('Input.imeSetComposition', { text: emoji, selectionStart: 2, selectionEnd: 2 })
  await cdp.send('Input.insertText', { text: '😂' })
  await page.keyboard.type('!')
  await saved(page)
  await expect.poll(() => text(page, 'Koffein')).toMatch(/nach\n?😂!$/)
  const other = await device(browser, server, 'Koffein')
  expect(await text(other, 'Koffein')).toBe(await text(page, 'Koffein'))
  // The same as one change from the middle of the character, and as a deletion of its second half.
  const results = await page.evaluate(() => {
    const { live } = (window as any).vault
    const [view, shared] = [...live][0]
    const at = view.state.doc.toString().indexOf('😂')
    view.dispatch({ changes: { from: at + 1, to: at + 2, insert: '😁'[1] } })
    const swapped = shared.toString().slice(at)
    view.dispatch({ changes: [{ from: at, insert: 'x' }, { from: at + 1, to: at + 2 }] })
    return [swapped, view.state.doc.toString() === shared.toString()]
  })
  expect(results).toEqual(['😁!', true])
})

test('a change that would make a note too large is refused', async ({ page, server }) => {
  await write(server, 'Lang.md', 'a'.repeat(999_990))
  await server.start()
  await openAt(page, server, 'Lang')
  await editor(page).focus()
  await page.keyboard.insertText('b'.repeat(11))
  await expect(toast(page)).toContainText('höchstens 1 Million Zeichen')
  expect((await text(page, 'Lang'))!.length).toBe(999_990)
  await page.keyboard.insertText('b'.repeat(10))
  expect((await text(page, 'Lang'))!.length).toBe(1_000_000)
})

test('the normal build works under the policy and has no test access', async ({ page, server }) => {
  await server.start('dist')
  await page.goto(server.url)
  await openNote(page, 'Koffein und Schlaf')
  await expect(editor(page)).toContainText('Diese Seite sammelt Notizen')
  await saved(page)
  expect(await status(page).textContent()).toBe('Alles auf dem Server')
  expect(await page.evaluate(() => 'vault' in window)).toBe(false)
})

test('an update replaces all files together', async ({ page, server }) => {
  // The normal build and the test build are two different versions.
  const web = join(server.dir, 'web')
  await cp('dist', web, { recursive: true })
  await server.start(web)
  const version = () => page.evaluate(() => 'vault' in window)
  await page.goto(server.url)
  await page.evaluate(() => navigator.serviceWorker.ready)
  await server.kill()
  await page.reload()
  expect(await version()).toBe(false)
  await server.start('dist-test')
  await page.reload()
  expect(await version()).toBe(false)
  // The browser looks for a new version a moment after a page was opened.
  await expect.poll(async () => { await page.reload(); return version() }, { intervals: [2500], timeout: 15_000 }).toBe(true)
  await server.kill()
  await page.reload()
  expect(await version()).toBe(true)
  await openNote(page, 'Koffein')
})
