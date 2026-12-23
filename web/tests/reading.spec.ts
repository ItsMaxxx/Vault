import type { Page } from '@playwright/test'
import { expect, Server, test } from './fixture'
import { device, editor, has, keyboard, openAt, openNote, saved, text, type, write } from './page'

const lines = (page: Page) => editor(page).locator('.cm-line')
const table = (page: Page) => page.locator('#editor .table')
async function show(page: Page, server: Server, content: string) {
  await write(server, 'Seite.md', content)
  await server.start()
  await openAt(page, server, 'Seite')
}

test('marks are hidden until the cursor is there, and nothing is changed', async ({ page, server, isMobile }) => {
  const content = '# Titel\n\nein **fettes** und *schräges* `Wort`, ~~weg~~ ==gelb== <u>unten</u> 2\\*3\n\n> [!tip] Rat\n> Text\n\n***\n\n```\n**bleibt**\n```\n'
  await show(page, server, content)
  await expect(lines(page).first()).toHaveText('Titel')
  await expect(lines(page).nth(2)).toHaveText('ein fettes und schräges Wort, weg gelb unten 2*3')
  await expect(page.locator('.callout-title')).toHaveText('Rat')
  await expect(page.locator('.code-line', { hasText: 'bleibt' })).toHaveText('**bleibt**')
  if (!isMobile) {
    await page.locator('.cm-line', { hasText: 'fettes' }).click({ position: { x: 45, y: 10 } })
    await expect(lines(page).nth(2)).toHaveText('ein **fettes** und schräges Wort, weg gelb unten 2*3')
    await page.locator('.cm-line', { hasText: 'Titel' }).click()
    await expect(lines(page).first()).toHaveText('# Titel')
    // Selecting everything shows everything.
    await page.keyboard.press('Control+a')
    await expect(lines(page).nth(2)).toContainText('==gelb== <u>unten</u> 2\\*3')
  }
  expect(await text(page, 'Seite')).toBe(content)
})

test('a checkbox changes one letter in the note, on every device', async ({ page, browser, server }) => {
  const content = '- [ ] eins\n\t- [x] zwei\n1. [ ] drei\n\n```\n- [ ] Code\n```\n'
  await show(page, server, content)
  const other = await device(browser, server, 'Seite')
  const boxes = page.locator('#editor .task')
  await expect(boxes).toHaveCount(3)
  await boxes.nth(0).click()
  await expect(other.locator('#editor .task').nth(0)).toBeChecked()
  await boxes.nth(1).click()
  await boxes.nth(2).click()
  await expect(editor(page)).not.toBeFocused()
  await expect.poll(() => text(other, 'Seite')).toBe('- [x] eins\n\t- [ ] zwei\n1. [x] drei\n\n```\n- [ ] Code\n```\n')
  await expect(boxes.nth(0)).toBeChecked()
})

test('a checkbox in an embed changes the embedded note', async ({ page, server }) => {
  await write(server, 'Liste.md', '- [ ] Milch')
  await show(page, server, '![[Liste]]')
  for (const mode of ['sheet', 'inline']) {
    await page.selectOption('#mode', mode)
    await page.locator('.embed .task').click()
    await expect(page.locator('#sheet')).toBeHidden()
    await expect.poll(() => text(page, 'Liste')).toBe(mode === 'sheet' ? '- [x] Milch' : '- [ ] Milch')
  }
})

