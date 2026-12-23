import { Page } from '@playwright/test'
import { addProperties, fillIn, formatDate } from '../src/fill'
import { expect, test } from './fixture'
import { create, device, editor, has, keyboard, openAt, reveal, saved, stored, text, type, wire, write } from './page'

const list = (page: Page) => page.locator('.cm-tooltip-autocomplete')
const labels = (page: Page) => list(page).locator('.cm-completionLabel')
const bar = (page: Page) => page.locator('#format')
const press = (page: Page, name: string) => bar(page).getByRole('button', { name, exact: true }).click()

/** Makes a note with this text. `‹` and `›` are the ends of the selection, `|` alone is the cursor. */
async function start(page: Page, name: string, marked: string) {
  await create(page, name)
  await page.evaluate(marked => {
    const [view] = [...(window as any).vault.live.keys()]
    const from = marked.search(/[‹¦]/), doc = marked.replace(/[‹›¦]/g, '')
    const to = marked.includes('›') ? marked.indexOf('›') - 1 : from
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: doc }, selection: { anchor: from, head: to } })
  }, marked)
}
/** The text of the note with the selection in it, written the same way. */
const now = (page: Page) => page.evaluate(() => {
  const [view] = [...(window as any).vault.live.keys()]
  const { from, to } = view.state.selection.main, doc = view.state.doc.toString()
  return from === to ? `${doc.slice(0, from)}¦${doc.slice(from)}` : `${doc.slice(0, from)}‹${doc.slice(from, to)}›${doc.slice(to)}`
})
/** On a computer the buttons only come when asked for. */
async function showBar(page: Page) {
  if (await page.locator('#format-toggle').isVisible()) await page.locator('#format-toggle').click()
}
/** The list takes no key in its first moment, so that nobody chooses what they have not seen. */
async function offered(page: Page) {
  await expect(list(page)).toBeVisible()
  await page.waitForTimeout(120)
}

test('dates and properties of a template are filled in', ({}, { project }) => {
  test.skip(project.name === 'phone')
  const day = new Date(2027, 0, 3, 7, 5, 9)
  expect(fillIn('{{title}} {{date}} {{ time }} {{date:dddd, D. MMMM YYYY}} {{x}} {{time:H [Uhr]}}', 'T$&', day)).toBe('T$& 03.01.2027 07:05 Sonntag, 3. Januar 2027 {{x}} 7 Uhr')
  expect(formatDate(day, 'YY-M-DD GGGG-[KW]WW Q h A')).toBe('27-1-03 2026-KW53 1 7 AM')
  expect(formatDate(new Date(2026, 11, 28), 'GGGG WW')).toBe('2026 53')
  expect(formatDate(new Date(2024, 11, 30), 'GGGG W')).toBe('2025 1')
  const add = (doc: string, yaml: string) => { const c = addProperties(doc, yaml); return c ? doc.slice(0, c.from) + c.insert + doc.slice(c.from) : doc }
  expect(add('Text', 'a: 1\ntags:\n  - x')).toBe('---\na: 1\ntags:\n  - x\n---\nText')
  expect(add('---\nA: 2\n---\nText', 'a: 1\ntags:\n  - x')).toBe('---\nA: 2\ntags:\n  - x\n---\nText')
  expect(add('---\n---\n---\n', 'b: 1')).toBe('---\nb: 1\n---\n---\n')
  expect(add('---\na: 1\n---', 'a: 3')).toBe('---\na: 1\n---')
})

