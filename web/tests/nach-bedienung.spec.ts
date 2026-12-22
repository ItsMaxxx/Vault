import { Page } from '@playwright/test'
import { expect, test } from './fixture'
import { device, editor, openAt, openNote, saved, status, text, write } from './page'

const pause = (ms: number) => new Promise(ok => setTimeout(ok, ms))
function random(seed: number) {
  return (n: number) => {
    seed = seed + 0x6d2b79f5 | 0
    let x = Math.imul(seed ^ seed >>> 15, 1 | seed)
    x = x + Math.imul(x ^ x >>> 7, 61 | x) ^ x
    return ((x ^ x >>> 14) >>> 0) % n
  }
}
const look = (page: Page) => page.evaluate(() => ({
  title: document.getElementById('title')!.textContent, state: history.state ?? 0,
  list: document.body.classList.contains('list'), dialogs: [...document.querySelectorAll('dialog[open]')].map(d => d.id),
  sheet: document.getElementById('sheet-title')!.textContent, inSheet: document.querySelectorAll('#sheet-editor > .cm-editor').length,
  sheetText: document.querySelector('#sheet-editor .cm-content')?.textContent?.slice(0, 40), pages: document.querySelectorAll('#editor > .cm-editor').length,
  live: (window as any).vault.live.size, hash: location.hash
}))

for (const hurry of [false, true]) test(`B1 any order of taps, back, escape and reload leaves a page that works${hurry ? ', in a hurry' : ''}`, async ({ page, server, isMobile }, { repeatEachIndex }) => {
  test.setTimeout(120_000)
  // Every note says which one it is, and embeds the next one.
  const names = ['Eins', 'Zwei', 'Drei', 'Vier', 'Fuenf']
  for (const [i, n] of names.entries()) await write(server, `${n}.md`, `Notiz ${n}\n![[${names[(i + 1) % 5]}]]\n\n${'Zeile\n'.repeat(60)}`)
  await server.start()
  const errors: string[] = []
  page.on('pageerror', e => errors.push(e.message))
  await openAt(page, server, 'Eins')
  await saved(page)
  await page.selectOption('#mode', 'sheet')
  const r = random(repeatEachIndex * 10 + (isMobile ? 5 : 0) + 3)
  const did: string[] = []
  const problems: string[] = []
  const click = (s: string) => page.evaluate(s => {
    const e = [...document.querySelectorAll<HTMLElement>(s)].find(e => e.offsetHeight)
    e?.click()
    return Boolean(e)
  }, s)
  for (let i = 0; i < 80 && !problems.length; i++) {
    const s = await look(page)
    const top = s.dialogs.at(-1)
    const what = r(12)
    if (what < 2) { did.push('back'); if (await page.evaluate(() => history.length > 3 && location.hash)) await page.evaluate(() => history.back()) }
    else if (what === 2) { did.push('escape'); await page.keyboard.press('Escape') }
    else if (what === 3 && r(3) === 0) { did.push('reload'); await page.reload(); await pause(400) }
    else if (what === 4 && r(3) === 0) { did.push('forward'); await page.evaluate(() => history.forward()) }
    else if (top === 'sheet') { if (what < 9) did.push(`deeper ${await click('#sheet-editor .embed.tap')}`); else did.push(`done ${await click('#sheet-close')}`) }
    else if (top) did.push(`close ${top} ${await click(`#${top} .bar button`)}`)
    else if (s.list && isMobile) { const n = names[r(5)]; did.push(`open ${n}`); await page.evaluate(n => [...document.querySelectorAll<HTMLElement>('#entries a')].find(a => a.textContent === n)?.click(), n) }
    else if (what < 7) did.push(`sheet ${await click('#editor .embed.tap')}`)
    else if (what === 7) did.push(`rename ${await click('#rename')}`)
    else if (what === 8) did.push(`status ${await click('#status')}`)
    else if (isMobile) did.push(`menu ${await click('#menu')}`)
    else { const n = names[r(5)]; did.push(`open ${n}`); await page.evaluate(n => [...document.querySelectorAll<HTMLElement>('#entries a')].find(a => a.textContent === n)?.click(), n) }
    if (hurry && r(3)) continue
    await pause(250)
    const now = await look(page)
    const say = (t: string) => problems.push(`${t} after ${did.slice(-8).join(', ')}\n   ${JSON.stringify(now)}`)
    if (now.dialogs.length > 1) say('two dialogs')
    const open = now.dialogs[0] === 'sheet'
    if (now.inSheet !== (open ? 1 : 0)) say('editors in the sheet')
    if (open && now.sheetText && !now.sheetText.startsWith(`Notiz ${now.sheet}`)) say('wrong note in the sheet')
    if (open && !now.state) say('the back button would leave the note')
    if (now.hash && now.title && now.pages !== 1) say('no page')
  }
  // Whatever happened, a note can be opened, and back returns.
  for (let i = 0; i < 12 && (await look(page)).dialogs.length; i++) { await page.keyboard.press('Escape'); await pause(200) }
  await pause(300)
  if (isMobile && !(await look(page)).list) await click('#menu')
  await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('#entries a')].find(a => a.textContent === 'Drei')?.click())
  await expect(page.locator('#title'), `after ${did.slice(-12).join(', ')}`).toHaveText('Drei', { timeout: 4000 })
  await pause(200)
  const end = await look(page)
  if (end.state || end.dialogs.length) problems.push(`at the end ${JSON.stringify(end)} after ${did.slice(-8).join(', ')}`)
  console.log(`B1 ${isMobile ? 'phone' : 'desktop'} ${hurry ? 'hurry' : 'calm'} ${repeatEachIndex}: ${did.length} steps, ${problems.length} problems ${problems.join('\n')} ${errors}`)
  expect({ problems, errors }).toEqual({ problems: [], errors: [] })
})