test('a table is drawn, and a click into a cell edits there', async ({ page, server }) => {
  const content = 'davor\n\n| Name | Zahl |\n|:--|--:|\n| **a** <br> b | $x$ |\n|  | [[Koffein\\|K]] `1\\|2` |\n| <img src=x onerror=alert(1)> | <u>u</u> |\n\ndanach'
  await show(page, server, content)
  await expect(table(page).locator('th')).toHaveText(['Name', 'Zahl'])
  await expect(table(page).locator('tr')).toHaveCount(4)
  await expect(table(page).locator('strong')).toHaveText('a')
  await expect(table(page).locator('td').nth(1)).toHaveCSS('text-align', 'right')
  await expect(table(page).locator('td').nth(3)).toContainText('K')
  await expect(table(page).locator('img')).toHaveCount(0)
  await expect(table(page).locator('td').nth(4)).toHaveText('<img src=x onerror=alert(1)>')
  await expect(table(page).locator('td u')).toHaveText('u')
  // The empty cell.
  await table(page).locator('td').nth(2).click()
  await expect(table(page)).toHaveCount(0)
  // While the text of the table is shown, a row stays one line.
  await expect(lines(page).nth(4)).toContainText('a <br> b')
  await expect(lines(page).nth(4).locator('br')).toHaveCount(0)
  await page.keyboard.type('neu')
  await expect.poll(() => text(page, 'Seite')).toBe(content.replace('\n|  |', '\n| neu |'))
  await lines(page).first().click()
  await expect(table(page).locator('td').nth(2)).toHaveText('neu')
  await table(page).locator('.link').click()
  await expect(page.locator('#title')).toHaveText('Koffein')
})

test('arrow keys go through a table and not over it', async ({ page, server }) => {
  await show(page, server, 'oben\n| a | b |\n|---|---|\n| c | d |\nunten')
  // A line right below belongs to the table.
  await expect(table(page).locator('td')).toHaveText(['c', 'd', 'unten', ''])
  await page.evaluate(() => { const t = (window as any).vault.getNote('Seite'); t.insert(t.toString().indexOf('unten'), '\n') })
  await lines(page).first().click()
  await page.keyboard.press('Home')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.type('X')
  await expect.poll(() => text(page, 'Seite')).toContain('oben\nX| a | b |')
  await page.keyboard.press('Backspace')
  // Under Android CodeMirror loses this if another key follows within milliseconds.
  await expect.poll(() => text(page, 'Seite')).not.toContain('X')
  for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowDown')
  await expect(table(page)).toHaveCount(1)
  await page.keyboard.press('Home')
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.type('Y')
  await expect.poll(() => text(page, 'Seite')).toContain('| c | d |Y\n')
})

test('tables in quotes and columns are drawn as well', async ({ page, server }) => {
  await show(page, server, '> | a |\n> |---|\n> | b |\n\n````col\n```col-md\n| c |\n|---|\n| [[Koffein]] |\n- [ ] d\n```\n````\n')
  await expect(table(page)).toHaveCount(2)
  await expect(table(page).locator('td').first()).toHaveText('b')
  await page.locator('#editor .task').click()
  await has(page, 'Seite', '- [x] d')
  await table(page).locator('.link').click()
  await expect(page.locator('#title')).toHaveText('Koffein')
})

test('formulas are drawn, also in several lines and with an error', async ({ page, server }) => {
  await show(page, server, 'Es kostet $5 und $10. Aber $\\frac{a}{b}$ und $\\text{Größe}$.\n\n$$\na + b\n= c\n$$\n\n$\\frac{a$\n\n$\\href{javascript:alert(1)}{x}$\n\n$$offen\n\n# Titel')
  await expect(page.locator('.math svg')).toHaveCount(4, { timeout: 10_000 })
  await expect(lines(page).first()).toContainText('Es kostet $5 und $10. Aber')
  await expect(page.locator('.formula svg')).toHaveCount(1)
  await expect(page.locator('.math a, .math [href]')).toHaveCount(0)
  await expect(page.locator('.math.bad')).toHaveText('\\frac{a')
  await expect(page.locator('.math.bad')).toHaveAttribute('title', /Fehler/)
  // A mark without an end does not swallow the rest.
  await expect(lines(page).last()).toHaveText('Titel')
  await page.locator('.formula').click()
  await expect(page.locator('.formula')).toHaveCount(0)
  await page.keyboard.type('Z')
  await has(page, 'Seite', '$$Z\na + b')
})

