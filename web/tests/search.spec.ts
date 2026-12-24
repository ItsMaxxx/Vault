import { readFile } from 'node:fs/promises'
import { Page } from '@playwright/test'
import { fold } from '../src/fold'
import { propertyAliases, propertyTags, tagAt, tagName } from '../src/tags'
import { expect, test } from './fixture'
import { Example, found } from './found'
import { create, device, editor, openAt, reveal, saved, status, type, write, writeLargePage } from './page'

const field = (page: Page) => page.locator('#filter')
const titles = (page: Page) => page.locator('#entries a.note > span:first-child')
const places = (page: Page) => page.locator('#entries .source a:not(.note)')
const title = (page: Page) => page.locator('#title')
const tag = (page: Page, text: string) => page.locator('#editor .link.tag', { hasText: text }).first()

/** Types into the field above the list, on a phone after opening it. */
async function search(page: Page, what: string) {
  if (!await page.locator('#list').isVisible()) await page.locator('#menu').click()
  await field(page).fill(what)
}

test('tags follow the rules of Obsidian', ({}, { project }) => {
  test.skip(project.name === 'phone')
  const tags = (text: string) => tagAt(text, 0)
  expect(['#Tee', '#tee-grün_1/b, x', '#2024', '#1a', '# x', '#a.b', '#a#b', '#😀👩‍🔬', '#a)', '#/'].map(tags))
    .toEqual(['#Tee', '#tee-grün_1/b', undefined, '#1a', undefined, '#a', '#a', '#😀👩‍🔬', '#a', undefined])
  const yaml = (text: string) => propertyTags(text).map(t => text.slice(t.from, t.to))
  expect(yaml('tags: [a, "#b", \'c/d\', 12, x y]\n')).toEqual(['a', '#b', 'c/d'])
  expect(yaml('tags:\n  - a # warum\n  # nichts\n\n  - "b"\n- c\n  -\nmehr:\n  - d\n')).toEqual(['a', 'b', 'c'])
  expect(yaml('tag: a, b c\nTags: d\nthema: e\n')).toEqual(['a', 'b', 'c', 'd'])
  expect(yaml('tags: [a,\n  b,\n  c]\nx: [d]\n')).toEqual(['a', 'b', 'c'])
  expect(yaml('tags: [a\n')).toEqual(['a'])
  expect(propertyAliases('aliases:\n  - "Der \\"Tee\\", heiß"\n  - \'It\'\'s\'\n  - C#\nalias: x, y z\n')).toEqual(['Der "Tee", heiß', "It's", 'C#', 'x', 'y z'])
  expect(yaml('tags: null\n')).toEqual([])
  expect(['#a//b/', '/x', '#Tee/Grün'].map(tagName)).toEqual(['a/b', 'x', 'Tee/Grün'])
  expect(propertyAliases('aliases: >-\n  lang\n')).toEqual([])
})

test('texts are compared without case and accents, and the places stay right', ({}, { project }) => {
  test.skip(project.name === 'phone')
  const text = 'Straße 😀 u\u0308ber É „so“ İx Ende'
  const { text: folded, origin } = fold(text)
  expect(folded).toBe('strasse 😀 uber e "so" ix ende')
  const at = (word: string) => text.slice(origin(folded.indexOf(word)), origin(folded.indexOf(word) + word.length))
  expect(['strasse', '😀', 'uber', 'e "so"', 'ix', 'ende'].map(at)).toEqual(['Straße', '😀', 'u\u0308ber', 'É „so“', 'İx', 'Ende'])
})

test('notes are found by the same rules as on the server', async ({}, { project }) => {
  test.skip(project.name === 'phone')
  const groups: { notes: Example['notes']; queries: (ReturnType<typeof found> & { input: string })[] }[] = JSON.parse(await readFile('../crates/vault-md/tests/search.json', 'utf8'))
  for (const { notes, queries } of groups) for (const { input, ...expected } of queries) expect(found({ input, notes }), input).toEqual(expected)
})