test('notes are offered after [[ and written as the shortest link', async ({ page, server }) => {
  await write(server, 'A/Doppelt.md', 'eins')
  await write(server, 'B/Doppelt.md', '---\naliases: [Zwilling]\n---\nzwei')
  await server.start()
  await openAt(page, server, 'Koffein')
  await start(page, 'Neu', '¦')
  await page.keyboard.type('Siehe [[schlafdr')
  await offered(page)
  await expect(labels(page).first()).toHaveText('Schlafdruck')
  await page.keyboard.press('Enter')
  await expect.poll(() => now(page)).toBe('Siehe [[Schlafdruck]]¦')
  await page.keyboard.type(' und [[doppelt')
  await offered(page)
  await expect(labels(page)).toHaveText(['Doppelt', 'Doppelt', /./].slice(0, 2))
  await labels(page).nth(1).click()
  await expect.poll(() => now(page)).toMatch(/\[\[(A|B)\/Doppelt\]\]¦$/)
  await expect(editor(page)).toBeFocused()
  await page.keyboard.type(' [[zwill')
  await offered(page)
  await page.keyboard.press('Enter')
  await expect.poll(() => now(page)).toMatch(/ \[\[B\/Doppelt\|Zwilling\]\]¦$/)
  // What does not exist can be linked as well, and Escape leaves everything as it was typed.
  await page.keyboard.type(' [[Gibt es nie')
  await offered(page)
  await expect(labels(page).last()).toHaveText('Gibt es nie')
  await page.keyboard.press('Escape')
  await expect(list(page)).toHaveCount(0)
  await expect.poll(() => now(page)).toMatch(/ \[\[Gibt es nie¦$/)
})

test('a link in a table and one that is already closed stay whole', async ({ page, server }) => {
  await write(server, 'Ziel.md', '---\naliases: [Zweitname]\n---\n')
  await server.start()
  await openAt(page, server, 'Koffein')
  await start(page, 'Neu', '| a | b |\n|---|---|\n| ¦ | x |')
  await page.keyboard.type('[[zweitn')
  await offered(page)
  await page.keyboard.press('Enter')
  await expect.poll(() => now(page)).toContain('| [[Ziel\\|Zweitname]]¦ | x |')
  await start(page, 'Neu 2', 'a [[Schl¦|Text]] b')
  await page.keyboard.type('afd')
  await offered(page)
  await page.keyboard.press('Enter')
  await expect.poll(() => now(page)).toBe('a [[Schlafdruck¦|Text]] b')
})

test('headings and marked blocks are offered after #', async ({ page, server }) => {
  await write(server, 'Lang.md', '# Eins\n## Kurz\na\n# Zwei: Teil\n## Kurz\nText dazu ^abc123\n```\n# nein\n```\n')
  await server.start()
  await openAt(page, server, 'Koffein')
  await start(page, 'Neu', '## Eigene\n¦')
  await page.keyboard.type('[[Lang#')
  await offered(page)
  await expect(labels(page)).toHaveText(['Eins', 'Kurz', 'Zwei Teil', 'Kurz'])
  await labels(page).nth(3).click()
  await expect.poll(() => now(page)).toContain('[[Lang#Zwei Teil#Kurz]]¦')
  // `#` while the name is only begun takes the note that is chosen.
  await page.keyboard.type(' [[schlafdr')
  await offered(page)
  await page.keyboard.type('#')
  await expect.poll(() => now(page)).toContain('[[Schlafdruck#¦')
  await page.keyboard.press('Escape')
  await page.keyboard.type(']] [[Lang#^')
  await offered(page)
  await expect(labels(page)).toHaveText(['^abc123'])
  await page.keyboard.press('Enter')
  await page.keyboard.type(' [[#ei')
  await offered(page)
  await page.keyboard.press('Tab')
  await expect.poll(() => now(page)).toContain('[[Lang#^abc123]] [[#Eigene]]¦')
})

test('tags are offered, and a new one stays what was typed', async ({ page, server }) => {
  await write(server, 'Mit.md', '#Teekanne #Teekanne/Rot')
  await server.start()
  await openAt(page, server, 'Koffein')
  await start(page, 'Neu', '¦')
  await page.keyboard.type('Ein #teek')
  await offered(page)
  await expect(labels(page)).toHaveText(['#teek', '#Teekanne', '#Teekanne/Rot'])
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect.poll(() => now(page)).toBe('Ein #Teekanne¦')
  await page.waitForTimeout(100)
  await page.keyboard.type(' #ganzneu')
  await page.waitForTimeout(300)
  await expect(list(page)).toHaveCount(0)
  await page.keyboard.press('Enter')
  await page.waitForTimeout(100)
  await page.keyboard.type('# Kopf `#teek')
  await page.waitForTimeout(300)
  await expect(list(page)).toHaveCount(0)
  await expect.poll(() => now(page)).toBe('Ein #Teekanne #ganzneu\n# Kopf `#teek¦')
})

test('/ inserts a table that Tab walks through', async ({ page, server }) => {
  await server.start()
  await openAt(page, server, 'Koffein')
  await start(page, 'Neu', 'Text\n¦')
  await page.keyboard.type('1/2 a/tab')
  await page.waitForTimeout(300)
  await expect(list(page)).toHaveCount(0)
  await page.keyboard.type(' /tab')
  await offered(page)
  await expect(labels(page).first()).toHaveText('Tabelle')
  await page.keyboard.press('Enter')
  await expect.poll(() => now(page)).toBe('Text\n1/2 a/tab\n\n| ‹Spalte 1› | Spalte 2 |\n| --- | --- |\n|  |  |')
  await page.keyboard.type('A')
  await page.keyboard.press('Tab')
  await page.keyboard.type('B')
  await page.keyboard.press('Tab')
  await page.keyboard.type('1')
  await page.keyboard.press('Tab')
  await page.keyboard.type('2')
  await page.keyboard.press('Tab')
  await page.keyboard.type('3')
  await expect.poll(() => now(page)).toBe('Text\n1/2 a/tab\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n| 3¦ |  |')
  await page.keyboard.press('Shift+Tab')
  await expect.poll(() => now(page)).toContain('| 1 | ‹2› |')
})

test('/ changes the line, inserts dates and is quiet in code', async ({ page, server }) => {
  await server.start()
  await openAt(page, server, 'Koffein')
  await start(page, 'Neu', 'Titel ¦')
  await page.keyboard.type('/über')
  await offered(page)
  await expect(labels(page)).toHaveText(['Überschrift 1', 'Überschrift 2', 'Überschrift 3'])
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect.poll(() => now(page)).toBe('## Titel ¦')
  await start(page, 'Neu 2', '¦')
  await page.keyboard.type('Am /datum')
  await offered(page)
  await page.keyboard.press('Enter')
  await expect.poll(() => now(page)).toMatch(/^Am \d\d\.\d\d\.\d{4}¦$/)
  // A line with text stays whole, and at the very top there is no `---`.
  for (const [name, before, after] of [['Mitte', 'vorn ¦ hinten\ndanach', 'vorn  hinten\n\n---\n¦\n\ndanach'], ['Oben', '¦', '***\n¦']]) {
    await start(page, name, before)
    await page.keyboard.type('/trenn')
    await offered(page)
    await page.keyboard.press('Enter')
    await expect.poll(() => now(page)).toBe(after)
  }
  await start(page, 'Neu 3', '```\n¦\n```')
  await page.keyboard.type('/tab [[Koff')
  await page.waitForTimeout(300)
  await expect(list(page)).toHaveCount(0)
})

test('a template brings its text and its properties', async ({ page, server }) => {
  await write(server, 'Mein/Templates/Treffen.md', '---\nthema: x\ntags:\n  - Treffen\n---\n# {{title}}\nEnde\n')
  await server.start()
  await openAt(page, server, 'Koffein')
  await start(page, 'Runde', '---\nThema: meins\n---\noben\n¦')
  await page.keyboard.type('/treff')
  await offered(page)
  await page.keyboard.press('Enter')
  await expect.poll(() => now(page)).toBe('---\nThema: meins\ntags:\n  - Treffen\n---\noben\n# Runde\nEnde¦')
  await page.keyboard.press('Control+z')
  await expect.poll(() => now(page)).not.toContain('Treffen')
  await start(page, 'Leer', '¦')
  await page.keyboard.type('/treff')
  await offered(page)
  await page.keyboard.press('Enter')
  await expect.poll(() => now(page)).toBe('---\nthema: x\ntags:\n  - Treffen\n---\n# Leer\nEnde¦')
})

test('the arrow keys stay in the list, also at the edge of an embed', async ({ page, server }, { project }) => {
  test.skip(project.name === 'phone')
  await write(server, 'Innen.md', 'x')
  await write(server, 'Seite.md', 'oben\n![[Innen]]\nunten')
  await server.start()
  await openAt(page, server, 'Seite')
  const inner = page.locator('.embed .cm-content')
  await inner.click()
  await page.keyboard.press('End')
  await page.keyboard.type(' [[koff')
  await offered(page)
  await page.keyboard.press('ArrowDown')
  await expect(list(page).locator('li').nth(1)).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('Enter')
  await has(page, 'Innen', 'x [[Koffein]]')
  await expect(inner).toBeFocused()
})

test('the list also shows in the first line of a note that ends with a box', async ({ page, server }) => {
  await server.start()
  await openAt(page, server, 'Koffein')
  await start(page, 'Neu', '- [ ] ¦')
  await page.keyboard.type('[[koff')
  await offered(page)
  await expect(list(page)).toBeInViewport({ ratio: 1 })
})

const CASES: [button: string, before: string, after: string][] = [
  ['Fett', 'ein wo¦rt da', 'ein **wo¦rt** da'],
  ['Fett', 'ein **wo¦rt** da', 'ein wo¦rt da'],
  ['Fett', 'ein **wort¦** da', 'ein **wort**¦ da'],
  ['Fett', 'a ¦ b', 'a **¦** b'],
  ['Fett', 'a **¦** b', 'a ¦ b'],
  ['Fett', 'a ‹b **c** d › e', 'a **‹b c d›**  e'],
  ['Fett', '- ‹eins\n\n- [ ] zwei›', '- **‹eins**\n\n- [ ] **zwei›**'],
  ['Fett', '- **‹eins**\n- **zwei›**', '- ‹eins\n- zwei›'],
  ['Kursiv', 'ein **‹wort›** da', 'ein ***‹wort›*** da'],
  ['Hervorheben', '‹ab›', '==‹ab›=='],
  ['Überschrift', 'Ti¦tel', '# Ti¦tel'],
  ['Überschrift', '### Ti¦tel', 'Ti¦tel'],
  ['Aufzählung', '‹a\n\nb\n›c', '‹- a\n\n- b\n›c'.replace('‹- ', '- ‹')],
  ['Aufzählung', '- a¦', 'a¦'],
  ['Aufzählung', '  1. [ ] a¦', '  - a¦'],
  ['Nummerierte Liste', '1. x\n‹a\n\tb\nc›', '1. x\n2. ‹a\n\t1. b\n3. c›'],
  ['Aufgabe', 'a¦', '- [ ] a¦'],
  ['Aufgabe', '1. [ ] a¦', '1. [x] a¦'],
  ['Aufgabe', '- [x] a¦', '- [ ] a¦'],
  ['Zitat', '‹a\n\nb›', '> ‹a\n>\n> b›'],
  ['Zitat', '> a¦', 'a¦'],
  ['Einrücken', '- a\n- b¦', '- a\n\t- b¦'],
  ['Einrücken', 'Text¦', 'Text¦'],
  ['Ausrücken', '- a\n\t- b¦', '- a\n- b¦'],
  ['Link zu einer Notiz', 'zu ‹Koffein› hin', 'zu [[‹Koffein›]] hin']
]
test('the buttons write the marks and take them away', async ({ page, server }) => {
  await server.start()
  await openAt(page, server, 'Koffein')
  await showBar(page)
  await create(page, 'Neu')
  await expect(bar(page)).toBeVisible()
  for (const [button, before, after] of CASES) {
    await page.evaluate(marked => {
      const [view] = [...(window as any).vault.live.keys()]
      const from = marked.search(/[‹¦]/), to = marked.includes('›') ? marked.indexOf('›') - 1 : from
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: marked.replace(/[‹›¦]/g, '') }, selection: { anchor: from, head: to } })
    }, before)
    await press(page, button)
    expect(await now(page), `${button}: ${before}`).toBe(after)
    await expect(editor(page)).toBeFocused()
  }
  await stored(page)
})

