import { Page } from '@playwright/test'
import { expect, test } from './fixture'
import { device, keyboard, openNote, reveal, type, write, writeLargePage } from './page'

const note = (page: Page, name: string) => page.evaluate(n => (window as any).vault.getNote(n).toString() as string, name)
const embed = (page: Page, target: string) => page.locator(`.embed[data-target="${target}"]`).first().locator('> .cm-editor > .cm-scroller > .cm-content')
const breaches = (page: Page) => page.evaluate(() => (window as any).vault.guard.breaches as number)
const inSync = (page: Page) => page.evaluate(() => [...(window as any).vault.live].every(([v, t]: any) => v.state.doc.toString() === t.toString()))

/** Puts the cursor into the editor that shows the target, at a place in the note's text. */
async function cursor(page: Page, target: string, where: string, end = true) {
  await reveal(page, `.embed[data-target="${target}"]`)
  await setCursor(page, target, where, end)
}
const setCursor = (page: Page, target: string, where: string, end: boolean) => page.evaluate(([t, w, e]) => {
  const dom = document.querySelector(`.embed[data-target="${t}"]`)!
  for (const [v] of (window as any).vault.live) if (v.dom.parentElement === dom) {
    const at = v.state.doc.toString().indexOf(w as string) + (e ? (w as string).length : 0)
    v.dispatch({ selection: { anchor: at } }); v.focus()
  }
}, [target, where, end] as const)

let errors: string[]
test.beforeEach(async ({ page, server }) => {
  errors = []
  page.on('pageerror', e => errors.push(e.message))
  page.on('console', m => { if (m.type() === 'error' && !m.text().includes('404')) errors.push(m.text()) })
  await writeLargePage(server)
  await server.start()
  await page.goto(server.url)
  await openNote(page, 'Koffein und Schlaf')
  await page.selectOption('#mode', 'inline')
  await expect(embed(page, 'Koffein')).toBeVisible()
})
test.afterEach(async ({ page }) => {
  expect(errors).toEqual([])
  expect(await inSync(page)).toBe(true)
  expect(await breaches(page)).toBe(0)
})

test('typing in an embed changes the note and every other place showing it', async ({ page }) => {
  await cursor(page, 'Koffein', 'andockt.')
  await page.keyboard.type(' Neu!')
  expect(await note(page, 'Koffein')).toContain('andockt. Neu! 😀')
  await reveal(page, '.embed[data-target="Koffein#Kurz"]')
  await expect(embed(page, 'Koffein#Kurz')).toContainText('andockt. Neu!')
  expect(await note(page, 'Koffein und Schlaf')).not.toContain('Neu!')
})

test('a section embed shows and changes only its section', async ({ page }) => {
  const before = await note(page, 'Adenosin')
  const e = embed(page, 'Adenosin#Wirkung')
  await reveal(page, '.embed[data-target="Adenosin#Wirkung"]')
  await expect(e).toContainText('Im Schlaf')
  await expect(e).not.toContainText('sammelt sich an')
  await expect(e).not.toContainText('Verwandt')
  await cursor(page, 'Adenosin#Wirkung', '## Wirkung', false)
  await page.keyboard.press('Backspace')
  expect(await note(page, 'Adenosin')).toBe(before)
  await cursor(page, 'Adenosin#Wirkung', 'wieder abgebaut.\n')
  await page.keyboard.press('Delete')
  expect(await note(page, 'Adenosin')).toBe(before)
})

test('select all and delete empties only the section, undo brings it back', async ({ page }) => {
  const before = await note(page, 'Adenosin')
  await cursor(page, 'Adenosin#Wirkung', 'müder')
  await page.keyboard.press('Control+a')
  await page.keyboard.press('Delete')
  const after = await note(page, 'Adenosin')
  expect(after).toContain('während man wach ist.')
  expect(after).toContain('## Verwandt')
  expect(after).not.toContain('Je mehr')
  await page.keyboard.type('Ersatz')
  expect(await note(page, 'Adenosin')).toContain('Ersatz\n## Verwandt')
  await page.keyboard.press('Control+z')
  await page.keyboard.press('Control+z')
  expect(await note(page, 'Adenosin')).toBe(before)
})

test('typing at both edges of a section stays visible in it', async ({ page }) => {
  await cursor(page, 'Adenosin#Wirkung', '## Wirkung', false)
  await page.keyboard.type('X')
  await expect(embed(page, 'Adenosin#Wirkung')).toContainText('X## Wirkung')
  await page.keyboard.press('Control+End')
  await page.keyboard.type('Y')
  await expect(embed(page, 'Adenosin#Wirkung')).toContainText('Y')
  expect(await note(page, 'Adenosin')).toContain('Y\n## Verwandt')
})