test('the search finds words in names and texts and leads to the place', async ({ page, server }) => {
  await write(server, 'Start.md', 'nichts')
  await write(server, 'Ordner/Lang.md', `oben${'\n\nText'.repeat(80)}\n\n- Der **Grüne** Tee zieht [[Start|lange]] und grüne Blätter\n${'\n\nText'.repeat(80)}`)
  await write(server, 'Grünkohl.md', 'kein Getränk')
  await server.start()
  await openAt(page, server, 'Start')
  await search(page, 'GRUNE')
  await expect(titles(page)).toHaveText(['Lang'])
  await search(page, 'grun')
  // Without the dots also "Grundlagen".
  await expect(titles(page)).toHaveText(['Grünkohl', 'Koffein und Schlaf', 'Lang'])
  await search(page, 'grün')
  await expect(titles(page)).toHaveText(['Grünkohl', 'Lang'])
  await expect(places(page)).toHaveText(['Der Grüne Tee zieht lange und grüne Blätter'])
  await expect(places(page).locator('mark')).toHaveText(['Grün', 'grün'])
  await places(page).click()
  await expect(title(page)).toHaveText('LangOrdner')
  await expect(page.locator('.cm-line.found-line')).toBeInViewport()
  await expect(page.locator('#editor .found')).toHaveText(['Grün', 'grün'])
  await expect(page.locator('#editor .found')).toHaveCount(0, { timeout: 8000 })
  await page.goBack()
  await expect(title(page)).toHaveText('Start')
})

test('words can be excluded, kept together and combined', async ({ page, server }) => {
  await write(server, 'A.md', 'rot gelb blau')
  await write(server, 'B.md', 'gelb rot')
  await write(server, 'Farben/C.md', 'blau (rot)')
  await server.start()
  await openAt(page, server, 'Koffein')
  for (const [what, found] of Object.entries({
    'rot gelb': ['A', 'B'], '"rot gelb"': ['A'], '„rot gelb“': ['A'], 'rot -gelb': ['C'], '"gelb blau" OR (rot)': ['A', 'C'],
    'path:farben rot': ['C'], 'file:farben': [], '-rot path:farben': []
  })) {
    await search(page, what)
    await expect(titles(page), what).toHaveText(found)
  }
  await expect(page.locator('#entries')).toContainText('Nichts gefunden')
})

test('a place in a table is shown in its cell', async ({ page, server }) => {
  await write(server, 'Tabelle.md', `| a | b |\n|---|---|\n${Array.from({ length: 80 }, (_, i) => `| Zeile ${i} | Wert${i}x |`).join('\n')}\n`)
  await server.start()
  await openAt(page, server, 'Koffein')
  await search(page, 'wert61x')
  await places(page).click()
  await expect(page.locator('td.found')).toHaveText('Wert61x')
  await expect(page.locator('td.found')).toBeInViewport()
})

test('a tag leads to all notes with it, also from the YAML block and a table', async ({ page, server }) => {
  await write(server, 'Start.md', '---\ntags:\n  - Tee/Grün\n---\n# Kopf\n#Kaffee und #tee, `#code` [Text #innen](Koffein.md) https://a.invalid/#ziel\n\n| #Tabelle |\n|---|\n| x |\n')
  await write(server, 'Zwei.md', 'Mitten #TEE im Satz, nicht#dies')
  await server.start()
  await openAt(page, server, 'Start')
  await expect(page.locator('#editor .link.tag')).toHaveText(['Tee/Grün', '#Kaffee', '#tee', '#Tabelle'])
  await tag(page, '#tee').click()
  await expect(field(page)).toHaveValue('#tee')
  await expect(titles(page)).toHaveText(['Start', 'Zwei'])
  await titles(page).last().click()
  await expect(title(page)).toHaveText('Zwei')
  await page.goBack()
  await tag(page, 'Grün').click()
  await expect(titles(page)).toHaveText(['Start'])
  if (await page.locator('#list-close').isVisible()) await page.locator('#list-close').click()
  await tag(page, '#Tabelle').click()
  await expect(field(page)).toHaveValue('#Tabelle')
})

