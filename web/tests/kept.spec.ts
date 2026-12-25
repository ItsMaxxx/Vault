import { Page } from '@playwright/test'
import { readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, Server, test } from './fixture'
import { openAt, saved, wire, write } from './page'

// What the page keeps up to date about all notes must always be the same as if it was counted anew.
test.skip(({ isMobile }) => isMobile)

/** Compares everything with a plain calculation over all notes. Returns what is different. */
function compare(whole: boolean): string[] {
  const v = (window as any).vault
  const all: any[] = [...v.notes.values()], wrong: string[] = []
  const same = (what: string, is: unknown, should: unknown) => {
    const [a, b] = [JSON.stringify(is), JSON.stringify(should)]
    if (a !== b) wrong.push(`${what}: ${a?.slice(0, 300)} instead of ${b?.slice(0, 300)}`)
  }
  const key = (s: string) => s.normalize('NFC').toLowerCase()
  const isNote = (s: string) => /\.(md|base)$/i.test(s)
  const pathOf = (s: string) => isNote(s) ? s : `${s}.md`
  const stem = (s: string) => s.replace(/\.md$/i, '')
  const base = (s: string) => stem(s.split('/').pop()!)
  const byKey = (a: any, b: any) => key(a.path).length - key(b.path).length || (key(a.path) < key(b.path) ? -1 : key(a.path) > key(b.path) ? 1 : 0)
  const find = (target: string) => all.filter(n => `/${key(n.path)}`.endsWith(`/${key(pathOf(target.trim()))}`)).sort(byKey)[0]
  const alphabet = new Intl.Collator('de', { numeric: true })

  const targets = new Set(['Eins', 'eins', 'a/Eins', 'A/EINS', 'b/a/Eins', 'Grün', 'Gru\u0308n', 'Note 2', 'Note 10', 'Liste.base', 'Liste', 'gibt es nicht', ' Eins ', ...all.map(n => n.path)])
  for (const target of targets) {
    same(`findNote ${target}`, v.findNote(target)?.id, find(target)?.id)
    same(`noteAt ${target}`, v.noteAt(target)?.id, all.filter(n => key(n.path) === key(target)).sort(byKey)[0]?.id)
  }
  for (const note of all) {
    const parts = stem(note.path).split('/')
    const short = parts.map((_, i) => parts.slice(-i - 1).join('/')).find((s, i) => i === parts.length - 1 || find(s) === note)
    same(`linkToNote ${note.path}`, v.linkToNote(note), short)
  }
  same('allNotes', v.allNotes().map((n: any) => n.path), all.toSorted((a, b) => alphabet.compare(base(a.path), base(b.path)) || alphabet.compare(a.path, b.path)).map(n => n.path))
  const flags = { isNew: (n: any) => n.isNew, unloaded: (n: any) => !n.loaded, incomplete: (n: any) => !n.complete && !n.isNew, refused: (n: any) => n.refused, storing: (n: any) => n.storing > 0, unstored: (n: any) => n.unstored }
  for (const [name, fits] of Object.entries(flags)) same(`undone ${name}`, [...v.undone[name]].map(n => n.path).sort(), all.filter(fits).map(n => n.path).sort())
  same('known', [...v.known.keys()].filter(n => v.notes.get(n.id) !== n).map(n => n.path), [])

  // What is known of the texts, even while some have changed since.
  const known: [any, any][] = [...v.known]
  const tags = new Map<string, { names: Record<string, number>; notes: Set<unknown> }>()
  for (const [note, { tags: own }] of known) for (const { name } of own) {
    const parts = name.split('/')
    for (let i = 1; i <= parts.length; i++) {
      const part = parts.slice(0, i).join('/'), tag = tags.get(key(part)) ?? { names: {}, notes: new Set() }
      tags.set(key(part), tag)
      tag.names[part] = (tag.names[part] ?? 0) + 1
      tag.notes.add(note)
    }
  }
  const usual = (names: Record<string, number>) => Object.entries(names).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0][0]
  const list = v.allTags()
  same('allTags', list.map((t: any) => [t.key, t.name, t.count]).sort(), [...tags].map(([k, t]) => [k, usual(t.names), t.notes.size]).sort())
  const steps = (a: string, b: string) => { const [x, y] = [a.split('/'), b.split('/')]; for (let i = 0; i < Math.min(x.length, y.length); i++) { const way = alphabet.compare(x[i], y[i]); if (way) return way } return x.length - y.length }
  for (let i = 1; i < list.length; i++) if (steps(list[i - 1].key, list[i].key) > 0) wrong.push(`order of tags: ${list[i - 1].key}, ${list[i].key}`)
  for (const note of all) same(`linksTo ${note.path}`, v.linksTo(note).map((l: any) => [l.from.path, l.places.map((p: any) => p.name)]),
    known.filter(([from]) => from !== note).map(([from, { links }]) => [from.path, links.filter((l: any) => l.name && find(l.name) === note).map((l: any) => l.name)]).filter(([, places]) => places.length))
  for (const note of all) same(`embeddedIn ${note.path}`, v.embeddedIn(note).map((n: any) => n.path).sort(),
    known.filter(([from, { links }]) => from !== note && links.some((l: any) => l.embed && l.name && find(l.name) === note)).map(([from]) => from.path).sort())
  const uses: Record<string, number> = {}
  for (const [, { properties }] of known) for (const p of properties) uses[p.key.toLowerCase()] = (uses[p.key.toLowerCase()] ?? 0) + 1
  same('allProperties', [...v.allProperties()].map(([k, p]: any) => [k, p.count]).sort(), Object.entries(uses).sort())

  if (whole) {
    // Without a connection the content of a new note may be missing.
    same('all read', v.allRead(), all.every(n => n.loaded))
    for (const note of all) if (note.loaded) same(`text of ${note.path}`, v.known.get(note)?.text, v.textNow(note))
  }
  return wrong
}
const right = async (page: Page, seed: string) => expect(await page.evaluate(compare, false), seed).toEqual([])
/** Everything is read, and nothing more is on its way. */
const settled = (page: Page, seed: string) => expect.poll(() => page.evaluate(compare, true), { message: seed, timeout: 20_000 }).toEqual([])

