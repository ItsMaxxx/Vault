import type { Page } from '@playwright/test'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, Server, test } from './fixture'
import { device, editor, has, openAt, openNote, reveal, saved, status, text, wire, write } from './page'

const PICTURE = 'Koffein im Blut.png'
const picture = (page: Page) => page.locator('#editor .picture img')
const viewer = (page: Page) => page.locator('#viewer')
/** Loaded, not only there. */
const drawn = (page: Page, n = 0) => expect.poll(() => picture(page).nth(n).evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth)).toBeGreaterThan(0)
async function show(page: Page, server: Server, content: string) {
  await write(server, 'Seite.md', content)
  await server.start()
  await openAt(page, server, 'Seite')
}
/** A picture of one colour, so that several differ. */
const paint = (page: Page, color: string) => page.evaluate(color => {
  const c = document.createElement('canvas')
  c.width = 40; c.height = 30
  const x = c.getContext('2d')!
  x.fillStyle = color; x.fillRect(0, 0, 40, 30)
  return c.toDataURL('image/png').split(',')[1]
}, color).then(data => Buffer.from(data, 'base64'))
/** As if the files came from the clipboard or were dropped. */
const give = (page: Page, how: 'paste' | 'drop', files: { name: string; type: string; data: Buffer }[], plain = '') =>
  page.evaluate(({ how, files, plain }) => {
    const data = new DataTransfer()
    for (const f of files) data.items.add(new File([Uint8Array.from(atob(f.data), c => c.charCodeAt(0))], f.name, { type: f.type }))
    if (plain) data.setData('text/plain', plain)
    const content = document.querySelector('#editor .cm-content')!
    const { left, bottom } = content.getBoundingClientRect()
    const options = { bubbles: true, cancelable: true }
    content.dispatchEvent(how === 'paste' ? new ClipboardEvent('paste', { ...options, clipboardData: data })
      : new DragEvent('drop', { ...options, dataTransfer: data, clientX: left + 5, clientY: bottom - 5 }))
  }, { how, plain, files: files.map(f => ({ ...f, data: f.data.toString('base64') })) })
const inFolder = (server: Server) => readdir(join(server.notes, 'Anhänge')).then(names => names.filter(n => !n.startsWith('.')).sort(), () => [])
const end = async (page: Page) => { await editor(page).focus(); await page.keyboard.press('Control+End') }

test('pictures are shown everywhere, in the size that is written, and nothing is changed', async ({ page, server }) => {
  const content = `oben\n\n![[${PICTURE}]]\n\n![[${PICTURE}|200]]\n\n![[${PICTURE}|100x90]]\n\n> ![[${PICTURE}|50]]\n\nim ![[${PICTURE}|20]] Text ![alt|30](Koffein%20im%20Blut.png)\n\n| a |\n|---|\n| ![[${PICTURE}\\|40]] |\n\nunten`
  // Only what is near the screen exists.
  await page.setViewportSize({ width: page.viewportSize()!.width, height: 2500 })
  await show(page, server, content)
  await expect(picture(page)).toHaveCount(7)
  for (let i = 0; i < 7; i++) await drawn(page, i)
  const sizes = await picture(page).evaluateAll(all => all.map(i => [i.clientWidth, i.clientHeight]))
  expect(sizes.map(s => s[0]).slice(1)).toEqual([200, 100, 50, 20, 30, 40])
  expect(sizes[1][1]).toBe(120)
  expect(sizes[2][1]).toBe(90)
  // The first one is as wide as the page and not wider.
  expect(sizes[0][0]).toBeGreaterThan(300)
  expect(sizes[0][0]).toBeLessThanOrEqual(await page.locator('#editor').evaluate(e => e.clientWidth))
  expect(sizes[0][0] / sizes[0][1]).toBeCloseTo(1200 / 720, 1)
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0)
  expect(await text(page, 'Seite')).toBe(content)
  expect(await readFile(join(server.notes, 'Seite.md'), 'utf8')).toBe(content)
})