test('the list of tags counts notes and follows changes elsewhere', async ({ page, browser, server }) => {
  await write(server, 'A.md', '#Tee/Grün #Tee #tee')
  await write(server, 'B.md', '#tee/schwarz')
  await server.start()
  await openAt(page, server, 'A')
  if (!await page.locator('#list').isVisible()) await page.locator('#menu').click()
  await page.locator('#tags-open').click()
  const rows = page.locator('#entries .tag-row')
  await expect(rows).toHaveText(['#Anleitung3', '#Beispiel1', '#Beispiel/Kaffee1', '#Besprechung1', '#Tee2', '#Tee/Grün1', '#tee/schwarz1'])
  const other = await device(browser, server, 'Koffein')
  await type(other, ' #Tee')
  await expect(rows.nth(4)).toHaveText('#Tee3')
  await rows.nth(4).click()
  await expect(titles(page)).toHaveText(['A', 'B', 'Koffein'])
})

test('a window opened again at once stays, and the back button closes it once', async ({ page, server, isMobile }) => {
  test.skip(isMobile, 'has no keys for it')
  await server.start()
  await openAt(page, server, 'Adenosin')
  const press = (key: string, ctrlKey: boolean) => `document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: '${key}', ctrlKey: ${ctrlKey}, bubbles: true, cancelable: true }))`
  // All before the browser says that the first one is closed.
  await page.evaluate([press('o', true), press('Escape', false), press('o', true)].join(';'))
  await page.waitForTimeout(300)
  await expect(page.locator('#quick-input')).toBeFocused()
  expect(await page.evaluate(() => history.state)).toBe(1)
  await page.goBack()
  await expect(page.locator('#quick')).toBeHidden()
  await expect(title(page)).toHaveText('Adenosin')
})

test('everything is found without a connection, also what was just written', async ({ page, server }) => {
  await server.start()
  await openAt(page, server, 'Koffein')
  await saved(page)
  await server.stop()
  await expect(status(page)).toContainText('Keine Verbindung')
  await type(page, ' Zimtstern')
  await search(page, 'zimtstern')
  await expect(titles(page)).toHaveText(['Koffein'])
  await create(page, 'Neuer Fund')
  await type(page, 'Zimtstern #frisch')
  await search(page, 'zimtstern')
  await expect(titles(page)).toHaveText(['Koffein', 'Neuer Fund'])
})

test('a page is searched with everything embedded in it, and each place is shown there', async ({ page, server }) => {
  await writeLargePage(server)
  await write(server, 'Bausteine/Baustein 60.md', `Anfang\n${'\nText\n'.repeat(40)}\n![[Innen#Mitte]]\n`)
  await write(server, 'Innen.md', `Nadel davor\n\n## Mitte\n${'Text\n\n'.repeat(30)}Nadel darin\n\n## Danach\nNadel danach`)
  await write(server, 'Woanders.md', 'Nadel')
  await server.start()
  await openAt(page, server, 'Großtest (78 Embeds)')
  await saved(page)
  if (await page.locator('#menu').isVisible()) {
    await page.locator('#menu').click()
    await field(page).fill('nadel')
    await page.locator('#only').check()
  } else {
    await page.keyboard.press('Control+f')
    await expect(field(page)).toBeFocused()
    await page.keyboard.type('nadel')
  }
  await expect(titles(page)).toHaveText(['Innen'])
  await expect(places(page)).toHaveText(['Nadel darin'])
  await places(page).click()
  await expect(page.locator('.cm-line.found-line')).toHaveText('Nadel darin')
  await expect(page.locator('.cm-line.found-line')).toBeInViewport()
  await expect(title(page)).toHaveText('Großtest (78 Embeds)')
})