test('B2 a note deleted elsewhere while its sheet lies below another one', async ({ page, browser, server }) => {
  await write(server, 'Eins.md', '![[Zwei]]\n')
  await write(server, 'Zwei.md', 'Notiz Zwei\n![[Drei]]\n')
  await write(server, 'Drei.md', 'Notiz Drei\n')
  await server.start()
  await openAt(page, server, 'Eins')
  await saved(page)
  await page.selectOption('#mode', 'sheet')
  await page.locator('#editor .embed.tap .cm-line').first().click()
  await page.locator('#sheet-editor .embed.tap .cm-line').first().click()
  await expect(page.locator('#sheet-title')).toHaveText('Drei')
  const other = await device(browser, server, 'Zwei')
  await other.locator('#delete').click()
  await expect.poll(() => text(page, 'Zwei')).toBeUndefined()
  await pause(300)
  console.log('B2 deleted:', JSON.stringify(await look(page)))
  await page.locator('#sheet-close').click()
  await pause(500)
  const now = await look(page)
  console.log('B2 closed:', JSON.stringify(now), await page.locator('#toast').isVisible() && await page.locator('#toast-text').textContent())
  expect(now.dialogs).toEqual([])
  expect(now.state).toBe(0)
  expect(now.title).toContain('Eins')
})

test('B3 the text stands still while typing, whatever the status says', async ({ page, server, isMobile }) => {
  test.skip(!isMobile)
  test.setTimeout(60_000)
  await write(server, 'Kaputt.md', 'x')
  await server.start('dist')
  await page.goto(server.url)
  await openNote(page, 'Koffein')
  await saved(page)
  await server.kill()
  await expect(status(page)).toContainText('Keine Verbindung')
  const out: string[] = []
  for (const width of [320, 360, 384, 412]) for (const broken of [false, true]) {
    await page.setViewportSize({ width, height: 780 })
    if (broken) await page.evaluate(() => {
      const { add } = IDBObjectStore.prototype
      IDBObjectStore.prototype.add = function (...a) { IDBObjectStore.prototype.add = add; const r = add.apply(this, a as any); this.transaction.abort(); return r }
    })
    await editor(page).click()
    await page.keyboard.type('ab', { delay: 60 })
    await pause(300)
    await page.evaluate(() => {
      const w = window as any
      w.tops = []; w.run = {}
      const run = w.run
      const l = () => { if (w.run !== run) return; const t = Math.round(document.querySelector('.cm-line')!.getBoundingClientRect().top); if (w.tops.at(-1) !== t) w.tops.push(t); requestAnimationFrame(l) }
      l()
    })
    await page.keyboard.type('Ein Satz ohne', { delay: 120 })
    out.push(`${width}${broken ? ' cannot store' : ''}: ${await page.evaluate(() => (window as any).tops.length - 1)}`)
  }
  console.log('B3 jumps during 13 letters:', out.join(', '), '|', await status(page).textContent())
  expect(out.filter(o => !o.endsWith(': 0'))).toEqual([])
})