test('a picture has its room before it is loaded', async ({ page, server }) => {
  let release = () => {}
  const held = new Promise<void>(ok => { release = ok })
  await page.route('**/api/v1/vaults/*/files/**', async r => { await held; await r.continue() })
  await show(page, server, `![[${PICTURE}]]\n\nunten`)
  const below = page.locator('.cm-line', { hasText: 'unten' })
  await expect(picture(page)).toHaveCount(1)
  const before = (await below.boundingBox())!.y
  expect(before).toBeGreaterThan(200)
  release()
  await drawn(page)
  await page.waitForTimeout(200)
  expect(Math.abs((await below.boundingBox())!.y - before)).toBeLessThan(2)
})

test('a tap shows a picture large, the way back closes it, and its text can be edited', async ({ page, server }) => {
  await show(page, server, `oben\n\n![[${PICTURE}|200]]\n\nunten`)
  await drawn(page)
  await picture(page).click()
  await expect(viewer(page).locator('img')).toBeVisible()
  await expect(editor(page)).not.toBeFocused()
  await page.goBack()
  await expect(viewer(page)).toBeHidden()
  await expect(page.locator('#title')).toContainText('Seite')
  await picture(page).click()
  await viewer(page).getByRole('button', { name: 'Im Text zeigen' }).click()
  await expect(viewer(page)).toBeHidden()
  await expect(page.locator('.cm-line', { hasText: `![[${PICTURE}|200]]` })).toBeVisible()
  // It stays below while its text is changed.
  await expect(picture(page)).toHaveCount(1)
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('Backspace')
  await expect.poll(() => text(page, 'Seite')).toBe(`oben\n\n![[${PICTURE}|20]]\n\nunten`)
  await expect.poll(() => picture(page).evaluate(i => i.clientWidth)).toBe(20)
})

test('the cursor passes a picture with the arrow keys and shows its text', async ({ page, server, isMobile }) => {
  test.skip(isMobile, 'a phone has no arrow keys')
  await show(page, server, `oben\n![[${PICTURE}|200]]\nunten`)
  await page.locator('.cm-line', { hasText: 'oben' }).click()
  await page.keyboard.press('ArrowDown')
  await expect(page.locator('.cm-line', { hasText: '![[' })).toBeVisible()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('End')
  await page.keyboard.type('!')
  await expect.poll(() => text(page, 'Seite')).toBe(`oben\n![[${PICTURE}|200]]\nunten!`)
  await expect(page.locator('.cm-line', { hasText: '![[' })).toHaveCount(0)
})

test('what is missing says so, also when it comes later, and pictures from the web stay links', async ({ page, server }) => {
  const asked: string[] = []
  page.on('request', r => { if (r.url().includes('example')) asked.push(r.url()) })
  await show(page, server, '![[Später.png]]\n\n![Katze](https://example.com/katze.png)\n\n[[Fehlt.pdf]] [[Koffein auf einen Blick.pdf]]')
  await expect(page.locator('.picture-message')).toHaveText('„Später.png“ gibt es nicht.')
  await expect(page.locator('.link', { hasText: 'Bild im Internet: Katze' })).toBeVisible()
  await expect(page.locator('.missing')).toHaveText('Fehlt.pdf')
  await writeFile(join(server.notes, 'Später.png'), await paint(page, 'red'))
  await drawn(page)
  expect(asked).toEqual([])
})

test('a picture that is replaced in the folder changes on the screen', async ({ page, server }) => {
  await write(server, 'Bild.png', '')
  await writeFile(join(server.notes, 'Bild.png'), await readFile(join(server.notes, PICTURE)))
  await show(page, server, '![[Bild.png]]')
  await drawn(page)
  await writeFile(join(server.notes, 'Bild.png'), await paint(page, 'blue'))
  await expect.poll(() => picture(page).evaluate((i: HTMLImageElement) => i.naturalWidth), { timeout: 10_000 }).toBe(40)
})