test('formulas are drawn without a connection', async ({ page, server }) => {
  await write(server, 'Formel.md', '$x^2$')
  await show(page, server, 'ohne')
  await saved(page)
  await page.evaluate(() => navigator.serviceWorker.ready)
  await server.stop()
  await page.goto(page.url().replace(/#.*/, ''))
  if (!await page.locator('#list').isVisible()) await page.locator('#menu').click()
  await page.locator('#entries a', { hasText: 'Formel' }).click()
  await expect(page.locator('.math svg')).toHaveCount(1, { timeout: 10_000 })
})

test('a word composed beside hidden marks lands once', async ({ page, server }) => {
  await show(page, server, 'ein **fettes** Wort\n\n- [ ] Aufgabe\n\n[[Koffein]]')
  const { compose, accept } = await keyboard(page)
  for (const [name, find, add] of [['bold', 'fettes**', 0], ['behind bold', 'fettes**', 2], ['task', 'Aufgabe', 0], ['link', '[[Koffein]]', 0]] as const) {
    const at = (await text(page, 'Seite'))!.indexOf(find) + find.replace(/\*\*$/, '').length + add
    await editor(page).focus()
    await page.evaluate(at => { const [view] = [...(window as any).vault.live.keys()]; view.dispatch({ selection: { anchor: at } }) }, at)
    const before = (await text(page, 'Seite'))!
    await page.waitForTimeout(50)
    await compose('x', 'xy', 'xyz')
    await accept('xyz')
    await expect.poll(() => text(page, 'Seite'), name).toBe(before.slice(0, at) + 'xyz' + before.slice(at))
  }
})

test('typing Markdown letter by letter gives exactly that text', async ({ page, server, isMobile }) => {
  test.skip(isMobile)
  await show(page, server, '')
  const wanted = '# A\n**b** *c* `d` [[Koffein]] [e](f) $g$ ==h==\n\n| i | j |\n| --- | --- |\n| k | l |\n\n$$\nm\n$$\n\n> n'
  await type(page, wanted)
  expect(await text(page, 'Seite')).toBe(wanted)
  await expect(table(page)).toHaveCount(1)
})

test('a click selects nothing although the text around it moves', async ({ page, server, isMobile }) => {
  test.skip(isMobile)
  await show(page, server, '# Titel mit Text\n\n**fett** und mehr')
  const box = (await lines(page).first().boundingBox())!
  await page.mouse.move(box.x + 60, box.y + 15)
  await page.mouse.down()
  await page.waitForTimeout(100)
  await page.mouse.move(box.x + 61, box.y + 15)
  await page.waitForTimeout(50)
  await page.mouse.up()
  await expect(lines(page).first()).toHaveText('# Titel mit Text')
  expect(await page.evaluate(() => getSelection()!.toString())).toBe('')
})

test('a large note with many tables stays quick', async ({ page, server }) => {
  await show(page, server, Array.from({ length: 300 }, (_, i) => `## Teil ${i}\n**fett** [[Koffein]]\n\n| a | b |\n|---|---|\n| ${i} | $x_{${i}}$ |\n`).join('\n'))
  await editor(page).focus()
  await page.keyboard.press('Control+Home')
  const took = await page.evaluate(async () => {
    const [view] = [...(window as any).vault.live.keys()]
    const start = performance.now()
    for (let i = 0; i < 20; i++) view.dispatch({ changes: { from: 10, insert: 'x' } })
    return (performance.now() - start) / 20
  })
  expect(took).toBeLessThan(50)
  await page.evaluate(() => scrollTo(0, document.body.scrollHeight))
  await expect(page.locator('.cm-line', { hasText: /^Teil 299$/ })).toBeVisible()
})

/** Puts the selection there and shows the text, as a click does. */
const select = (page: Page, anchor: number, head = anchor) => page.evaluate(([anchor, head]) => {
  const view = [...(window as any).vault.live.keys()].find((v: any) => v.dom.parentElement.id === 'editor')
  view.focus()
  view.dispatch({ selection: { anchor, head } })
}, [anchor, head])

test('typing over several lines changes nothing below, whatever is drawn there', async ({ page, server }) => {
  const table = '| a |\n|---|\n| b |'
  const content = `eins\nzwei\ndrei\n\n${table}\n\n## Kopf\n\n$$\nx\n$$\nText\n\n${table}\n\nEnde`
  await show(page, server, content)
  await expect(page.locator('#editor .table')).toHaveCount(2)
  await select(page, 2, 7)
  await page.keyboard.type('Q')
  expect(await text(page, 'Seite')).toBe(`eiQ${content.slice(7)}`)
})

test('keys do nothing while text in a drawn table is marked, and copying takes that text', async ({ page, server, isMobile, context }) => {
  test.skip(isMobile)
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const content = 'Ein wichtiger Absatz.\n\n| Kaffee | Tee |\n|---|---|\n| gut | auch |\n\nEnde'
  await show(page, server, content)
  await lines(page).first().click({ clickCount: 3 })
  await table(page).locator('td').first().dblclick({ trial: true })
  const box = (await table(page).locator('td').first().boundingBox())!
  await page.mouse.move(box.x + 11, box.y + 15)
  await page.mouse.down()
  await page.mouse.move(box.x + 50, box.y + 15, { steps: 4 })
  await page.mouse.up()
  expect(await page.evaluate(() => getSelection()!.toString())).toContain('gut')
  for (const key of ['Control+c', 'Delete', 'Backspace', 'Enter', 'Tab', 'x', 'Control+Backspace', 'Control+x', 'Control+v']) await page.keyboard.press(key)
  expect(await text(page, 'Seite')).toBe(content)
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain('gut')
  // A click in the text, and everything works again.
  await lines(page).last().click()
  await page.keyboard.press('End')
  await page.keyboard.type('!')
  await has(page, 'Seite', 'Ende!')
})

for (const line of ['Siehe [[Koffein|Name]]', '**fett**', '[t](Koffein.md)', '`c`', '- a **==[[Koffein]]==**', 'Formel $x$']) {
  test(`behind a line one is behind its hidden marks: ${line}`, async ({ page, server, isMobile }) => {
    await show(page, server, `oben\n\n${line}\n\nunten`)
    if (line.includes('$')) await expect(page.locator('.math svg')).toHaveCount(1, { timeout: 10_000 })
    const target = lines(page).nth(2)
    const { width, height } = (await target.boundingBox())!
    if (isMobile) await target.tap({ position: { x: width - 5, y: height / 2 } })
    else await target.click({ position: { x: width - 5, y: height / 2 } })
    await page.waitForTimeout(100)
    await page.keyboard.type('!')
    await has(page, 'Seite', `\n${line}!\n`)
    if (isMobile) return
    await page.keyboard.press('Backspace')
    await lines(page).last().click()
    await page.keyboard.press('ArrowUp')
    await page.keyboard.press('ArrowUp')
    await page.keyboard.press('End')
    await page.keyboard.press('Shift+Home')
    await page.keyboard.press('Backspace')
    await has(page, 'Seite', 'oben\n\n\n\nunten')
  })
}

test('at the start of a line one is before its hidden marks, but behind what makes the line', async ({ page, server, isMobile }) => {
  test.skip(isMobile)
  await show(page, server, '**fett** und\n\n- [ ] **Aufgabe**\n\nunten')
  for (const [n, typed] of [[0, 'X**fett** und'], [2, '- [ ] X**Aufgabe**']] as const) {
    await lines(page).nth(4).click()
    await lines(page).nth(n).click({ position: { x: 60, y: 12 } })
    await page.waitForTimeout(50)
    await page.keyboard.press('End')
    await page.keyboard.press('Home')
    await page.keyboard.type('X')
    await has(page, 'Seite', typed)
  }
})

test('a tap on a formula opens it', async ({ page, server, isMobile }) => {
  await show(page, server, 'oben\n\nmit $x+y+z$ mitten\n\nunten hier')
  await expect(page.locator('.math svg')).toHaveCount(1, { timeout: 10_000 })
  await lines(page).last().click()
  if (isMobile) await page.locator('.math').tap()
  else await page.locator('.math').click()
  await expect(page.locator('.math')).toHaveCount(0)
  await page.keyboard.type('N')
  await has(page, 'Seite', 'mit $Nx+y+z$ mitten')
})

test('formulas show what is written, beside a bullet, with a greater sign and in a quote', async ({ page, server }) => {
  await show(page, server, '$$\nx\n> 5\n$$\n\n> $$\n> y\n> = 6\n> $$\n\n- $$z^2$$\n1. $$w$$\n')
  await expect(page.locator('.math svg')).toHaveCount(4, { timeout: 10_000 })
  const labels = await page.locator('.math').evaluateAll(all => all.map(m => m.ariaLabel!.replace(/\s+/g, ' ').trim()))
  expect(labels).toEqual(['x > 5', 'y = 6', 'z^2', 'w'])
})

test('a formula cannot lead away, stop the page or change other notes', async ({ page, server }) => {
  const bomb = `$\\def\\a{${'x'.repeat(3000)}}\\def\\b{${'\\a'.repeat(30)}}${'\\b'.repeat(25)}$`
  await write(server, 'Danach.md', '$c \\cdot d$ und $\\R$\n\n$$\\label{eq1} z$$')
  await show(page, server, `$\\mmlToken{mi}[href="https://example.invalid/"]{klick}$\n\n$$\\begin{equation}\\label{eq1} E=mc^2\\end{equation}$$\n\n$\\eqref{eq1}$\n\n$\\newcommand{\\R}{\\mathbb{R}}$\n\n$\\def\\cdot{+} 1 \\cdot 2$\n\n$\\R$ $3 \\cdot 4$\n\n${bomb}`)
  await expect(page.locator('.math.bad')).toHaveCount(1, { timeout: 15_000 })
  await expect(page.locator('.math.bad')).toHaveAttribute('title', /zu groß/)
  await expect(page.locator('.math svg').first()).toBeVisible()
  await expect(page.locator('.math a, .math [href]')).toHaveCount(0)
  // Defined once, it counts in the whole note.
  await expect(page.locator('.math[aria-label="3 \\\\cdot 4"] [data-c="2B"]')).toHaveCount(1)
  await expect(page.locator('.math[aria-label="\\\\R"] [data-c="211D"]')).toHaveCount(1)
  // The same label once more, after an edit.
  await page.evaluate(() => { const t = (window as any).vault.getNote('Seite'); t.insert(t.toString().indexOf('E=mc') + 1, 'a') })
  await expect(page.locator('.math[aria-label*="Ea=mc"] svg')).toHaveCount(1)
  await openNote(page, 'Danach')
  await expect(page.locator('.math svg').first()).toBeVisible()
  await expect(page.locator('.math[aria-label="c \\\\cdot d"] [data-c="22C5"]')).toHaveCount(1)
  await expect(page.locator('.math.bad')).toHaveCount(0)
})

test('odd callouts and tables with too many cells hide nothing', async ({ page, server }) => {
  await show(page, server, '**fett**\n\n> [! ]\n> Text\n\n| a | b |\n|---|---|\n| [[Koffein|Grün]] | 5 Euro |\n')
  await expect(lines(page).first()).toHaveText('fett')
  await expect(table(page).locator('td')).toHaveText(['[[Koffein', 'Grün]]', '5 Euro'])
})

test('composing over a selection across formatted text replaces exactly that', async ({ page, server }) => {
  const content = 'ein [[Koffein|Name]] Wort **fett** und\n\n> zitat\n\n- [ ] eins\n\n| a |\n|---|\n| b |\n\nEnde'
  await show(page, server, content)
  const { compose, accept } = await keyboard(page)
  let now = content
  for (const [from, to] of [['ein [[', 'Name]]'], ['Wort', '**fett'], ['und', '> zi'], ['[ ]', 'eins'], ['Ende', 'Ende']]) {
    const start = now.indexOf(from), end = now.indexOf(to) + to.length
    await select(page, start, end)
    await page.waitForTimeout(50)
    await compose('x', 'xy', 'xyz')
    await accept('xyz')
    now = `${now.slice(0, start)}xyz${now.slice(end)}`
    await expect.poll(() => text(page, 'Seite'), from).toBe(now)
  }
  // Undoing it brings everything back.
  for (let i = 0; i < 12; i++) await page.keyboard.press('Control+z')
  await expect.poll(() => text(page, 'Seite')).toBe(content)
})
