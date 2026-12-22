import { Page } from '@playwright/test'
import { expect, test } from './fixture'
import { editor, openAt, saved, text, write } from './page'

// The keyboard of a phone: words grow letter by letter while the note changes elsewhere. Every character exists once,
// so a lost, doubled or misplaced one is noticed.
test.skip(({ isMobile }) => !isMobile, 'phone only')
const pause = (ms: number) => new Promise(ok => setTimeout(ok, ms))

function random(seed: number) {
  return (n: number) => {
    seed = seed + 0x6d2b79f5 | 0
    let x = Math.imul(seed ^ seed >>> 15, 1 | seed)
    x = x + Math.imul(x ^ x >>> 7, 61 | x) ^ x
    return ((x ^ x >>> 14) >>> 0) % n
  }
}
const STEPS = Number(process.env.NACH_STEPS ?? 60)

for (const shown of ['page', 'section'] as const) for (const where of ['other lines', 'same line'] as const) {
  test(`T1 words composed in the ${shown} while others change ${where}`, async ({ page, browser, server }, { repeatEachIndex }) => {
    test.setTimeout(120_000)
    const r = random(repeatEachIndex + 77)
    let next = 0
    const unique = () => { const n = next++; return String.fromCodePoint(n % 4 ? 0x4e00 + n : process.env.NACH_EMOJI ? 0x1f300 + n % 700 : 0x20000 + n) }
    const row = () => Array.from({ length: 8 }, unique).join('')
    const part = [row(), row(), row()]
    const whole = [row(), row(), '## Teil', ...part, '## Danach', row(), row()]
    await write(server, 'Eins.md', whole.join('\n'))
    await write(server, 'Huelle.md', '![[Eins#Teil]]\n')
    await server.start()
    await openAt(page, server, shown === 'page' ? 'Eins' : 'Huelle')
    await saved(page)
    if (shown === 'section') { await page.selectOption('#mode', 'sheet'); await page.locator('.embed.tap .cm-line').first().click(); await expect(page.locator('#sheet')).toBeVisible() }
    const other = await (await browser.newContext()).newPage()
    await openAt(other, server, 'Eins')
    await saved(other)
    const cdp = await page.context().newCDPSession(page)
    const compose = (t: string) => cdp.send('Input.imeSetComposition', { text: t, selectionStart: t.length, selectionEnd: t.length })
    await page.evaluate(shown => { (window as any).view = [...(window as any).vault.live.keys()].find((v: any) => Boolean(v.dom.closest('#sheet')) === (shown === 'section') && !v.dom.closest('.embed')) }, shown)

    // The model is the text itself, kept as a list of lines, each with a name that survives changes above it.
    const log: string[] = []
    const problems: string[] = []
    const here = () => page.evaluate(() => (window as any).view.state.doc.toString() as string)
    /** Another device changes a line, or the line `mine` in which the word is being typed. */
    const remote = async (mine: string) => {
      const what = unique() + unique()
      const same = where === 'same line'
      const place = r(3)
      await other.evaluate(([mine, what, same, place, pick]) => {
        const t = (window as any).vault.getNote('Eins')
        const lines = t.toString().split('\n') as string[]
        const own = lines.findIndex(l => l.includes(mine as string))
        const free = lines.map((_, i) => i).filter(i => same ? i === own : i !== own && !lines[i].startsWith('#'))
        const n = free[(pick as number) % free.length]
        const from = lines.slice(0, n).reduce((s, l) => s + l.length + 1, 0)
        t.insert(from + (place === 0 ? 0 : lines[n].length), place === 2 && !same ? `\n${what}` : what)
      }, [mine, what, same, place, r(100)] as const)
      await expect.poll(async () => (await here()).includes(what), { timeout: 5000 }).toBe(true)
      added.push(what)
      return what
    }
    const added: string[] = []

    for (let i = 0; i < STEPS && problems.length < 3; i++) {
      // Everything has arrived everywhere before the next step, so the expected text is known.
      await expect.poll(() => text(other, 'Eins'), { timeout: 5000 }).toBe(await text(page, 'Eins'))
      const before = await here()
      const lines = before.split('\n')
      const from = shown === 'page' ? 0 : lines.indexOf('## Teil'), to = shown === 'page' ? lines.length : lines.indexOf('## Danach')
      const usable = lines.map((_, n) => n).filter(n => n >= from && n < to && lines[n] && !lines[n].startsWith('#'))
      const n = usable[r(usable.length)]
      const chars = [...lines[n]]
      const at = [0, r(chars.length + 1), chars.length][r(3)]
      const cut = r(4) === 0 ? Math.min(chars.length - at, 1 + r(3)) : 0
      const start = lines.slice(0, n).reduce((s, l) => s + l.length + 1, 0) + chars.slice(0, at).join('').length
      const end = start + chars.slice(at, at + cut).join('').length
      await page.evaluate(([a, b]) => { const v = (window as any).view; v.focus(); v.dispatch({ selection: { anchor: a, head: b } }) }, [start, end])
      await pause(30)
      if (process.env.NACH_LOG) console.log(i, `line ${n} at ${at} of ${chars.length}, cut ${cut}`, await page.evaluate(() => {
        const v = (window as any).view, s = getSelection()!
        return JSON.stringify({ composing: v.composing, started: v.compositionStarted, state: v.state.selection.main.head, dom: v.contentDOM.contains(s.focusNode) ? v.posAtDOM(s.focusNode, s.focusOffset) : 'outside', focus: v.hasFocus })
      }))
      const mine = chars.filter((_, k) => k < at || k >= at + cut)[0]
      const kind = r(8)
      let expected = ''
      let done = ''
      if (kind === 0 && mine) {
        await page.keyboard.press('Enter')
        await pause(150)
        done = 'Enter'
        expected = `${before.slice(0, start)}\n${before.slice(end)}`
      } else if (kind === 1 && at > 0) {
        await page.keyboard.press('Backspace')
        await pause(100)
        done = 'Backspace'
        const gone = cut ? 0 : chars[at - 1].length
        expected = before.slice(0, start - gone) + before.slice(end)
      } else if (mine) {
        const word = Array.from({ length: 2 + r(4) }, unique)
        const when = r(3) ? 1 + r(word.length) : 0
        let came = ''
        for (let k = 1; k <= word.length; k++) {
          await compose(word.slice(0, k).join(''))
          await pause(r(2) * 30)
          if (k === when) { came = await remote(mine); await pause(r(2) * 40) }
        }
        await cdp.send('Input.insertText', { text: word.join('') })
        await pause(80)
        done = `word ${word.join('')}${came ? `, ${came} came after ${when}` : ''}`
        expected = before.slice(0, start) + word.join('') + before.slice(end)
        if (came) {
          // Without what came, the text must be the one expected. A line that came alone takes its line break along.
          const now = (await here())
          const alone = now.replace(`\n${came}\n`, '\n').replace(new RegExp(`\n${came}$`), '').replace(came, '')
          if (now.split(came).length !== 2) problems.push(`${i}: ${came} is there ${now.split(came).length - 1} times`)
          if (alone !== expected && now.replace(came, '') !== expected) problems.push(`${i} line ${n} at ${at} of ${chars.length}, ${cut} selected, ${done}\n   had ${JSON.stringify(lines[n])}\n   now ${JSON.stringify(alone.split('\n').filter((l, k) => l !== expected.split('\n')[k]))}\n   not ${JSON.stringify(expected.split('\n').filter((l, k) => l !== alone.split('\n')[k]))}`)
          log.push(done)
          expected = ''
        }
      }
      if (expected && done) {
        const now = await here()
        if (now !== expected) problems.push(`${i} line ${n} at ${at} of ${chars.length}, ${cut} selected, ${done}\n   had ${JSON.stringify(lines[n])}\n   now ${JSON.stringify(now.split('\n').filter((l, k) => l !== expected.split('\n')[k]))}\n   not ${JSON.stringify(expected.split('\n').filter((l, k) => l !== now.split('\n')[k]))}`)
        // Undo brings the text back.
        if (r(3) === 0) {
          await pause(600)
          await page.keyboard.press('Control+z')
          await pause(80)
          const back = await here()
          if (back !== before && back !== now) log.push(`undo after ${done}: ${back.length - before.length}`)
          if (back === now) problems.push(`${i} undo did nothing after ${done}`)
        }
      }
      // What is on the screen is what is in the note.
      const shownText = await page.evaluate(() => [...(window as any).view.contentDOM.querySelectorAll(':scope > .cm-line')].map((l: any) => l.textContent as string))
      const doc = (await here()).split('\n')
      if (shownText.some(l => !doc.includes(l))) problems.push(`${i} the screen shows ${JSON.stringify(shownText.filter(l => !doc.includes(l)))} after ${done}`)
    }
    console.log(`T1 ${shown}, ${where} ${repeatEachIndex}: ${added.length} changes from elsewhere, ${problems.length} problems\n${problems.join('\n')}`)
    const { breaches } = await page.evaluate(() => (window as any).vault.guard)
    expect({ problems, breaches }).toEqual({ problems: [], breaches: 0 })
  })
}