test('a PDF opens at the page of the link, its text can be marked, and it is there offline', async ({ page, server }) => {
  await show(page, server, '[[Koffein auf einen Blick.pdf#page=3|Schluss]] [[Koffein auf einen Blick.pdf]]')
  const line = page.locator('.link', { hasText: 'Schluss' })
  await line.click()
  await expect(page.locator('#viewer-place')).toHaveText('Seite 3 von 3')
  const last = viewer(page).locator('.sheet').last()
  await expect(last.locator('.textLayer')).toContainText('Nach 5 Stunden')
  const ink = () => last.locator('canvas').evaluate((c: HTMLCanvasElement) => c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data.some((v, i) => i % 4 < 3 && v < 100))
  await expect.poll(ink).toBe(true)
  const width = await last.evaluate(s => s.clientWidth)
  await viewer(page).getByRole('button', { name: 'Größer' }).click()
  await expect.poll(() => last.evaluate(s => s.clientWidth)).toBeGreaterThan(width * 1.2)
  await expect(page.locator('#viewer-place')).toHaveText('Seite 3 von 3')
  await page.locator('#viewer-close').click()
  await expect(viewer(page)).toBeHidden()
  // The whole of it and the program that draws it have to be on the device.
  await page.evaluate(() => navigator.serviceWorker.ready)
  await page.waitForTimeout(500)
  await server.stop()
  await page.reload()
  await expect(status(page)).toContainText('Keine Verbindung')
  await line.click()
  await expect(last.locator('.textLayer')).toContainText('Nach 5 Stunden')
  await expect.poll(ink).toBe(true)
})

test('a pasted picture is there at once, on the server and on another device', async ({ page, browser, server }) => {
  await show(page, server, 'oben\n')
  await end(page)
  await give(page, 'paste', [{ name: 'image.png', type: 'image/png', data: await paint(page, 'green') }])
  await expect.poll(() => text(page, 'Seite')).toMatch(/^oben\n!\[\[Pasted image \d{14}\.png\]\]$/)
  await drawn(page)
  await saved(page)
  const [name] = await inFolder(server)
  expect(await text(page, 'Seite')).toContain(name)
  expect(await readFile(join(server.notes, 'Anhänge', name))).toEqual(await paint(page, 'green'))
  const other = await device(browser, server, 'Seite')
  await drawn(other)
  // Text wins over the picture of it that Word adds.
  await give(page, 'paste', [{ name: 'image.png', type: 'image/png', data: await paint(page, 'red') }], 'nur Text')
  await has(page, 'Seite', 'nur Text')
  expect(await inFolder(server)).toHaveLength(1)
})

test('dropped files stand below each other, notes and what is too large are refused', async ({ page, server }) => {
  await show(page, server, '')
  await give(page, 'drop', [
    { name: 'rot.png', type: 'image/png', data: await paint(page, 'red') },
    { name: 'Vortrag [1].pdf', type: 'application/pdf', data: Buffer.from('%PDF-1.4') },
    { name: 'Notiz.md', type: '', data: Buffer.from('# x') }
  ])
  await expect.poll(() => text(page, 'Seite')).toBe('![[rot.png]]\n[[Vortrag -1-.pdf]]')
  await expect(page.locator('#toast')).toContainText('Notiz.md')
  await expect.poll(() => inFolder(server)).toEqual(['Vortrag -1-.pdf', 'rot.png'])
})

test('the paper clip inserts where the cursor is, on a phone after a choice', async ({ page, server, isMobile }) => {
  await show(page, server, 'eins\n\nzwei')
  await editor(page).focus()
  await page.keyboard.press('Control+Home')
  await page.keyboard.press('End')
  const chosen = page.waitForEvent('filechooser')
  await page.locator('#attach').click()
  if (isMobile) await page.locator('#info').getByRole('button', { name: 'Bild auswählen' }).click()
  await (await chosen).setFiles({ name: 'Foto.jpg', mimeType: 'image/jpeg', buffer: await paint(page, 'red') })
  await expect.poll(() => text(page, 'Seite')).toBe('eins![[Foto.jpg]]\n\nzwei')
  await expect.poll(() => inFolder(server)).toEqual(['Foto.jpg'])
})