test('what a key selects stays selected right after a finger has moved the cursor', async ({ page, server }) => {
  await server.start()
  await openAt(page, server, 'Koffein')
  await start(page, 'Neu', '| aa | bb |\n| --- | --- |\n| ¦cc | dd |')
  // Both ends of a selection are never moved at once by a finger.
  await page.evaluate(() => { const s = getSelection()!; s.extend(s.focusNode!, s.focusOffset + 2) })
  await expect.poll(() => page.evaluate(() => [...(window as any).vault.live.keys()][0].state.selection.main.empty)).toBe(false)
  await page.keyboard.press('Tab')
  const chosen = () => page.evaluate(() => { const { state } = [...(window as any).vault.live.keys()][0]; return state.sliceDoc(state.selection.main.from, state.selection.main.to) })
  for (const key of ['Shift', 'Control', 'Shift']) { await page.keyboard.press(key); await page.waitForTimeout(50) }
  expect(await chosen()).toBe('dd')
  expect(await page.evaluate(() => getSelection()!.toString())).toBe('dd')
  await page.keyboard.type('neu')
  await expect.poll(() => now(page)).toContain('| cc | neu¦ |')
})

test('what is selected becomes a note of its own, also without a connection', async ({ page, server, browser }) => {
  await write(server, 'Ordner/Quelle.md', '# Kopf\noben\n## Tee: Grün\nText [[#Kopf]] und [[#Tee Grün]] [#a](#Kopf)\nmehr\n\nunten\n')
  await server.start()
  const line = await wire(page)
  await openAt(page, server, 'Quelle')
  await saved(page)
  await line.cut()
  const select = (from: string, to: string) => page.evaluate(([from, to]) => {
    const [view] = [...(window as any).vault.live.keys()]
    const doc = view.state.doc.toString()
    view.focus()
    view.dispatch({ selection: { anchor: doc.indexOf(from), head: doc.indexOf(to) + to.length } })
  }, [from, to])
  await select('## Tee', 'mehr')
  await page.keyboard.press('Control+Shift+x')
  await expect(page.locator('#name-input')).toHaveValue('Ordner/Tee Grün')
  // A name that is taken changes nothing.
  await page.locator('#name-input').fill('Ordner/Quelle')
  await page.locator('#name-ok').click()
  await expect(page.locator('#name-problem')).toContainText('gibt es schon')
  await expect(page.locator('#name-input')).toHaveValue('Ordner/Quelle')
  await page.locator('#name-input').fill('Ordner/Tee')
  await page.locator('#name-ok').click()
  await expect.poll(() => text(page, 'Quelle')).toBe('# Kopf\noben\n![[Tee]]\n\nunten\n')
  await expect.poll(() => text(page, 'Tee')).toBe('## Tee: Grün\nText [[Quelle#Kopf]] und [[#Tee Grün]] [#a](Quelle#Kopf)\nmehr\n')
  await select('oben', 'oben')
  await page.evaluate(() => { const [view] = [...(window as any).vault.live.keys()]; view.dispatch({ selection: { anchor: 8, head: 10 } }) })
  await page.keyboard.press('Control+Shift+x')
  await page.locator('#name-input').fill('Teil')
  await page.locator('#name-ok').click()
  await expect.poll(() => text(page, 'Quelle')).toBe('# Kopf\no[[Teil]]n\n![[Tee]]\n\nunten\n')
  await line.join()
  await saved(page)
  const other = await device(browser, server, 'Quelle')
  await has(other, 'Tee', 'mehr')
  await has(other, 'Quelle', '![[Tee]]')
  await other.context().close()
})

