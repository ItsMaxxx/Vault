import { Page } from '@playwright/test'
import { cp } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from './fixture'
import { create, device, editor, has, keyboard, openAt, openNote, reveal, saved, status, text, type, wire, write, writeLargePage } from './page'

const embed = (page: Page, target: string) => page.locator(`.embed[data-target="${target}"]`)
const toast = (page: Page) => page.locator('#toast')
async function rename(page: Page, name: string) {
  await page.locator('#rename').click()
  await page.locator('#name-input').fill(name)
  await page.locator('#name-ok').click()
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
  await page.locator('#info .row', { hasText: 'Schlafdruck' }).getByRole('button', { name: 'Wiederherstellen' }).click()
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
  await page.locator('.versions > button').last().click()
  await page.locator('#compare-text').click()
  await expect(page.locator('#compare pre')).toHaveText(before!)
  await page.getByText('Diese Fassung wiederherstellen').click()
  await expect.poll(() => text(page, 'Schlafdruck')).toBe(before)
  await expect.poll(() => text(other, 'Schlafdruck')).toBe(before)
  await expect(page.locator('#compare')).toBeHidden()
  await expect(page.locator('#info')).toBeHidden()
  // What was replaced is a version too, and its text is never read as HTML. Renaming the note is in the history as well, but has no text.
  await page.locator('#rename').click()
  await page.locator('#name-input').fill('Druck')
  await page.locator('#name-ok').click()
  await expect(page.locator('#title')).toContainText('Druck')
  await page.locator('#history-open').click()
  await page.locator('.versions > button').first().click()
  await expect(page.locator('#compare .line.old')).toContainText('<b>Unfug</b>')
  await page.locator('#compare-text').click()
  await expect(page.locator('#compare pre')).toContainText('<b>Unfug</b>')
})