test('a search in a page ends with it, the last one is offered again', async ({ page, server }) => {
  await server.start()
  await openAt(page, server, 'Koffein')
  await search(page, 'schlaf')
  await titles(page).filter({ hasText: /^Schlafdruck$/ }).click()
  await expect(title(page)).toHaveText('Schlafdruck')
  await search(page, '')
  const again = page.locator('#entries > button', { hasText: 'Letzte Suche: schlaf' })
  await again.click()
  await expect(field(page)).toHaveValue('schlaf')
  await page.locator('#only').check()
  await expect(titles(page).first()).toHaveText('Schlafdruck')
  if (await page.locator('#list-close').isVisible()) await page.locator('#list-close').click()
  await page.goBack()
  await expect(title(page)).toHaveText('Koffein')
  await expect(field(page)).toHaveValue('')
})

test('a few letters open a note, by its name or another one', async ({ page, server, isMobile }) => {
  await write(server, 'Ordner/Tee.md', '---\naliases: [Heißgetränk]\n---\nx')
  await server.start()
  await openAt(page, server, 'Adenosin')
  const options = page.locator('#quick-list [role=option]')
  const open = async () => { await (isMobile ? page.locator('#quick-open').click() : page.keyboard.press('Control+o')); await expect(page.locator('#quick-input')).toBeFocused() }
  await open()
  await page.keyboard.type('kfs')
  await expect(options.first()).toHaveText('Koffein und Schlaf')
  await page.keyboard.press('Enter')
  await expect(title(page)).toHaveText('Koffein und Schlaf')
  await open()
  // The last ones come first, without the open one.
  await expect(options).toHaveText(['Adenosin'])
  await page.keyboard.type('heissg')
  await expect(options.first()).toHaveText('TeeOrdner · auch: Heißgetränk')
  await options.first().click()
  await expect(title(page)).toHaveText('TeeOrdner')
  await open()
  await page.keyboard.type('schlaf')
  await expect(options.first()).toHaveText('Schlafdruck')
  await page.keyboard.press('ArrowDown')
  await expect(options.nth(1)).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Enter')
  await expect(title(page)).toHaveText('Koffein und Schlaf')
  await page.goBack()
  await expect(title(page)).toHaveText('TeeOrdner')
})

test('the quick opener makes a new note, searches all texts and shows attachments', async ({ page, server }) => {
  await server.start()
  await openAt(page, server, 'Adenosin')
  const options = page.locator('#quick-list [role=option]')
  await page.locator('#quick-open').click()
  await page.keyboard.type('Ordner/Ganz neu')
  await options.filter({ hasText: 'neu anlegen' }).click()
  await expect(title(page)).toHaveText('Ganz neuOrdner')
  await expect(editor(page)).toBeFocused()
  await page.locator('#quick-open').click()
  await page.keyboard.type('Koffein')
  await expect(options.filter({ hasText: 'neu anlegen' })).toHaveCount(0)
  await options.filter({ hasText: 'in allen Texten' }).click()
  await expect(page.locator('#list')).toBeVisible()
  await expect(field(page)).toHaveValue('Koffein')
  await expect(titles(page).first()).toHaveText('Koffein')
  if (await page.locator('#list-close').isVisible()) await page.locator('#list-close').click()
  await page.locator('#quick-open').click()
  await page.keyboard.type('koffein im blut')
  await options.first().click()
  await expect(page.locator('#viewer-title')).toHaveText('Koffein im Blut.png')
  await page.goBack()
  await expect(page.locator('#viewer')).toBeHidden()
  await expect(title(page)).toHaveText('Ganz neuOrdner')
})