test('nothing happens without a selection or without a name', async ({ page, server }) => {
  await server.start()
  await openAt(page, server, 'Koffein')
  await start(page, 'Neu', '---\na: 1\n---\nText ¦')
  await page.keyboard.press('Control+Shift+x')
  await expect(page.locator('#toast')).toContainText('Markiere zuerst')
  await start(page, 'Neu 2', 'a\n‹\t- b\n\t- c›')
  await page.keyboard.press('Control+Shift+x')
  await page.locator('#name-close').click()
  await expect(page.locator('#name')).toBeHidden()
  expect(await now(page)).toBe('a\n‹\t- b\n\t- c›')
  await page.waitForTimeout(200)
  await editor(page).focus()
  await page.keyboard.press('Control+Shift+x')
  await page.locator('#name-input').fill('Punkte')
  await page.locator('#name-ok').click()
  await expect.poll(() => text(page, 'Punkte')).toBe('- b\n- c\n')
  await expect.poll(() => text(page, 'Neu 2')).toBe('a\n\t- [[Punkte]]')
})

test('the words are counted, also those that are selected', async ({ page, server }) => {
  await server.start()
  await openAt(page, server, 'Koffein')
  await start(page, 'Neu', '---\na: 1\n---\n‹Zwei Wörter›, z.B. **dies** 3,5')
  await expect(page.locator('#words')).toHaveText('2 von 5 Wörtern')
  await type(page, ' mehr')
  await expect(page.locator('#words')).toHaveText('6 Wörter')
})