test('the paper clip never takes an embed for the page', async ({ page, server, isMobile }) => {
  await write(server, 'Innen.md', 'innen')
  await show(page, server, 'eins\n![[Innen]]\nzwei')
  await expect(page.locator('.embed .cm-content')).toBeVisible()
  const insert = async (name: string) => {
    const chosen = page.waitForEvent('filechooser')
    await page.locator('#attach').click()
    if (isMobile) await page.locator('#info').getByRole('button', { name: 'Bild auswählen' }).click()
    await (await chosen).setFiles({ name, mimeType: 'image/png', buffer: await paint(page, 'red') })
  }
  await editor(page).focus()
  await page.keyboard.press('Control+Home')
  await insert('A.png')
  await expect.poll(() => text(page, 'Seite')).toBe('![[A.png]]eins\n![[Innen]]\nzwei')
  await page.waitForTimeout(200)
  // Without a cursor anywhere it goes to the end.
  await page.evaluate(() => (document.activeElement as HTMLElement).blur())
  await insert('B.png')
  await expect.poll(() => text(page, 'Seite')).toBe('![[A.png]]eins\n![[Innen]]\nzwei![[B.png]]')
  expect(await text(page, 'Innen')).toBe('innen')
})

test('a picture inserted offline survives a reload and gets another name if its own is taken', async ({ page, browser, server }) => {
  await show(page, server, 'Zeile\n')
  await page.evaluate(() => navigator.serviceWorker.ready)
  const other = await device(browser, server, 'Schlafdruck')
  await server.stop()
  await expect(status(page)).toContainText('Keine Verbindung')
  await end(page)
  await give(page, 'drop', [{ name: 'Foto.png', type: 'image/png', data: await paint(page, 'red') }])
  await has(page, 'Seite', '![[Foto.png]]')
  await expect(status(page)).toContainText('1 Anhang nur auf diesem Gerät')
  await page.reload()
  await drawn(page)
  await expect(status(page)).toContainText('1 Anhang nur auf diesem Gerät')
  // Meanwhile somebody else has put another picture of this name there.
  await write(server, 'Anhänge/Foto.png', '')
  await writeFile(join(server.notes, 'Anhänge/Foto.png'), await paint(page, 'blue'))
  await server.start()
  await has(page, 'Seite', '![[Foto 1.png]]')
  await saved(page)
  expect(await inFolder(server)).toEqual(['Foto 1.png', 'Foto.png'])
  expect(await readFile(join(server.notes, 'Anhänge/Foto 1.png'))).toEqual(await paint(page, 'red'))
  expect(await readFile(join(server.notes, 'Anhänge/Foto.png'))).toEqual(await paint(page, 'blue'))
  await openNote(other, 'Seite')
  await has(other, 'Seite', '![[Foto 1.png]]')
  await drawn(other)
})

test('a large file continues where the line broke', async ({ page, server }) => {
  // Waits for what Vault only does after a while.
  test.slow()
  const sent: number[] = []
  let broken = false
  await page.route('**/api/v1/vaults/*/uploads/**', async r => {
    const at = Number(new URL(r.request().url()).searchParams.get('at'))
    sent.push(at)
    if (at && !broken) { broken = true; return r.abort() }
    await r.continue()
  })
  await show(page, server, '')
  const data = Buffer.alloc(5_000_000, 7)
  await page.evaluate(() => {
    const data = new DataTransfer()
    data.items.add(new File([new Uint8Array(5_000_000).fill(7)], 'groß.zip', { type: 'application/zip' }))
    document.querySelector('#editor .cm-content')!.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data }))
  })
  await has(page, 'Seite', '[[groß.zip]]')
  await expect.poll(() => broken).toBe(true)
  await page.waitForTimeout(300)
  expect(await inFolder(server)).toEqual([])
  // The next try comes by itself.
  await expect.poll(() => inFolder(server), { timeout: 15_000 }).toEqual(['groß.zip'])
  expect(await readFile(join(server.notes, 'Anhänge/groß.zip'))).toEqual(data)
  expect(sent).toEqual([0, 2 * 1024 * 1024, 0, 2 * 1024 * 1024, 4 * 1024 * 1024])
  await saved(page)
})

