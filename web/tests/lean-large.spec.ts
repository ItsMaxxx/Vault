import { Page } from '@playwright/test'
import { cp, rm } from 'node:fs/promises'
import { expect, test } from './fixture'
import { here } from './lean'
import { MARKS } from './load/make-vault.mjs'
import { editor, saved, status, wire } from './page'

// 50,000 notes on a simulated phone with a quarter of the speed: what must not take longer than this. `load/measure.mjs` says how long it takes.
// VAULT_LARGE is a vault from `load/make-vault.mjs`. VAULT_SERVER=../target/release/vault-server, or reading it takes for ever.
const source = process.env.VAULT_LARGE
test.skip(({ isMobile }) => !source || !isMobile, 'VAULT_LARGE is not set')

const name = (path: string) => path.replace(/^.*\/|\.md$/g, '')
const longest = (page: Page) => page.evaluate(() => { const all = (window as any).long.splice(0); return Math.max(0, ...all) as number })

test('a phone can be used with 50,000 notes, and has only what it needs', async ({ page, server }) => {
  test.setTimeout(1_800_000)
  await rm(server.notes, { recursive: true })
  await cp(source!, server.notes, { recursive: true, preserveTimestamps: true })
  await server.start()
  const vault = (await (await fetch(`${server.url}/api/v1/session`)).json()).vaults[0].id
  await expect.poll(async () => {
    const { indexed, notes } = await (await fetch(`${server.url}/api/v1/vaults/${vault}/search?q=gibtesnicht&limit=1`)).json()
    return notes - indexed
  }, { timeout: 900_000, intervals: [2000] }).toBe(0)
  await (await page.context().newCDPSession(page)).send('Emulation.setCPUThrottlingRate', { rate: 4 })
  await page.addInitScript(() => {
    (window as any).long = []
    new PerformanceObserver(list => { for (const e of list.getEntries()) (window as any).long.push(e.duration) }).observe({ type: 'longtask', buffered: true })
  })
  const line = await wire(page)
  const took: Record<string, number> = {}
  const within = async (what: string, seconds: number, work: () => Promise<unknown>) => {
    const begin = Date.now()
    await work()
    took[what] = (Date.now() - begin) / 1000
    expect.soft(took[what], what).toBeLessThan(seconds)
  }
  const list = page.locator('#entries a.note')
  const known = () => page.waitForFunction(() => { const v = (window as any).vault; return v.sync.lean && v.upWithFacts() && v.known.size === v.notes.size }, undefined, { timeout: 120_000, polling: 200 })
  const id = (path: string) => page.evaluate(path => [...(window as any).vault.notes.values()].find((n: any) => n.path === path).id as string, path)
  const open = async (path: string) => {
    await page.evaluate(hash => { location.hash = hash }, `#${vault}/${await id(path)}`)
    await expect(page.locator('#title')).toContainText(name(path))
    await expect(editor(page)).toBeVisible()
  }

  await within('new device: the list', 10, async () => { await page.goto(server.url); await expect(list.first()).toBeAttached({ timeout: 60_000 }) })
  await within('new device: everything known', 60, async () => { await saved(page); await known() })
  expect.soft(await longest(page), 'new device: stands still').toBeLessThan(3000)
  // By itself, without anybody choosing it.
  expect(await page.evaluate(() => (window as any).vault.choice.mode)).toBe('auto')
  expect((await here(page)).length).toBeLessThan(50)
  await within('opened again: the list', 8, async () => { await page.reload(); await expect(list.first()).toBeAttached({ timeout: 60_000 }) })
  await within('opened again: everything known', 25, async () => { await saved(page); await known() })
  await page.waitForTimeout(3000)
  expect.soft(await longest(page), 'opened again: stands still').toBeLessThan(3000)

  await within('a note', 2, () => open(MARKS.small))
  await within('a page with 25 embeds', 3, () => open(MARKS.page))
  await longest(page)
  await editor(page).focus()
  await page.keyboard.type('Beim Schreiben merkt niemand etwas davon. ', { delay: 100 })
  expect.soft(await longest(page), 'writing').toBeLessThan(200)
  await saved(page)

  await page.locator('#menu').click()
  for (const [input, there] of [['Quittenbrot', 'Quittenbrot'], ['garten übersicht', 'Übersicht'], ['#thema/küche', 'Notizen']]) {
    await within(`search: ${input}`, 5, async () => {
      await page.locator('#filter').fill(input)
      await expect(page.locator('#entries')).toContainText(there)
      await expect(page.locator('#entries')).not.toContainText('Der Server')
    })
  }
  await within('the whole list', 1.5, async () => { await page.locator('#filter').fill(''); await expect(page.locator('#entries p')).toHaveCount(0) })
  await page.locator('#list-close').click()
  await longest(page)
  await page.waitForTimeout(10_000)
  expect.soft(await longest(page), 'doing nothing').toBeLessThan(200)
  await line.cut()
  await within('connected again', 10, async () => { await line.join(); await expect(status(page)).toContainText('Alles auf dem Server', { timeout: 60_000 }) })
  console.log(took)
})