test('a computer shows the buttons only if they are wanted, and remembers it', async ({ page, server }, { project }) => {
  test.skip(project.name === 'phone')
  await server.start()
  await openAt(page, server, 'Koffein')
  await editor(page).focus()
  await page.waitForTimeout(100)
  await expect(bar(page)).toBeHidden()
  await page.locator('#format-toggle').click()
  await expect(bar(page)).toBeVisible()
  await page.locator('#filter').focus()
  await expect(bar(page)).toBeHidden()
  await page.reload()
  await editor(page).focus()
  await expect(bar(page)).toBeVisible()
})

test('a phone has the buttons, also in the sheet of an embed, and they cover nothing', async ({ page, server }, { project }) => {
  page.setDefaultTimeout(4000)
  test.skip(project.name === 'desktop')
  await write(server, 'Innen.md', 'innen')
  await write(server, 'Seite.md', `![[Innen]]\n${'Zeile\n'.repeat(60)}Ende`)
  await server.start()
  await openAt(page, server, 'Seite')
  await expect(bar(page)).toBeHidden()
  await editor(page).focus()
  await page.keyboard.press('Control+End')
  await page.keyboard.type('\nneu')
  await expect(bar(page)).toBeVisible()
  const cursorAbove = () => page.evaluate(() => {
    const { bottom } = getSelection()!.getRangeAt(0).getBoundingClientRect()
    return bottom <= document.getElementById('format')!.getBoundingClientRect().top
  })
  await expect.poll(cursorAbove).toBe(true)
  await page.keyboard.type(' [[koff')
  await expect(list(page)).toBeVisible()
  const [a, b] = [await list(page).boundingBox(), await bar(page).boundingBox()]
  expect(a!.y + a!.height).toBeLessThanOrEqual(b!.y + 1)
  await labels(page).first().tap()
  await has(page, 'Seite', 'neu [[Koffein]]')
  // The page is still on its way to the cursor.
  await page.waitForTimeout(300)
  await reveal(page, '.embed.tap')
  await page.locator('.embed.tap').tap()
  await expect(bar(page)).toBeVisible()
  await expect.poll(cursorAbove).toBe(true)
  await press(page, 'Aufgabe')
  await has(page, 'Innen', '- [ ] innen')
  await press(page, 'Einfügen')
  await expect(list(page)).toBeVisible()
  await labels(page).filter({ hasText: 'Trennlinie' }).scrollIntoViewIfNeeded()
  await labels(page).filter({ hasText: 'Trennlinie' }).tap()
  await has(page, 'Innen', '- [ ] innen\n\n---\n')
  await page.keyboard.type('ab')
  await expect(list(page)).toHaveCount(0)
})

