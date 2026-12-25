import { Browser, Page } from '@playwright/test'
import { cp, mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, Server, test } from './fixture'
import type { Example } from './found'
import { choose, settled, shrink } from './lean'
import { makeVault } from './load/make-vault.mjs'
import { saved } from './page'

// A device with only some of the notes finds the same as one with all of them, in the same order. Rules: docs/speichern-und-abgleich.md, "Suchen".

/** All that is found: on the device with all notes, by itself; on the other one, what the server says. */
const everything = (page: Page, input: string) => page.evaluate(async input => {
  const v = (window as any).vault
  if (!v.sync.lean) { const all = v.search(v.parse(input)); return { total: all.length, best: all.slice(0, 1000).map((f: any) => `${f.note.id} ${f.score}`) } }
  const { total, found } = await (await fetch(`/api/v1/vaults/${v.sync.vault}/search?limit=1000&q=${encodeURIComponent(input)}`)).json()
  return { total, best: found.map((f: any) => `${f.id} ${f.score}`) }
}, input)
/** What the list shows, at its beginning and at its end. */
async function list(page: Page, input: string, more = false) {
  if (!await page.locator('#list').isVisible()) await page.locator('#menu').click()
  await page.locator('#filter').fill(input)
  const entries = page.locator('#entries')
  await expect(entries).not.toContainText('Der Server')
  if (more) await entries.getByRole('button', { name: 'Mehr anzeigen' }).click()
  // The server is asked for more of them.
  await expect(entries).not.toContainText('Der Server')
  const at = async (end: boolean) => {
    await entries.evaluate((e, end) => { e.scrollTop = end ? e.scrollHeight : 0 }, end)
    await page.waitForTimeout(end ? 100 : 0)
    return entries.innerText()
  }
  return [await at(false), await at(true)]
}
async function open(browser: Browser, server: Server) {
  const page = await (await browser.newContext()).newPage()
  await page.goto(server.url)
  await saved(page)
  await settled(page)
  return page
}
/** `secret`: nothing of the notes may be printed. */
async function compare(whole: Page, lean: Page, queries: string[], secret = false) {
  let found = 0
  for (const [i, input] of queries.entries()) {
    const about = secret ? `query ${i}` : input
    const [all, far] = [await everything(whole, input), await everything(lean, input)]
    found += all.total
    if (secret) { expect(far.total, about).toBe(all.total); expect(far.best.join() === all.best.join(), about).toBe(true) } else expect(far, about).toEqual(all)
    const more = all.total > 60
    const should = await list(whole, input, more)
    if (secret) await expect.poll(async () => (await list(lean, input, more)).join() === should.join(), { message: about }).toBe(true)
    else await expect.poll(() => list(lean, input, more), { message: about }).toEqual(should)
  }
  return found
}

test('the examples that everybody has agreed on', async ({ page, browser, server }, { project }) => {
  test.skip(project.name === 'phone')
  test.setTimeout(240_000)
  const groups: { notes: Example['notes']; queries: { input: string }[] }[] = JSON.parse(await readFile('../crates/vault-md/tests/search.json', 'utf8'))
  await rm(server.notes, { recursive: true })
  await mkdir(server.notes)
  await server.start()
  const whole = await open(browser, server)
  await page.goto(server.url)
  await saved(page)
  await choose(page, 'lean')
  for (const { notes, queries } of groups) {
    const ids = await whole.evaluate(notes => notes.map(({ path, text }) => {
      const v = (window as any).vault, note = v.create(path)
      v.textOf(note).insert(0, text)
      return note.id as string
    }), notes)
    await saved(whole)
    await expect.poll(() => page.evaluate(() => (window as any).vault.notes.size)).toBe(notes.length)
    // The server gives some of them another name, and that may take a moment.
    await expect(async () => {
      await settled(page)
      await shrink(page)
      expect(await page.evaluate(() => [...(window as any).vault.known.keys()].map((n: any) => n.path).sort())).toEqual(await whole.evaluate(() => [...(window as any).vault.known.keys()].map((n: any) => n.path).sort()))
      await compare(whole, page, queries.slice(0, 1).map(q => q.input))
    }).toPass({ timeout: 20_000 })
    expect(await compare(whole, page, queries.map(q => q.input))).toBeGreaterThan(0)
    await whole.evaluate(ids => Promise.all(ids.map(id => (window as any).vault.request('delete', id))), ids)
    for (const p of [whole, page]) await expect.poll(() => p.evaluate(() => (window as any).vault.notes.size)).toBe(0)
  }
})

const QUERIES = ['und', 'Lavendelöl', 'lavendelol', 'Quittenbrot', 'gibtesnicht', 'garten übersicht', 'schließt müßige', '"zeigt heute"', '#thema/küche', 'path:wissen garten', '-und', 'garten -und',
  'Zimtstern OR Quittenbrot', 'file:tee', 'tag:projekt -garten', 'g', 'ß', '2025-1', 'überblick "siehe"', '[[', 'müßig #herbst']
/** Words of real notes, never printed. */
async function wordsOf(folder: string) {
  const words = new Map<string, number>()
  for (const name of await readdir(folder, { recursive: true })) {
    if (!name.endsWith('.md')) continue
    for (const word of (await readFile(join(folder, name), 'utf8')).match(/[\p{L}\p{N}]{2,20}/gu) ?? []) words.set(word, (words.get(word) ?? 0) + 1)
  }
  const all = [...words].sort((a, b) => b[1] - a[1]).map(([word]) => word)
  const some = Array.from({ length: 60 }, (_, i) => all[Math.floor(all.length ** (i / 60))])
  return [...some, ...some.slice(1).map((word, i) => `${some[i]} ${word}`).slice(0, 20), ...some.slice(0, 10).map(word => `-${word}`), ...some.slice(20, 30).map((word, i) => `"${word}" OR ${some[i]}`)]
}

for (const real of [false, true]) {
  // VAULT_TESTDATA is a folder with real notes. It is only copied. Everything printed is a number.
  const source = process.env.VAULT_TESTDATA
  test(real ? 'real notes' : 'a vault of invented notes', async ({ page, browser, server }) => {
    test.skip(real && !source, 'VAULT_TESTDATA is not set')
    test.setTimeout(400_000)
    await rm(server.notes, { recursive: true })
    if (real) await cp(source!, server.notes, { recursive: true })
    else await makeVault(server.notes, 1200)
    await server.start()
    const whole = await open(browser, server)
    await page.goto(server.url)
    await saved(page)
    await choose(page, 'lean')
    await expect.poll(() => page.evaluate(async () => {
      const { indexed, notes } = await (await fetch(`/api/v1/vaults/${(window as any).vault.sync.vault}/search?limit=1&q=x`)).json()
      return notes - indexed
    }), { timeout: 200_000 }).toBe(0)
    await settled(page)
    // Some notes are searched here, and all others on the server.
    await shrink(page, 40)
    const queries = real ? await wordsOf(server.notes) : QUERIES
    const found = await compare(whole, page, queries, real)
    expect(found).toBeGreaterThan(1000)
    if (real) console.log(`${await page.evaluate(() => (window as any).vault.notes.size)} notes, ${queries.length} queries, ${found} notes found, all the same`)
  })
}
