import { Browser, Page, WebSocketRoute } from '@playwright/test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, Server } from './fixture'

export const status = (page: Page) => page.locator('#status')
export const saved = (page: Page) => expect(status(page)).toContainText('Alles auf dem Server')
export const stored = (page: Page) => expect(status(page)).not.toContainText('Speichert')
export const text = (page: Page, name: string) => page.evaluate(n => (window as any).vault.getNote(n)?.toString() as string | undefined, name)
export const has = (page: Page, name: string, part: string) => expect.poll(() => text(page, name)).toContain(part)
/** The page may have noticed by itself and be loading again already. */
export const wake = (page: Page) => page.evaluate(() => { dispatchEvent(new Event('online')) })
  .catch(error => { if (!String(error).includes('Execution context was destroyed')) throw error })
export const editor = (page: Page) => page.locator('#editor > .cm-editor > .cm-scroller > .cm-content')

/** Types at the end of the open note and waits until the device has stored it. */
export async function type(page: Page, what: string) {
  await editor(page).focus()
  await page.keyboard.press('Control+End')
  for (const [i, line] of what.split('\n').entries()) {
    if (i) await page.keyboard.press('Enter')
    // CodeMirror holds back Enter for a moment on Android, as the keyboards there do not type this fast.
    if (i) await page.waitForTimeout(100)
    await page.keyboard.type(line)
  }
  await stored(page)
}
export async function openAt(page: Page, server: Server, name = 'Schlafdruck') {
  await page.goto(server.url)
  await openNote(page, name)
  await expect(editor(page)).toBeVisible()
}
/** Another device: nothing shared with the first browser. */
export async function device(browser: Browser, server: Server, name = 'Schlafdruck') {
  const page = await (await browser.newContext()).newPage()
  await openAt(page, server, name)
  return page
}
export async function create(page: Page, name: string) {
  if (!await page.locator('#list').isVisible()) await page.locator('#menu').click()
  await page.locator('#new').click()
  await page.locator('#name-input').fill(name)
  await page.locator('#name-ok').click()
  await expect(page.locator('#title')).toContainText(name.split('/').pop()!)
  await expect(editor(page)).toBeFocused()
}

/** Opens a note the way a reader does: list, filter, tap. */
export async function openNote(page: Page, name: string) {
  if (!await page.locator('#list').isVisible()) await page.locator('#menu').click()
  await page.locator('#filter').fill(name)
  await page.locator('#entries a.note > span:first-child').filter({ hasText: new RegExp(`^${RegExp.escape(name)}$`) }).click()
  await expect(page.locator('#title')).toContainText(name)
}

/** A switch in the line between one window and the server. */
export async function wire(page: Page) {
  const line = {
    connected: true,
    fromServer: (_: string | Buffer) => true,
    fromPage: (_: string | Buffer) => true,
    socket: undefined as WebSocketRoute | undefined,
    async cut() { line.connected = false; await line.socket?.close(); await expect(status(page)).toContainText('Keine Verbindung') },
    async join() { line.connected = true; await wake(page) }
  }
  await page.routeWebSocket(/\/api\/v1\/(vaults\/[^/]+\/)?sync$/, async ws => {
    if (!line.connected) return ws.close()
    line.socket = ws
    const server = ws.connectToServer()
    ws.onMessage(m => { if (line.fromPage(m)) server.send(m) })
    server.onMessage(m => { if (line.fromServer(m)) ws.send(m) })
  })
  return line
}

/** Embeds far from the screen are not built, so scroll down like a reader until this one is. */
export async function reveal(page: Page, selector: string) {
  await page.evaluate(() => scrollTo(0, 0))
  for (let i = 0; i < 40 && !await page.locator(selector).count(); i++) {
    await page.evaluate(() => scrollBy(0, 300))
    await page.waitForTimeout(50)
  }
  await page.locator(selector).first().scrollIntoViewIfNeeded()
}

/** Writes files into the folder of a server that has not started yet. */
export async function write(server: Server, path: string, content: string) {
  await mkdir(join(server.notes, path, '..'), { recursive: true })
  await writeFile(join(server.notes, path), content)
}

/** The largest real page has 78 embeds of 70 notes, so tests of long pages have the same shape. */
export async function writeLargePage(server: Server) {
  for (let i = 1; i <= 70; i++) {
    await write(server, `Bausteine/Baustein ${i}.md`,
      `## Kurz\nBaustein ${i} in einem Satz.\n\n## Erklärung\n${'Ein Absatz mit etwas Text zum Messen. '.repeat(12)}\n\n- Punkt eins\n- Punkt zwei\n`)
  }
  await write(server, 'Großtest (78 Embeds).md', Array.from({ length: 78 }, (_, i) => `# Abschnitt ${i + 1}\n![[Baustein ${(i % 70) + 1}]]\n`).join('\n'))
}

/** Composes a word letter by letter like the keyboard of a phone. */
export async function keyboard(page: Page) {
  const cdp = await page.context().newCDPSession(page)
  const compose = async (...parts: string[]) => {
    for (const text of parts) await cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length })
  }
  const accept = (text: string) => cdp.send('Input.insertText', { text })
  return { compose, accept }
}
