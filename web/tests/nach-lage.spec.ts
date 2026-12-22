import { Page } from '@playwright/test'
import { expect, test } from './fixture'
import { device, editor, openAt, openNote, reveal, saved, text, type, writeLargePage } from './page'

// Where the page stands while something above it changes. Every test states the right behaviour, so a failing test is a finding.
const PAGE = 'Großtest (78 Embeds)'
const top = (page: Page, n: number) => page.evaluate(n => document.querySelector(`.embed[data-target="Baustein ${n}"]`)?.getBoundingClientRect().top ?? NaN, n)
const lines = (n: number) => Array.from({ length: n }, (_, i) => `neu ${i}`).join('\n')

for (const focus of ['nowhere', 'page', 'embed'] as const) for (const mode of ['inline', 'sheet'] as const) {
  if (focus === 'embed' && mode === 'sheet') continue
  test(`J1 an embed above the screen grows elsewhere, cursor: ${focus}, embeds: ${mode}`, async ({ page, browser, server }) => {
    test.setTimeout(60_000)
    await writeLargePage(server)
    await server.start()
    await openAt(page, server, PAGE)
    await saved(page)
    await page.selectOption('#mode', mode)
    await reveal(page, '.embed[data-target="Baustein 10"]')
    await page.evaluate(y => scrollBy(0, y + 120), await top(page, 10))
    await page.waitForTimeout(400)
    // The cursor is where the reader sees it: in the heading of the next part, or in the embed.
    if (focus === 'page') await page.locator('#editor > .cm-editor > .cm-scroller > .cm-content > .cm-line', { hasText: /^# Abschnitt 11$/ }).click()
    if (focus === 'embed') await page.locator('.embed[data-target="Baustein 11"] .cm-line').nth(1).click()
    if (focus === 'page') await expect(editor(page)).toBeFocused()
    await page.waitForTimeout(500)
    const before = await top(page, 11)
    const other = await device(browser, server, 'Baustein 9')
    await type(other, lines(12))
    await expect.poll(() => text(page, 'Baustein 9')).toContain('neu 11')
    await page.waitForTimeout(600)
    const after = await top(page, 11)
    console.log(`J1 ${focus} ${mode}: moved by ${Math.round(after - before)} px`)
    expect(Math.abs(after - before)).toBeLessThan(30)
  })
}

test('J2 after a reload the same line is at the top', async ({ page, server }) => {
  test.setTimeout(90_000)
  await writeLargePage(server)
  await server.start()
  await openAt(page, server, PAGE)
  await saved(page)
  await page.evaluate(() => navigator.serviceWorker.ready)
  const moved: number[] = []
  for (const n of [5, 20, 40, 70]) {
    await page.evaluate(() => scrollTo(0, 0))
    for (let i = 0; i < 200 && !(await page.locator(`.embed[data-target="Baustein ${n}"]`).count()); i++) { await page.evaluate(() => scrollBy(0, 300)); await page.waitForTimeout(30) }
    await page.evaluate(y => scrollBy(0, y + 60), await top(page, n))
    await page.waitForTimeout(400)
    const before = await top(page, n)
    await page.reload()
    await expect(editor(page)).toBeVisible()
    await page.waitForTimeout(1500)
    moved.push(Math.round(await top(page, n) - before))
  }
  console.log('J2 moved by', moved)
  expect(Math.max(...moved.map(Math.abs))).toBeLessThan(30)
})

test('J3 reading upwards: the page follows the finger, without jumps', async ({ page, server }) => {
  test.setTimeout(60_000)
  await writeLargePage(server)
  await server.start()
  await openAt(page, server, PAGE)
  await saved(page)
  // Jump to the middle, so that nothing above was ever built.
  await page.evaluate(() => scrollTo(0, 9000))
  await page.waitForTimeout(800)
  const jumps: number[] = []
  for (let i = 0; i < 40; i++) {
    const [n, y] = await page.evaluate(() => {
      const e = [...document.querySelectorAll<HTMLElement>('#editor > .cm-editor .embed')].find(e => e.getBoundingClientRect().bottom > 150)!
      return [Number(e.dataset.target!.split(' ')[1]), e.getBoundingClientRect().bottom] as const
    })
    await page.mouse.move(200, 400)
    await page.mouse.wheel(0, -120)
    await page.waitForTimeout(150)
    const now = await page.evaluate(n => [...document.querySelectorAll<HTMLElement>(`#editor > .cm-editor .embed[data-target="Baustein ${n}"]`)].map(e => e.getBoundingClientRect().bottom), n)
    if (now.length) jumps.push(Math.round(Math.min(...now.map(b => Math.abs(b - y - 120)))))
  }
  console.log('J3 deviations', jumps.join(' '))
  expect(Math.max(...jumps)).toBeLessThan(30)
})

for (const mode of ['inline', 'sheet'] as const) test(`J4 back at the remembered place, reading upwards does not jump, embeds: ${mode}`, async ({ page, server, isMobile }) => {
  test.setTimeout(90_000)
  await writeLargePage(server)
  await server.start()
  await openAt(page, server, PAGE)
  await saved(page)
  await page.selectOption('#mode', mode)
  for (let i = 0; i < 30; i++) { await page.evaluate(() => scrollBy(0, 300)); await page.waitForTimeout(40) }
  await page.waitForTimeout(300)
  await page.reload()
  await expect(editor(page)).toBeVisible()
  await page.waitForTimeout(1500)
  const start = await page.evaluate(() => scrollY)
  const cdp = await page.context().newCDPSession(page)
  const jumps: number[] = []
  for (let i = 0; i < 25; i++) {
    // The largest step between two frames that the finger did not make.
    await page.evaluate(() => {
      const w = window as any
      const e = [...document.querySelectorAll<HTMLElement>('#editor > .cm-editor > .cm-scroller > .cm-content > .cm-line')].find(e => e.getBoundingClientRect().top > 100)!
      let last = e.getBoundingClientRect().top
      w.jump = 0
      const look = () => { if (!e.isConnected || w.stop) return; const t = e.getBoundingClientRect().top; if (Math.abs(t - last) > Math.abs(w.jump)) w.jump = t - last; last = t; requestAnimationFrame(look) }
      w.stop = false
      requestAnimationFrame(look)
    })
    if (isMobile) {
      const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', y?: number) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: y === undefined ? [] : [{ x: 180, y }] })
      await touch('touchStart', 250)
      for (let y = 260; y <= 400; y += 10) { await touch('touchMove', y); await page.waitForTimeout(16) }
      await touch('touchEnd')
    }
    else { await page.mouse.move(500, 400); await page.mouse.wheel(0, -100); await page.waitForTimeout(200) }
    await page.waitForTimeout(250)
    jumps.push(Math.round(await page.evaluate(() => { const w = window as any; w.stop = true; return w.jump })))
  }
  console.log(`J4 ${isMobile ? 'phone' : 'desktop'} ${mode}: place ${start}, steps`, jumps.join(' '))
  expect(start).toBeGreaterThan(1000)
  expect(Math.max(...jumps)).toBeLessThan(200)
})