test('names and texts never become HTML in the list', async ({ page, server }) => {
  await write(server, "x' & y.md", '<img src=x onerror=alert(1)> Fund <b>fett</b>')
  await server.start()
  await openAt(page, server, 'Koffein')
  await search(page, 'fund')
  await expect(places(page)).toHaveCount(1)
  await expect(page.locator('#entries img, #entries b')).toHaveCount(0)
  await search(page, '<img')
  await expect(titles(page)).toHaveText(["x' & y"])
})

test('a tag right behind a table bar or a quote mark counts as well', async ({ page, server }) => {
  await write(server, 'Eng.md', '|a|b|\n|-|-|\n|#Kompakt|x|\n\n>#Zitat eins')
  await server.start()
  await openAt(page, server, 'Eng')
  await expect(page.locator('#editor .link.tag')).toHaveText(['#Kompakt', '#Zitat'])
  await tag(page, '#Kompakt').click()
  await expect(titles(page)).toHaveText(['Eng'])
})

test('lines below a mark at the top become a list again when it is gone', async ({ page, server }) => {
  await write(server, 'Offen.md', '---\n- Brot #laden\n- **Milch** #laden\n\nText')
  await server.start()
  await openAt(page, server, 'Offen')
  await expect(page.locator('#editor .link.tag')).toHaveCount(0)
  await page.evaluate(() => { const [view] = (window as any).vault.live.keys(); view.dispatch({ changes: { from: 0, to: 4 } }) })
  await expect(page.locator('#editor .link.tag')).toHaveCount(2)
  await expect(editor(page)).not.toContainText('**')
})

test('what was found is marked in every kind of text, and only the last place in a table', async ({ page, server }) => {
  await write(server, 'Arten.md', 'Ein `codewort` und ==markiert== und #Schildchen\n\n| Kopfzelle | b |\n|---|---|\n| Wertzelle | x |\n')
  await server.start()
  await openAt(page, server, 'Arten')
  const colour = (selector: string) => page.locator(selector).evaluate(e => getComputedStyle(e).backgroundColor)
  const yellow = 'rgb(255, 223, 126)'
  for (const [word, where] of [['codewort', '.found .code'], ['markiert', '.found .marked'], ['#Schildchen', '.found .tag'], ['kopfzelle', 'th.found'], ['wertzelle', 'td.found']]) {
    await search(page, word)
    await places(page).click()
    await expect(page.locator(`#editor ${where}`), word).toHaveCount(1)
    expect(await colour(`#editor ${where}`), word).toBe(yellow)
  }
  await expect(page.locator('th.found')).toHaveCount(0)
})

test('a lone accent does not stop the page', async ({ page, server }) => {
  await server.start()
  await openAt(page, server, 'Koffein')
  await search(page, 'koffein')
  await page.locator('#only').check()
  await field(page).fill('\u0308')
  await expect(page.locator('#entries')).toContainText('Nichts gefunden')
})

test('the chosen entry of the quick opener stays in sight and follows changes elsewhere', async ({ page, browser, server, isMobile }) => {
  for (let i = 0; i < 40; i++) await write(server, `Eintrag ${i}.md`, 'x')
  await server.start()
  await openAt(page, server, 'Koffein')
  await page.locator('#quick-open').click()
  await page.keyboard.type('eintrag')
  const chosen = page.locator('#quick-list [aria-selected=true]')
  const seen = () => chosen.evaluate(e => { const { left, top, height } = e.getBoundingClientRect(); return e.contains(document.elementFromPoint(left + 20, top + height / 2)) })
  for (const key of ['ArrowDown', 'ArrowUp']) for (let i = 0; i < 25; i++) { await page.keyboard.press(key); expect(await seen(), `${key} ${i}`).toBe(true) }
  if (isMobile) return
  await page.locator('#quick-input').fill('ganz neu')
  const other = await device(browser, server)
  await create(other, 'Ganz neu')
  await expect(page.locator('#quick-list [role=option]').first()).toHaveText('Ganz neu')
})