test('undo in the page leaves the embed alone and the other way round', async ({ page }) => {
  await cursor(page, 'Koffein', 'überdeckt**.')
  await page.keyboard.type('A1')
  await page.locator('#editor > .cm-editor > .cm-scroller > .cm-content > .cm-line').first().click()
  await page.keyboard.press('End')
  await page.keyboard.type('B2')
  await page.keyboard.press('Control+z')
  expect(await note(page, 'Koffein und Schlaf')).not.toContain('B2')
  expect(await note(page, 'Koffein')).toContain('A1')
  await cursor(page, 'Koffein', 'A1')
  await page.keyboard.press('Control+z')
  expect(await note(page, 'Koffein')).not.toContain('A1')
})

test('an embed inside an embed is editable', async ({ page }) => {
  await cursor(page, 'Adenosin#Kurz', 'wach ist.')
  await page.keyboard.type(' Tief.')
  expect(await note(page, 'Adenosin')).toContain('wach ist. Tief.')
  expect(await note(page, 'Schlafdruck')).not.toContain('Tief.')
})

test('writing aids of the keyboard are allowed', async ({ page }) => {
  for (const a of ['autocorrect', 'spellcheck', 'writingsuggestions']) await expect(embed(page, 'Koffein')).toHaveAttribute(a, /^(on|true)$/)
})

test('missing notes and loops show a message', async ({ page }) => {
  await page.evaluate(() => scrollTo(0, document.body.scrollHeight))
  await expect(page.locator('.embed-message')).toHaveText(['„Gibt es nicht“ gibt es nicht.', '„Koffein und Schlaf“ enthält sich selbst.'])
})

test('arrow keys walk into an embed and out again', async ({ page }) => {
  await page.locator('#editor > .cm-editor > .cm-scroller > .cm-content > .cm-line', { hasText: '![[Koffein]]' }).click()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.type('Q')
  expect((await note(page, 'Koffein')).startsWith('Q')).toBe(true)
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('End')
  await page.keyboard.type(' ')
  expect(await note(page, 'Koffein und Schlaf')).toContain('![[Koffein]] ')
})

test('text composed by an input method lands once, also next to hidden text', async ({ page }) => {
  const phone = await keyboard(page)
  const compose = async (parts: string[]) => { await phone.compose(...parts); await phone.accept(parts.at(-1)!) }
  await cursor(page, 'Adenosin#Wirkung', 'wieder abgebaut.\n')
  await compose(['W', 'Wo', 'Wor', 'Wort'])
  expect(await note(page, 'Adenosin')).toContain('abgebaut.\nWort\n## Verwandt')
  await cursor(page, 'Adenosin#Wirkung', '## Wirkung', false)
  await compose(['V', 'Vo', 'Vor'])
  expect(await note(page, 'Adenosin')).toContain('\nVor## Wirkung')
})

test('the undo history survives scrolling an embed out of view', async ({ page }) => {
  await openNote(page, 'Großtest (78 Embeds)')
  await cursor(page, 'Baustein 1', 'einem Satz.')
  await page.keyboard.type('ZZ')
  await page.evaluate(() => scrollTo(0, document.body.scrollHeight))
  await expect(page.locator('.embed[data-target="Baustein 1"]')).toHaveCount(0)
  await page.evaluate(() => scrollTo(0, 0))
  await expect(embed(page, 'Baustein 1')).toContainText('ZZ')
  await cursor(page, 'Baustein 1', 'ZZ')
  await page.keyboard.press('Control+z')
  expect(await note(page, 'Baustein 1')).not.toContain('ZZ')
})

test('the page with 78 embeds opens in under a second', async ({ page }) => {
  await openNote(page, 'Großtest (78 Embeds)')
  await expect(page.locator('#status')).toContainText('geöffnet in')
  await page.waitForTimeout(300)
  const ms = Number(/in (\d+) ms/.exec((await page.locator('#status').textContent())!)![1])
  console.log(`78 embeds: ${ms} ms, ${await page.evaluate(() => (window as any).vault.live.size)} editors open`)
  expect(ms).toBeLessThan(1000)
})

test('the sheet edits the same note', async ({ page }) => {
  await page.selectOption('#mode', 'sheet')
  await page.locator('.embed[data-target="Adenosin#Wirkung"]').click()
  await expect(page.locator('#sheet')).toBeVisible()
  await page.locator('#sheet-editor .cm-line', { hasText: 'Je mehr' }).click()
  await page.keyboard.press('End')
  await page.keyboard.type(' Blatt.')
  await page.locator('#sheet-close').click()
  expect(await note(page, 'Adenosin')).toContain('Blatt.')
  await expect(embed(page, 'Adenosin#Wirkung')).toContainText('Blatt.')
})

test('a word typed right after a section opened in the sheet lands at its end', async ({ page }) => {
  await page.selectOption('#mode', 'sheet')
  await page.locator('.embed[data-target="Adenosin#Wirkung"]').click()
  const { compose, accept } = await keyboard(page)
  await compose('E', 'Er', 'Ers')
  await accept('Erstens')
  await page.keyboard.type(' zweitens')
  expect(await note(page, 'Adenosin')).toContain('Erstens zweitens\n## Verwandt')
  expect(await note(page, 'Adenosin')).toContain('\n## Wirkung\n')
})