test('without a connection rename, delete, trash and history say that they need one', async ({ page, server }) => {
  await server.start()
  await openAt(page, server)
  await saved(page)
  await server.kill()
  await expect(status(page)).toContainText('Keine Verbindung')
  for (const id of ['rename', 'delete', 'history-open', 'trash-open', 'vault-history']) {
    if (['trash-open', 'vault-history'].includes(id) && !await page.locator('#list').isVisible()) await page.locator('#menu').click()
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
  // Waits for what Vault only does after a while.
  test.slow()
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
  // Nobody has touched the page yet, so the new version comes by itself, once.
  let loads = 0
  page.on('load', () => loads++)
  await page.reload()
  await expect.poll(() => version().catch(() => false), { timeout: 15_000 }).toBe(true)
  await page.waitForTimeout(3000)
  expect(loads).toBe(2)
  await expect(page.locator('#update')).toBeHidden()
  await server.kill()
  await page.reload()
  expect(await version()).toBe(true)
  await openNote(page, 'Koffein')
})

test('who is writing is asked before the page loads a new version', async ({ page, server }) => {
  const web = join(server.dir, 'web')
  await cp('dist', web, { recursive: true })
  await server.start(web)
  await page.goto(server.url)
  await page.evaluate(() => navigator.serviceWorker.ready)
  await page.reload()
  await openNote(page, 'Koffein')
  await editor(page).click()
  await page.keyboard.press('Control+End')
  await page.keyboard.type('Vorher ')
  // The page stays open while Vault is started again with a new version.
  await server.stop()
  await server.start('dist-test')
  await page.keyboard.type('nachher')
  await expect(page.locator('#update')).toBeVisible({ timeout: 20_000 })
  expect(await page.evaluate(() => 'vault' in window)).toBe(false)
  await page.locator('#update').click()
  await expect.poll(() => page.evaluate(() => 'vault' in window).catch(() => false)).toBe(true)
  await expect(page.locator('#update')).toBeHidden()
  await has(page, 'Koffein', 'Vorher nachher')
})

test('a word being typed stays whole when the note changes elsewhere', async ({ page, browser, server }) => {
  await server.start()
  await openAt(page, server, 'Koffein')
  const other = await device(browser, server, 'Koffein')
  await editor(page).focus()
  await page.keyboard.press('Control+End')
  const { compose, accept } = await keyboard(page)
  await compose('S', 'Sc', 'Sch')
  await editor(other).focus()
  await other.keyboard.press('Control+Home')
  await other.keyboard.type('Z')
  await has(page, 'Koffein', 'Z## Kurz')
  await compose('Schl', 'Schla', 'Schlaf')
  await accept('Schlaf')
  await saved(page)
  expect((await text(page, 'Koffein'))!.split('\n').at(-1)).toMatch(/Schlaf$/)
  expect((await text(page, 'Koffein'))!.match(/laf/g)).toHaveLength(1)
})

for (const shown of ['page', 'embed', 'sheet']) test(`a word being typed in the ${shown} stays whole when its own line changes elsewhere`, async ({ page, server }) => {
  test.setTimeout(40_000)
  const line = 'Anfang Mitte Ende', before = '## Teil\nVor\n', after = '\nNach\n## Danach'
  await write(server, 'Eins.md', before + line + after)
  await write(server, 'Hülle.md', shown === 'page' ? '' : '![[Eins#Teil]]\n')
  await server.start()
  await openAt(page, server, shown === 'page' ? 'Eins' : 'Hülle')
  await page.selectOption('#mode', shown === 'sheet' ? 'sheet' : 'inline')
  if (shown === 'sheet') await page.locator('.embed.tap .cm-line').first().click()
  await page.evaluate(shown => { (window as any).view = [...(window as any).vault.live.keys()].find((v: any) => shown === 'page' || v.dom.closest(shown === 'sheet' ? '#sheet' : '.embed')) }, shown)
  const { compose, accept } = await keyboard(page)
  /** Replaces a part of the line as another device does. */
  const change = (from: number, to: number, what: string) => page.evaluate(([from, to, what]) => {
    const t = (window as any).vault.getNote('Eins')
    t.doc.transact(() => { t.delete(from, to - from); t.insert(from, what) })
  }, [before.length + from, before.length + to, what] as const)
  const wrong: string[] = []
  for (const caret of [0, 8, 17]) for (const [gone, what] of [[0, 'QQ'], [2, ''], [2, 'QQ']] as const) for (let at = 0; at <= line.length + 3 - gone; at += 3) {
    await page.evaluate(n => { const { view } = window as any; view.focus(); view.dispatch({ selection: { anchor: n } }) }, before.length + caret)
    await compose('x', 'xy', 'xyz')
    await change(at, at + gone, what)
    await compose('xyzv')
    await accept('xyzvw')
    // The rest of the word follows its third letter, whatever became of that one.
    const letters = [...line.slice(0, caret), 'x', 'y', 'z', ...line.slice(caret)].map((c, i) => i >= at && i < at + gone ? '' : c)
    letters[caret + 2] += 'vw'
    await expect.poll(() => page.evaluate(() => (window as any).view.state.doc.toString() === (window as any).vault.getNote('Eins').toString()), { intervals: [20] }).toBe(true)
    const now = (await text(page, 'Eins'))!.slice(before.length, -after.length)
    if (now.replace('QQ', '') !== letters.join('') || now.includes('QQ') !== Boolean(what)) wrong.push(`${caret} ${at} ${gone} ${what}: ${now}`)
    await change(0, now.length, line)
    await expect(page.locator('.cm-line', { hasText: 'xyz' })).toHaveCount(0)
  }
  expect(wrong).toEqual([])
})

test('while a word stays open, everything is still sent and stored', async ({ page, browser, server }) => {
  await write(server, 'Eins.md', 'Anfang Ende')
  await server.start()
  await openAt(page, server, 'Eins')
  const other = await device(browser, server, 'Eins')
  await editor(page).focus()
  await page.keyboard.press('Control+End')
  const { compose, accept } = await keyboard(page)
  await compose('x', 'xy')
  await has(other, 'Eins', 'Endexy')
  await other.evaluate(() => (window as any).vault.getNote('Eins').insert(6, 'QQ'))
  await has(page, 'Eins', 'AnfangQQ')
  await compose('xyz')
  await has(other, 'Eins', 'AnfangQQ Endexyz')
  // Only the line on the screen waits, and that is no error.
  await expect(editor(page)).toHaveText('Anfang Endexyz')
  await page.waitForTimeout(1200)
  await saved(page)
  await accept('xyz')
  await expect(editor(page)).toHaveText('AnfangQQ Endexyz')
  await page.keyboard.press('Control+z')
  await expect(editor(page)).toHaveText('AnfangQQ Ende')
  await page.keyboard.type('!')
  await compose('a')
  await other.evaluate(() => (window as any).vault.getNote('Eins').insert(0, 'R'))
  await has(page, 'Eins', 'RAnfang')
  // Leaving the text ends the word.
  await editor(page).blur()
  await expect(editor(page)).toHaveText('RAnfangQQ Ende!a')
  await compose('b')
  await page.reload()
  await expect(editor(page)).toContainText('RAnfangQQ Ende!a')
})

test('the last letter and Enter are not lost when a change arrives at that moment', async ({ page, server, isMobile }) => {
  test.skip(!isMobile)
  await write(server, 'Eins.md', 'Anfang Ende')
  await server.start()
  await openAt(page, server, 'Eins')
  await editor(page).focus()
  await page.keyboard.press('Control+End')
  const { compose, accept } = await keyboard(page)
  await compose('x', 'xy')
  await page.evaluate(() => document.addEventListener('compositionend', () => {
    const { port1, port2 } = new MessageChannel()
    port1.onmessage = () => (window as any).vault.getNote('Eins').insert(0, 'Q')
    port2.postMessage('')
  }, { once: true }))
  await accept('xyz')
  await expect(editor(page)).toHaveText('QAnfang Endexyz')
  // Directly after a letter CodeMirror waits for the browser to make the line break, which it does not for this event.
  await page.waitForTimeout(100)
  await editor(page).evaluate(e => {
    e.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertParagraph', bubbles: true, cancelable: true }))
    ;(window as any).vault.getNote('Eins').insert(0, 'R')
  })
  await expect.poll(() => text(page, 'Eins')).toBe('RQAnfang Endexyz\n')
})

test('the enter key replaces a selection by one line break', async ({ page, server }) => {
  await write(server, 'Eins.md', '')
  await server.start()
  await openAt(page, server, 'Eins')
  const before = 'abcdef\n- ghi jkl\nmnopqr', got: string[] = [], want: string[] = []
  for (const [from, to] of [[4, 6], [2, 4], [0, 6], [4, 16], [13, 16], [20, 23]]) {
    await page.evaluate(([before, from, to]) => {
      const { live, getNote } = (window as any).vault, [[view]] = [...live], t = getNote('Eins')
      t.delete(0, t.length)
      t.insert(0, before)
      view.focus()
      view.dispatch({ selection: { anchor: from, head: to } })
    }, [before, from, to] as const)
    await page.waitForTimeout(100)
    await page.keyboard.press('Enter')
    await page.waitForTimeout(200)
    got.push((await text(page, 'Eins'))!)
    want.push(`${before.slice(0, from)}\n${before.slice(to)}`)
  }
  expect(got).toEqual(want)
})

test('the enter key accepts a name', async ({ page, server }) => {
  await server.start()
  await openAt(page, server)
  await saved(page)
  await page.locator('#rename').click()
  await page.locator('#name-input').fill('Umbenannt')
  await page.keyboard.press('Enter')
  await expect(page.locator('#title')).toHaveText('Umbenannt')
  if (!await page.locator('#list').isVisible()) await page.locator('#menu').click()
  await page.locator('#new').click()
  await page.locator('#name-input').fill('Verworfen')
  await page.locator('#name').getByText('Abbrechen').click()
  await expect(page.locator('#title')).toHaveText('Umbenannt')
  await page.locator('#new').click()
  await page.locator('#name-input').fill('Angelegt')
  await page.keyboard.press('Enter')
  await expect(page.locator('#title')).toHaveText('Angelegt')
  expect(await text(page, 'Verworfen')).toBeUndefined()
})

test('the back button closes what is open and then leads to the place in the previous note', async ({ page, server, isMobile }) => {
  await writeLargePage(server)
  await server.start()
  await openAt(page, server, 'Großtest (78 Embeds)')
  await saved(page)
  await reveal(page, '.embed[data-target="Baustein 9"]')
  await page.evaluate(() => scrollBy(0, 150))
  await page.waitForTimeout(300)
  const top = () => page.locator('.embed[data-target="Baustein 9"]').evaluate(e => e.getBoundingClientRect().top)
  const before = await top()
  await openNote(page, 'Koffein')
  if (isMobile) {
    await page.locator('#menu').click()
    await page.goBack()
    await expect(page.locator('#list')).toBeHidden()
  }
  await page.locator('#rename').click()
  await page.goBack()
  await expect(page.locator('#name')).toBeHidden()
  await expect(page.locator('#title')).toHaveText('Koffein')
  await page.goBack()
  await expect(page.locator('#title')).toHaveText('Großtest (78 Embeds)')
  await expect.poll(async () => Math.abs(await top() - before)).toBeLessThan(5)
  await page.reload()
  await expect.poll(async () => Math.abs(await top() - before)).toBeLessThan(5)
  await openNote(page, 'Adenosin')
  expect(await page.evaluate(() => scrollY)).toBe(0)
})

for (const where of ['page', 'sheet']) test(`the line that is typed in is not under the bar of the ${where}`, async ({ page, server }) => {
  await write(server, 'Lang.md', Array.from({ length: 120 }, (_, i) => `Zeile ${i + 1}`).join('\n'))
  await write(server, 'Hülle.md', '![[Lang]]\n')
  await server.start()
  await openAt(page, server, where === 'page' ? 'Lang' : 'Hülle')
  // The rest of the screen is the keyboard.
  await page.setViewportSize({ width: 360, height: 430 })
  await page.selectOption('#mode', 'sheet')
  if (where === 'sheet') await page.locator('.embed.tap .cm-line').first().click()
  const scroll = (y: number) => page.evaluate(([where, y]) => (where === 'page' ? document.scrollingElement! : document.querySelector('#sheet')!).scrollBy(0, y as number), [where, y])
  await scroll(1000)
  await page.waitForTimeout(200)
  await page.mouse.click(60, 250)
  await scroll(900)
  await page.waitForTimeout(200)
  await page.keyboard.type('Neu')
  await page.waitForTimeout(200)
  const { cursor, bar } = await page.evaluate(where => {
    const view = [...(window as any).vault.live.keys()].find((v: any) => Boolean(v.dom.closest('#sheet')) === (where === 'sheet'))
    return { cursor: view.coordsAtPos(view.state.selection.main.head).top, bar: document.querySelector(where === 'sheet' ? '#sheet .bar' : 'header')!.getBoundingClientRect().bottom }
  }, where)
  expect(cursor).toBeGreaterThanOrEqual(bar - 1)
})

test('without network the text stands still while typing', async ({ page, server }) => {
  await page.setViewportSize({ width: 412, height: 915 })
  await server.start('dist')
  await page.goto(server.url)
  await openNote(page, 'Koffein')
  await saved(page)
  await server.kill()
  await expect(status(page)).toContainText('Keine Verbindung')
  await editor(page).click()
  const moved = await page.evaluate(() => {
    const line = document.querySelector('.cm-line')!, first = line.getBoundingClientRect().top
    const w = window as any
    w.moved = 0
    const look = () => { w.moved = Math.max(w.moved, Math.abs(line.getBoundingClientRect().top - first)); requestAnimationFrame(look) }
    look()
  }).then(async () => { await page.keyboard.type('Ein Satz ohne Netz', { delay: 60 }); return page.evaluate(() => (window as any).moved) })
  await expect(status(page)).toContainText('18 Änderungen')
  expect(moved).toBe(0)
})

test('a long name leaves the text of a sheet on the screen', async ({ page, server }) => {
  const name = 'Zusammenfassung_Grundlagen_der_Schlafforschung_Wintersemester'
  await write(server, `${name}.md`, 'Text')
  await write(server, 'Seite.md', `![[${name}]]\n`)
  await server.start()
  await openAt(page, server, 'Seite')
  await page.setViewportSize({ width: 360, height: 780 })
  await page.selectOption('#mode', 'sheet')
  await page.locator('.embed.tap').click()
  expect(await page.locator('#sheet').evaluate(e => e.scrollWidth - e.clientWidth)).toBe(0)
  await expect(page.locator('#sheet-close')).toBeInViewport({ ratio: 1 })
})

test('a tap below a short text puts the cursor at its end', async ({ page, server }) => {
  await write(server, 'Kurz.md', 'Ein Satz.')
  await server.start()
  await openAt(page, server, 'Kurz')
  const { x, y, width } = (await editor(page).boundingBox())!
  await page.mouse.click(x + width / 2, y + 350)
  await page.keyboard.type(' Noch einer.')
  expect(await text(page, 'Kurz')).toBe('Ein Satz. Noch einer.')
})

test('the chosen way to edit embeds is still chosen after a reload', async ({ page, server }) => {
  await server.start()
  await openAt(page, server)
  await page.selectOption('#mode', 'inline')
  await page.reload()
  await expect(page.locator('#mode')).toHaveValue('inline')
})

test('a deletion whose answer is lost is not called impossible', async ({ page, server }) => {
  await server.start()
  const line = await wire(page)
  await openAt(page, server)
  await saved(page)
  line.fromServer = () => false
  await page.locator('#delete').click()
  await expect(toast(page)).toContainText('Einen Moment')
  await line.cut()
  await expect(toast(page)).toContainText('siehst du, sobald sie wieder da ist')
  line.fromServer = () => true
  await line.join()
  await expect(page.locator('#editor')).toContainText('gibt es nicht mehr')
})

test('every button is high enough for a finger', async ({ page, server }) => {
  await server.start()
  await openAt(page, server)
  await saved(page)
  expect(await page.evaluate(() => [...document.querySelectorAll('button')].filter(b => b.offsetHeight && b.offsetHeight < 38).map(b => b.id))).toEqual([])
})

test('the page shows that it is loading before its script runs', async ({ page, server }) => {
  await server.start()
  await page.route(/\.js$/, () => {})
  await page.goto(server.url, { waitUntil: 'commit' })
  await expect(page.locator('#editor')).toHaveText('Vault wird geladen …')
})
