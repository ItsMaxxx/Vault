import { Page } from '@playwright/test'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, Server, test } from './fixture'
import { device, openAt, saved, status, write } from './page'

// Beyond a few hundred notes only the entries near the screen are in the page. Nobody may notice.

const COUNT = 1200
const name = (i: number) => `Notiz ${String(i).padStart(4, '0')}`
/** Every third one is in a folder, so that not all entries are as high as each other. */
async function many(server: Server) {
  await rm(server.notes, { recursive: true, force: true })
  await mkdir(join(server.notes, 'Ordner'), { recursive: true })
  await Promise.all(Array.from({ length: COUNT }, (_, i) => writeFile(join(server.notes, i % 3 ? '' : 'Ordner', `${name(i + 1)}.md`), `Text ${i + 1} mit Kennwort\n`)))
}
const list = (page: Page) => page.locator('#entries [role=list]')
const items = (page: Page) => list(page).getByRole('listitem')
/** The entry at the top of what can be seen, and how far its upper edge is from there. */
const top = (page: Page) => page.evaluate(() => {
  const scroller = document.querySelector('#entries')!, { top } = scroller.getBoundingClientRect()
  const item = [...scroller.querySelectorAll('.item')].find(i => i.getBoundingClientRect().bottom > top + 1)!
  return { name: item.querySelector('span')!.textContent, off: Math.round(item.getBoundingClientRect().top - top) }
})
const scroll = (page: Page, to: number) => page.evaluate(to => { document.querySelector('#entries')!.scrollTop = to }, to)
/** What can be seen has no holes, wherever the list is scrolled to. */
const filled = (page: Page) => expect.poll(() => page.evaluate(() => {
  const scroller = document.querySelector('#entries')!, box = scroller.getBoundingClientRect()
  const seen = [...scroller.querySelectorAll('.item')].map(i => ({ box: i.getBoundingClientRect(), at: Number(i.ariaPosInSet) })).filter(i => i.box.bottom > box.top && i.box.top < box.bottom)
  return seen.length > 5 && seen.every((i, n) => !n || i.at === seen[n - 1].at + 1 && Math.abs(i.box.top - seen[n - 1].box.bottom) < 1)
})).toBe(true)
const opened = async (page: Page) => { if (!await page.locator('#list').isVisible()) await page.locator('#menu').click() }

test.beforeEach(async ({ server }) => { test.setTimeout(90_000); await many(server); await server.start() })

test('only a part of a long list is drawn, and scrolling shows all of it', async ({ page, server }) => {
  await page.goto(server.url)
  await expect(status(page)).toContainText('Alles auf dem Server', { timeout: 60_000 })
  await opened(page)
  expect(await items(page).count()).toBeLessThan(150)
  await expect(items(page).first()).toHaveAttribute('aria-setsize', String(COUNT))
  const seen = new Set<string>()
  const { height, view } = await page.evaluate(() => { const e = document.querySelector('#entries')!; return { height: e.scrollHeight, view: e.clientHeight } })
  for (let at = 0; at < height + view; at += view * .9) {
    await scroll(page, at)
    await filled(page)
    for (const text of await list(page).locator('a.note > span:first-child').allTextContents()) seen.add(text)
  }
  expect([...seen].sort()).toEqual(Array.from({ length: COUNT }, (_, i) => name(i + 1)))
  await scroll(page, 1e9)
  await filled(page)
  expect(await items(page).count()).toBeLessThan(150)
  await expect(items(page).last()).toHaveAttribute('aria-posinset', String(COUNT))
  await expect(items(page).last()).toBeInViewport()
  // A big jump back.
  await scroll(page, height / 2)
  await filled(page)
})

test('Tab leads from one entry of a long list to the next, however far', async ({ page, server, isMobile }) => {
  test.skip(isMobile)
  await page.goto(server.url)
  await expect(status(page)).toContainText('Alles auf dem Server', { timeout: 60_000 })
  const focused = () => page.evaluate(() => document.activeElement?.closest('.item')?.ariaPosInSet ?? document.activeElement?.id)
  await items(page).first().locator('a').focus()
  for (let i = 1; i <= 130; i++) {
    expect(await focused()).toBe(String(i))
    await page.keyboard.press('Tab')
  }
  await expect(page.locator('.item a:focus')).toBeInViewport()
  for (let i = 131; i > 100; i--) {
    expect(await focused()).toBe(String(i))
    await page.keyboard.press('Shift+Tab')
  }
  // From below the last one comes first.
  await items(page).last().locator('a').focus()
  await expect(page.locator('.item a:focus')).toBeInViewport()
  await page.keyboard.press('Shift+Tab')
  expect(await focused()).toBe(String(COUNT - 1))
  // It keeps the keyboard while it is out of sight.
  await scroll(page, 0)
  await filled(page)
  expect(await focused()).toBe(String(COUNT - 1))
  await page.keyboard.press('Shift+Tab')
  expect(await focused()).toBe(String(COUNT - 2))
  await expect(page.locator('.item a:focus')).toBeInViewport()
  await page.keyboard.press('Enter')
  await expect(page.locator('#title')).toContainText(name(COUNT - 2))
})