test('all attachments are only kept on the device if that is wanted', async ({ page, server }) => {
  await write(server, 'Unterlagen/a.png', '')
  await writeFile(join(server.notes, 'Unterlagen/a.png'), await paint(page, 'red'))
  await show(page, server, 'nichts\n\n![[a.png]]')
  await page.evaluate(() => navigator.serviceWorker.ready)
  const info = page.locator('#info')
  await status(page).click()
  await expect(info).toContainText('von 3 sind auf diesem Gerät')
  await expect(info).not.toContainText('3 von 3')
  const box = info.getByRole('checkbox', { name: /Alle auf diesem Gerät/ })
  await expect(box).not.toBeChecked()
  await box.check()
  await expect(info).toContainText('3 von 3')
  await page.locator('#info-close').click()
  // Closing goes one step back in the history. A reload at the same moment would be dropped by the browser.
  await page.waitForTimeout(300)
  await server.stop()
  await page.reload()
  await openNote(page, 'Bilder und Anhänge')
  await drawn(page)
})

test('what an embed shows opens above it, and a picture can be added in the sheet', async ({ page, server }) => {
  await write(server, 'Teil.md', `## A\nText\n![[${PICTURE}|100]]\n`)
  await show(page, server, '![[Teil]]')
  await page.selectOption('#mode', 'sheet')
  await reveal(page, '#editor .embed .picture img')
  await page.locator('#editor .embed .picture img').click()
  await expect(viewer(page)).toBeVisible()
  await expect(page.locator('#sheet')).toBeHidden()
  await page.goBack()
  await expect(viewer(page)).toBeHidden()
  await page.locator('#editor .embed .cm-line', { hasText: 'Text' }).click()
  await expect(page.locator('#sheet')).toBeVisible()
  const chosen = page.waitForEvent('filechooser')
  await page.locator('#sheet-attach').click()
  const choice = page.locator('#info').getByRole('button', { name: 'Bild auswählen' })
  if (await page.evaluate(() => matchMedia('(pointer: coarse)').matches)) await choice.click()
  await (await chosen).setFiles({ name: 'Neu.png', mimeType: 'image/png', buffer: await paint(page, 'red') })
  await has(page, 'Teil', '![[Neu.png]]')
  await expect.poll(() => inFolder(server)).toEqual(['Neu.png'])
})

test('without a connection a picture is loaded as soon as there is one', async ({ page, server }) => {
  let down = true
  await page.route('**/api/v1/vaults/*/files/**', r => down ? r.abort() : r.continue())
  const line = await wire(page)
  await show(page, server, `![[${PICTURE}]]`)
  await expect(page.locator('.picture-message')).toContainText('nicht auf diesem Gerät')
  await line.cut()
  down = false
  await line.join()
  await drawn(page)
})

// Only numbers are printed, never a name.
test('every PDF of a real vault can be drawn', async ({ page, server, isMobile }) => {
  const source = process.env.VAULT_TESTDATA
  test.skip(!source || isMobile, 'VAULT_TESTDATA is not set')
  test.setTimeout(120_000)
  const found = (await readdir(source!, { recursive: true })).filter(n => /\.pdf$/i.test(n))
  for (const [i, name] of found.entries()) { await write(server, `${i}.pdf`, ''); await writeFile(join(server.notes, `${i}.pdf`), await readFile(join(source!, name))) }
  const warnings: string[] = []
  page.on('console', m => { if (m.type() !== 'log') warnings.push(m.text().replace(/\d+\.pdf/g, '')) })
  await show(page, server, found.map((_, i) => `[[${i}.pdf]]`).join(' '))
  let empty = 0, failed = 0, slowest = 0
  for (const i of found.keys()) {
    const begin = Date.now()
    await page.locator('.link', { hasText: new RegExp(`^${i}\\.pdf$`) }).click()
    const canvas = viewer(page).locator('.sheet canvas').first()
    const ink = () => canvas.evaluate((c: HTMLCanvasElement) => c.width > 0 && c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data.some((v, i) => i % 4 < 3 && v < 200))
    try { await expect.poll(ink, { timeout: 6000 }).toBe(true) } catch { if (await canvas.count()) empty++; else failed++ }
    slowest = Math.max(slowest, Date.now() - begin)
    await page.locator('#viewer-close').click()
  }
  console.log(`${found.length} PDFs: ${failed} failed, ${empty} with an empty first page, slowest ${slowest} ms, ${new Set(warnings).size} kinds of warnings`)
  expect(failed).toBe(0)
})