// Enter as the keyboards of phones send it, with and without a selection.
for (const [name, from, to] of [['the end of a line', 4, 6], ['the middle of a line', 2, 4], ['a whole line', 0, 6], ['nothing, at the end', 6, 6], ['nothing, in the middle', 3, 3], ['parts of two lines', 4, 9], ['the last line', 14, 20], ['the end of the note', 17, 20]] as const) {
  test(`T2 the enter key replaces ${name} by one line break`, async ({ page, server }) => {
    const before = 'abcdef\nghijkl\nmnopqr'
    await write(server, 'Eins.md', before)
    await server.start()
    await openAt(page, server, 'Eins')
    await saved(page)
    const got: string[] = []
    for (let i = 0; i < 5; i++) {
      await page.evaluate(before => { const t = (window as any).vault.getNote('Eins'); t.delete(0, t.length); t.insert(0, before) }, before)
      await editor(page).focus()
      await page.evaluate(([a, b]) => { const [[v]] = [...(window as any).vault.live]; v.dispatch({ selection: { anchor: a, head: b } }) }, [from, to])
      await pause(100)
      await page.keyboard.press('Enter')
      await pause(300)
      got.push((await text(page, 'Eins'))!)
    }
    const want = `${before.slice(0, from)}\n${before.slice(to)}`
    console.log(`T2 ${name}: wrong in ${got.filter(g => g !== want).length} of 5`, JSON.stringify(got.find(g => g !== want) ?? want))
    expect(got).toEqual(Array(5).fill(want))
  })
}

