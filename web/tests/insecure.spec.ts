import { expect, test } from './fixture'
import { create, editor, openNote, saved, type } from './page'

// Like a phone that opens the address of the PC in the home network.
test.use({ demo: true, launchOptions: { args: ['--host-resolver-rules=MAP 10.1.2.3 127.0.0.1'] } })

test('works without HTTPS on a plain address', async ({ page, server }) => {
  await server.start()
  await page.goto(server.url.replace('127.0.0.1', '10.1.2.3'))
  expect(await page.evaluate(() => [isSecureContext, 'serviceWorker' in navigator])).toEqual([false, false])
  await openNote(page, 'Schlafdruck')
  await type(page, 'Unverschlüsselt')
  await create(page, 'Vom Handy')
  await type(page, 'Hallo')
  await saved(page)
  await page.reload()
  await expect(editor(page)).toHaveText('Hallo')
})

test('shows and takes in attachments without HTTPS', async ({ page, server }) => {
  await server.start()
  await page.goto(server.url.replace('127.0.0.1', '10.1.2.3'))
  await openNote(page, 'Bilder und Anhänge')
  const pictures = page.locator('#editor .picture img')
  await expect.poll(() => pictures.first().evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0)
  await create(page, 'Vom Handy')
  await page.evaluate(() => {
    const data = new DataTransfer()
    data.items.add(new File(['<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>'], 'a.svg', { type: 'image/svg+xml' }))
    document.querySelector('#editor .cm-content')!.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data }))
  })
  await expect.poll(() => pictures.first().evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(9)
  await saved(page)
  await openNote(page, 'Bilder und Anhänge')
  await page.locator('.cm-scroller').first().evaluate(() => scrollTo(0, 600))
  await page.locator('.link', { hasText: 'Koffein auf einen Blick.pdf' }).first().click()
  await expect(page.locator('#viewer .textLayer', { hasText: 'Ein Beispiel-PDF' })).toHaveCount(1)
})