test('an embed inside a sheet takes its place until it is closed', async ({ page }) => {
  await page.selectOption('#mode', 'sheet')
  await reveal(page, '.embed[data-target="Schlafdruck"]')
  await page.locator('.embed[data-target="Schlafdruck"] .cm-line').first().click()
  const title = page.locator('#sheet-title'), editors = page.locator('#sheet-editor > .cm-editor')
  await page.locator('#sheet-editor .embed.tap').first().click()
  await expect(title).toHaveText('Adenosin#Kurz')
  await expect(editors).toHaveCount(1)
  await page.locator('#sheet-close').click()
  await expect(title).toHaveText('Schlafdruck')
  await expect(editors).toHaveCount(1)
  await expect(editors).toContainText('Schlafdruck ist')
  await page.locator('#sheet-editor .embed.tap').first().click()
  await expect(title).toHaveText('Adenosin#Kurz')
  await page.goBack()
  await expect(title).toHaveText('Schlafdruck')
  await page.goBack()
  await expect(page.locator('#sheet')).toBeHidden()
  await expect(editors).toHaveCount(0)
  await expect(page.locator('#title')).toContainText('Koffein und Schlaf')
})

test('a screen reader hears what a tap opens and which dialog is open', async ({ page }) => {
  await page.selectOption('#mode', 'sheet')
  await page.getByRole('button', { name: 'Koffein öffnen', exact: true }).click()
  await expect(page.getByRole('dialog', { name: 'Koffein' })).toBeVisible()
})

test('what is being read stays in place when an embed above it grows on another device', async ({ page, browser, server }) => {
  await openNote(page, 'Großtest (78 Embeds)')
  await reveal(page, '.embed[data-target="Baustein 10"]')
  const top = () => page.locator('.embed[data-target="Baustein 10"]').evaluate(e => e.getBoundingClientRect().top)
  await page.evaluate(y => scrollBy(0, y + 120), await top())
  await page.waitForTimeout(300)
  const before = await top()
  const other = await device(browser, server, 'Baustein 9')
  await type(other, Array.from({ length: 8 }, (_, i) => `neu ${i}`).join('\n'))
  await expect.poll(() => note(page, 'Baustein 9')).toContain('neu 7')
  await page.waitForTimeout(300)
  expect(Math.abs(await top() - before)).toBeLessThan(30)
})

test('an edit forced past the section check is counted', async ({ page }) => {
  const counted = await page.evaluate(() => {
    const { live, guard, unguarded } = (window as any).vault
    const dom = document.querySelector('.embed[data-target="Adenosin#Wirkung"]')
    for (const [v] of live) if (v.dom.parentElement === dom) v.dispatch({ changes: { from: 0, insert: '!' }, annotations: unguarded.of(true) })
    const n = guard.breaches
    guard.breaches = 0
    return n
  })
  expect(counted).toBe(1)
})

test('scrolling to the end stays at the end', async ({ page }) => {
  await page.evaluate(() => scrollTo(0, document.body.scrollHeight))
  await page.waitForTimeout(300)
  expect(await page.evaluate(() => scrollY)).toBeGreaterThan(500)
})

test('nested sections of very large notes do not freeze the page', async ({ page, server }) => {
  for (let n = 1; n <= 4; n++) {
    await write(server, `Riese ${n}.md`, `# A\n${n < 4 ? `![[Riese ${n + 1}#A]]\n`.repeat(10) : ''}\n# Rest\n${'Zeile\n'.repeat(80_000)}`)
  }
  await server.stop()
  await server.start()
  await page.reload()
  await expect(page.locator('#status')).toContainText('Alles auf dem Server', { timeout: 10_000 })
  await page.evaluate(() => {
    const w = window as any
    let last = performance.now()
    w.longest = 0
    setInterval(() => { const now = performance.now(); w.longest = Math.max(w.longest, now - last); last = now }, 20)
  })
  await openNote(page, 'Riese 1')
  await expect(page.locator('.embed[data-target="Riese 4#A"]').first()).toBeVisible()
  await expect(page.locator('.embed-message', { hasText: 'Zu tief' })).toHaveCount(0)
  expect(await page.evaluate(() => (window as any).longest)).toBeLessThan(1500)
})

test('slow scrolling through 78 embeds never jumps back', async ({ page }) => {
  await openNote(page, 'Großtest (78 Embeds)')
  const back = await page.evaluate(async () => {
    let worst = 0
    for (let i = 0; i < 70; i++) {
      const y = scrollY
      scrollBy(0, 200)
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
      worst = Math.max(worst, y - scrollY)
    }
    return worst
  })
  expect(back).toBeLessThan(50)
})