// A word that is being composed, and somebody else writes in the same line at that moment.
const LINE = 'Anfang Mitte Ende'
for (const [name, caret, at] of [
  ['word at the end, change at the start', 17, 0], ['word at the end, change in the middle', 17, 7], ['word at the end, change right behind it', 17, -1],
  ['word at the start, change at the end', 0, 17], ['word at the start, change right before it', 0, 0], ['word in the middle, change at the start', 12, 0], ['word in the middle, change at the end', 12, 17]
] as const) test(`T3 a word stays whole while the same line changes: ${name}`, async ({ page, browser, server }) => {
  await write(server, 'Eins.md', `Oben\n${LINE}\nUnten`)
  await server.start()
  await openAt(page, server, 'Eins')
  await saved(page)
  const other = await (await browser.newContext()).newPage()
  await openAt(other, server, 'Eins')
  const cdp = await page.context().newCDPSession(page)
  const got: string[] = []
  for (let i = 0; i < 5; i++) {
    await page.evaluate(line => { const t = (window as any).vault.getNote('Eins'); t.delete(0, t.length); t.insert(0, `Oben\n${line}\nUnten`) }, LINE)
    await editor(page).focus()
    await page.evaluate(a => { const [[v]] = [...(window as any).vault.live]; v.dispatch({ selection: { anchor: a } }) }, 5 + caret)
    await expect.poll(() => text(other, 'Eins')).toBe(`Oben\n${LINE}\nUnten`)
    const word = 'xyzvw'
    for (let k = 1; k <= 5; k++) {
      await cdp.send('Input.imeSetComposition', { text: word.slice(0, k), selectionStart: k, selectionEnd: k })
      await pause(30)
      if (k === 3) {
        const where = at < 0 ? 5 + caret + 3 : 5 + at + (at > caret || at === 17 && caret < 17 ? 3 : 0)
        await expect.poll(() => text(other, 'Eins')).toContain('xyz')
        await other.evaluate(p => (window as any).vault.getNote('Eins').insert(p, 'QQ'), where)
        await expect.poll(() => text(page, 'Eins')).toContain('QQ')
        await pause(60)
      }
    }
    await cdp.send('Input.insertText', { text: word })
    await pause(100)
    got.push((await text(page, 'Eins'))!.split('\n')[1])
  }
  const wrong = got.filter(g => g.replace('QQ', '') !== LINE.slice(0, caret) + 'xyzvw' + LINE.slice(caret))
  console.log(`T3 ${name}: wrong in ${wrong.length} of 5`, wrong[0] ?? got[0])
  expect(wrong).toEqual([])
})

// The last letters of a word and the keys right after them, as fast as a thumb is.
for (const [name, accept] of [['the keyboard ends the word first', true], ['the word is still open', false]] as const) for (const caret of [0, 8, 17]) {
  test(`T4 enter and backspace right after a word, ${name}, at ${caret}`, async ({ page, server }) => {
    const all = `Oben\n${LINE}\nUnten`
    await write(server, 'Eins.md', all)
    await server.start()
    await openAt(page, server, 'Eins')
    await saved(page)
    const cdp = await page.context().newCDPSession(page)
    const wrong: string[] = []
    for (const wait of [0, 20, 60, 200]) for (const key of ['Enter', 'Backspace'] as const) {
      await page.evaluate(all => { const t = (window as any).vault.getNote('Eins'); t.delete(0, t.length); t.insert(0, all) }, all)
      await editor(page).focus()
      await page.evaluate(a => { const [[v]] = [...(window as any).vault.live]; v.dispatch({ selection: { anchor: a } }) }, 5 + caret)
      await pause(50)
      for (const t of ['H', 'Ha', 'Hau', 'Haus']) { await cdp.send('Input.imeSetComposition', { text: t, selectionStart: t.length, selectionEnd: t.length }); await pause(20) }
      if (accept) await cdp.send('Input.insertText', { text: 'Haus' })
      await pause(wait)
      await page.keyboard.press(key)
      await pause(300)
      const want = `Oben\n${LINE.slice(0, caret)}${key === 'Enter' ? 'Haus\n' : 'Hau'}${LINE.slice(caret)}\nUnten`
      const got = (await text(page, 'Eins'))!
      if (got !== want) wrong.push(`${key} after ${wait} ms: ${JSON.stringify(got)}`)
    }
    console.log(`T4 ${name}, at ${caret}: wrong ${wrong.length} of 8`, wrong.join(' | '))
    expect(wrong).toEqual([])
  })
}