test('a long list stays where it was, also after a note was opened and closed', async ({ page, server, isMobile }) => {
  await page.goto(server.url)
  await expect(status(page)).toContainText('Alles auf dem Server', { timeout: 60_000 })
  await opened(page)
  await scroll(page, 20_000)
  await filled(page)
  const before = await top(page)
  const next = page.locator('#entries a.note', { hasText: name(Number(before.name!.slice(6)) + 4) })
  await next.click()
  await expect(page.locator('#title')).toContainText(name(Number(before.name!.slice(6)) + 4))
  await opened(page)
  expect(await top(page)).toEqual(before)
  await expect(next).toHaveAttribute('aria-current', 'page')
  if (isMobile) {
    await page.goBack()
    await opened(page)
    expect(await top(page)).toEqual(before)
  }
  // What was found has more than is drawn.
  await page.locator('#filter').fill('Kennwort')
  await expect(page.locator('#entries .source')).toHaveCount(50)
  await expect(items(page).nth(49)).toHaveAttribute('aria-setsize', String(COUNT))
  await page.locator('#entries').getByRole('button', { name: 'Mehr anzeigen' }).click()
  await expect(page.locator('#entries .source')).toHaveCount(100)
})

test('notes that come and go above do not move a long list', async ({ page, server, browser }) => {
  await page.goto(server.url)
  await expect(status(page)).toContainText('Alles auf dem Server', { timeout: 60_000 })
  await opened(page)
  await scroll(page, 15_000)
  await filled(page)
  const before = await top(page)
  const other = await device(browser, server, name(1))
  await saved(other)
  for (const at of [2, 3, 4]) await rm(join(server.notes, `${name(at)}.md`)).catch(() => {})
  await write(server, 'Alpha.md', 'neu')
  await write(server, 'Beta.md', 'neu')
  await expect.poll(() => page.evaluate(() => { const v = (window as any).vault; return Boolean(v.noteAt('Alpha.md') && v.noteAt('Beta.md') && !v.noteAt('Notiz 0002.md')) }), { timeout: 20_000 }).toBe(true)
  await filled(page)
  expect(await top(page)).toEqual(before)
  await scroll(page, 0)
  await filled(page)
  await expect(items(page).first()).toContainText('Alpha')
})

test('the end of a long list stays where it is when many notes come above', async ({ page, server }) => {
  await page.goto(server.url)
  await expect(status(page)).toContainText('Alles auf dem Server', { timeout: 60_000 })
  await opened(page)
  await scroll(page, 1e9)
  await filled(page)
  const before = await top(page)
  await Promise.all(Array.from({ length: 40 }, (_, i) => write(server, `Alpha ${i} ${i % 5 ? '' : 'mit einem langen Namen '.repeat(4)}.md`.replace(' .md', '.md'), 'neu')))
  await expect.poll(() => page.evaluate(() => (window as any).vault.notes.size), { timeout: 20_000 }).toBe(COUNT + 40)
  await filled(page)
  expect(await top(page)).toEqual(before)
})

test('a new width measures a long list again', async ({ page, server }) => {
  await openAt(page, server, name(5))
  await opened(page)
  await page.locator('#filter').fill('')
  await scroll(page, 15_000)
  await filled(page)
  const before = await top(page)
  const { width, height } = page.viewportSize()!
  await page.setViewportSize({ width: width - 60, height: height - 200 })
  await filled(page)
  expect((await top(page)).name).toBe(before.name)
})

test('the list stays where it is when it becomes a long one', async ({ page, server, isMobile }) => {
  test.skip(isMobile)
  await server.stop()
  for (let i = 501; i <= COUNT; i++) await rm(join(server.notes, i % 3 === 1 ? 'Ordner' : '', `${name(i)}.md`))
  await rm(server.state, { recursive: true, force: true })
  await server.start()
  await page.goto(server.url)
  await expect(status(page)).toContainText('Alles auf dem Server', { timeout: 60_000 })
  const { count } = await page.evaluate(() => ({ count: (window as any).vault.notes.size }))
  expect(count).toBe(500)
  await scroll(page, 9000)
  const before = await top(page)
  await write(server, 'Ordner/Notiz 0000.md', 'Neu\n')
  await expect(items(page).first()).toContainText('Notiz 0000', { timeout: 15_000 })
  expect(await top(page)).toEqual(before)
  await filled(page)
})