for (const line of ['#b #cd ef', 'a **b** #cd ef', 'a **b** **cd** ef', 'a #b *cd* `ef` ==gh== ~~ij~~ kl', '- [ ] **b** [[Koffein]] #cd e']) {
  test(`letters stay in their order: ${line}`, async ({ page, server }) => {
    await server.start()
    await openAt(page, server, 'Koffein')
    await create(page, 'Neu')
    // As fast as somebody types, not as fast as a computer.
    for (const c of line) { await page.keyboard.type(c); await page.waitForTimeout(40) }
    expect(await now(page)).toBe(`${line}¦`)
  })
}

test('suggestions work while a phone composes a word', async ({ page, server }, { project }) => {
  test.skip(project.name === 'desktop')
  await server.start()
  await openAt(page, server, 'Koffein')
  await start(page, 'Neu', '¦')
  const { compose, accept } = await keyboard(page)
  await page.keyboard.type('Zu [[')
  await compose('S', 'Sc', 'Sch', 'Schl', 'Schlaf', 'Schlafd')
  await expect(labels(page).first()).toHaveText('Schlafdruck')
  await page.waitForTimeout(120)
  await labels(page).first().tap()
  await expect.poll(() => text(page, 'Neu')).toBe('Zu [[Schlafdruck]]')
  await accept(' gut')
  await expect.poll(() => text(page, 'Neu')).toBe('Zu [[Schlafdruck]] gut')
  await compose('W', 'Wo', 'Wor', 'Wort')
  await press(page, 'Fett')
  await accept('!')
  await stored(page)
  expect(await text(page, 'Neu')).toMatch(/^Zu \[\[Schlafdruck\]\] gut\*\*Wort!?\*\*!?$|gut\*{0,2}Wort/)
})
