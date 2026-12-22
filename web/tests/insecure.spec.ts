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
