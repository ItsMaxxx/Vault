import { Page } from '@playwright/test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, Server, test } from './fixture'
import { openNote } from './page'

const note = (page: Page, name: string) => page.evaluate(n => (window as any).vault.getNote(n).toString() as string, name)
const embed = (page: Page, target: string) => page.locator(`.embed[data-target="${target}"]`).first().locator('> .cm-editor > .cm-scroller > .cm-content')
const breaches = (page: Page) => page.evaluate(() => (window as any).vault.guard.breaches as number)
const inSync = (page: Page) => page.evaluate(() => [...(window as any).vault.live].every(([v, t]: any) => v.state.doc.toString() === t.toString()))

/** Embeds far from the screen are not built, so scroll down like a reader until this one is. */
async function reveal(page: Page, selector: string) {
  await page.evaluate(() => scrollTo(0, 0))
  for (let i = 0; i < 40 && !await page.locator(selector).count(); i++) {
    await page.evaluate(() => scrollBy(0, 300))
    await page.waitForTimeout(50)
  }
  await page.locator(selector).first().scrollIntoViewIfNeeded()
}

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

/** The largest real page has 78 embeds of 70 notes, so the speed test has the same shape. */
async function writeLargePage(server: Server) {
  await mkdir(join(server.notes, 'Bausteine'), { recursive: true })
  for (let i = 1; i <= 70; i++) {
    await writeFile(join(server.notes, `Bausteine/Baustein ${i}.md`),
      `## Kurz\nBaustein ${i} in einem Satz.\n\n## Erklärung\n${'Ein Absatz mit etwas Text zum Messen. '.repeat(12)}\n\n- Punkt eins\n- Punkt zwei\n`)
  }
  await writeFile(join(server.notes, 'Großtest (78 Embeds).md'), Array.from({ length: 78 }, (_, i) => `# Abschnitt ${i + 1}\n![[Baustein ${(i % 70) + 1}]]\n`).join('\n'))
}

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
  const cdp = await page.context().newCDPSession(page)
  const compose = async (parts: string[]) => {
    for (const p of parts) await cdp.send('Input.imeSetComposition', { text: p, selectionStart: p.length, selectionEnd: p.length })
    await cdp.send('Input.insertText', { text: parts.at(-1)! })
  }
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