/** Changes something at random without waiting for it, as many times as asked. */
function change([seed, times]: [number, number]): string[] {
  const v = (window as any).vault, did: string[] = []
  const below = (n: number) => { seed = seed + 0x6d2b79f5 | 0; let x = Math.imul(seed ^ seed >>> 15, 1 | seed); x = x + Math.imul(x ^ x >>> 7, 61 | x) ^ x; return ((x ^ x >>> 14) >>> 0) % n }
  const one = <T>(list: T[]) => list[below(list.length)]
  const name = () => one(['', '', 'a/', 'A b/', 'b/a/', 'b/']) + one(['Eins', 'eins', 'Zwei', 'Grün', 'Note 2', 'Note 10', 'Note 02', 'Liste']) + (below(12) ? '.md' : '.base')
  const piece = () => one([`[[${one(['Eins', 'eins', 'a/Eins', 'Grün', 'Note 2', 'Liste.base', 'fehlt', 'b/a/Eins|x'])}]] `, `![[${one(['Eins', 'Zwei'])}]]\n`, `#${one(['Tee', 'tee', 'Tee/Grün', 'tee/grün', 'x/y/z', 'Zeit'])} `, 'Wort ', '\n', '\n\n'])
  const gone = (window as any).gone ??= [] as string[]
  for (let i = 0; i < times; i++) {
    const note = one([...v.notes.values()]) as any, what = below(20)
    if (what < 4 || !note) { const path = name(); did.push(`new ${path}`); v.create(path) }
    else if (what < 7) { const path = name(); did.push(`rename ${note.path} ${path}`); v.request('rename', note.id, { path }).catch(() => {}) }
    else if (what < 10) { did.push(`delete ${note.path}`); gone.push(note.id); v.request('delete', note.id).catch(() => {}) }
    else if (what < 12 && gone.length) { did.push('restore'); v.request('restore', one(gone)).catch(() => {}) }
    else if (note.loaded) {
      const text = v.textOf(note)
      did.push(`edit ${note.path}`)
      if (!below(6)) text.insert(0, `---\ntags: [${one(['a', 'b/c'])}]\n${one(['Art', 'art', 'Zahl'])}: ${below(3)}\n---\n`)
      else if (!below(3) && text.length) text.delete(below(text.length), 1 + below(12))
      else text.insert(below(text.length + 1), piece())
    }
  }
  return did
}

async function inFolder(server: Server, below: (n: number) => number) {
  const files = (await readdir(server.notes, { recursive: true })).filter(f => /\.md$/.test(f) && !f.startsWith('.'))
  const file = files[below(files.length)]
  const path = join(server.notes, file)
  // Windows may still have it open. Then nothing happens this time.
  if (below(3) === 0) await rm(path).catch(() => {})
  else if (below(2)) await rename(path, join(server.notes, `Außen ${below(5)}.md`)).catch(() => {})
  else await writeFile(path, `[[Eins]] #Tee/${below(3)} [[${file.slice(0, -3).replaceAll('\\', '/')}]]\n`).catch(() => {})
}

for (const seed of (process.env.SEEDS ?? '1,2,3').split(',').map(Number)) {
  test(`names, order, links and tags stay the same as counted anew, ${seed}`, async ({ browser, server }) => {
    test.setTimeout(150_000)
    let state = seed * 7919
    const below = (n: number) => { state = Math.imul(state ^ state >>> 13, 0x5bd1e995) + 0x3c6ef372 | 0; return ((state ^ state >>> 15) >>> 0) % n }
    for (const name of ['Eins', 'a/Eins', 'Note 2', 'Note 10', 'b/Grün']) await write(server, `${name}.md`, `[[Eins]] und [[Note 2]] #Tee #tee/Grün\n`)
    await server.start()
    const devices = await Promise.all([0, 1].map(async () => {
      const page = await (await browser.newContext()).newPage()
      const line = await wire(page)
      await openAt(page, server, 'Note 2')
      await saved(page)
      await page.evaluate(() => navigator.serviceWorker.ready)
      return { page, line }
    }))
    for (let round = 0; round < 30; round++) {
      for (const [i, { page, line }] of devices.entries()) {
        if (!below(6)) await (line.connected ? line.cut() : line.join())
        const did = await page.evaluate(change, [seed * 1e6 + round * 10 + i, 1 + below(8)] as [number, number])
        const where = `round ${round}, device ${i}: ${did.join(', ')}`
        await right(page, where)
        if (!below(12)) {
          await expect(page.locator('#status')).not.toContainText('Speichert')
          await page.reload()
          await page.waitForFunction(() => (window as any).vault?.notes.size)
          await right(page, `${where}, loaded again`)
        }
        if (!below(6)) await settled(page, where)
      }
      if (!below(4)) await inFolder(server, below)
    }
    for (const { page, line } of devices) if (!line.connected) await line.join()
    for (const { page } of devices) await expect(page.locator('#status')).toContainText('Alles auf dem Server', { timeout: 30_000 })
    for (const { page } of devices) await settled(page, 'at the end')
    // The order of `Note 2` and `Note 02` is up to each device.
    const paths = (page: Page) => page.evaluate(() => (window as any).vault.allNotes().map((n: any) => `${n.path} ${n.id} ${(window as any).vault.textNow(n)}`).sort())
    await expect(async () => expect(await paths(devices[0].page)).toEqual(await paths(devices[1].page))).toPass({ timeout: 10_000 })
  })
}
