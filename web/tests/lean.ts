import { expect, Page } from '@playwright/test'

// What tests need of a device that has only what it needs.

/** The server has said everything, and nothing is on its way. */
export const settled = (page: Page) => expect.poll(() => page.evaluate(() => {
  const v = (window as any).vault
  const say = (list: any[]) => list.map(({ waiting, text, ...n }) => JSON.stringify(n))
  return {
    state: v.sync.state, facts: !v.sync.lean || v.upWithFacts(), incomplete: say([...v.undone.incomplete]),
    unknown: v.allRead() ? [] : say([...v.notes.values()].filter((n: any) => !v.known.has(n)))
  }
}), { timeout: 20_000 }).toEqual({ state: 'online', facts: true, incomplete: [], unknown: [] })

/** Lets this device have only what it needs, or everything again. */
export async function choose(page: Page, mode: 'auto' | 'whole' | 'lean') {
  await page.evaluate(mode => (window as any).vault.choose({ mode }), mode)
  await expect.poll(() => page.evaluate(() => (window as any).vault.sync.lean)).toBe(mode === 'lean')
  await settled(page)
}
/** Takes everything off this device that may go, but for so many notes. */
export async function shrink(page: Page, notes = 0) {
  await expect(async () => {
    const left = await page.evaluate(async notes => {
      const v = (window as any).vault
      Object.assign(v.KEEP, { notes, rests: -1000 })
      await v.tidy()
      return [...v.notes.values()].filter((n: any) => n.loaded && !n.text).length
    }, notes)
    expect(left).toBeLessThanOrEqual(notes)
  }).toPass({ timeout: 15_000 })
}
/** Tries once, where something has to stay. */
export const tidyOnce = (page: Page, notes = 0) => page.evaluate(async notes => {
  const v = (window as any).vault
  Object.assign(v.KEEP, { notes, rests: -1000 })
  await v.tidy()
}, notes)
export const here = (page: Page) => page.evaluate(() => [...(window as any).vault.notes.values()].filter((n: any) => n.loaded).map((n: any) => n.path.replace(/\.md$/, '')).sort() as string[])
/** What is stored on this device, as an older website sees it, and what is packed besides. */
export const inStore = (page: Page) => page.evaluate(async () => {
  const name = (await indexedDB.databases()).find(d => d.name!.startsWith('vault-') && d.name !== 'vault-meta')!.name!
  const db = await new Promise<IDBDatabase>(ok => { const r = indexedDB.open(name); r.onsuccess = () => ok(r.result) })
  const tx = db.transaction(['docs', 'updates', 'meta'])
  const all = (r: IDBRequest) => new Promise<any[]>(ok => { r.onsuccess = () => ok(r.result) })
  const [docs, updates, meta] = await Promise.all([all(tx.objectStore('docs').getAll()), all(tx.objectStore('updates').getAll()), all(tx.objectStore('meta').getAllKeys())])
  db.close()
  return { texts: docs.filter(d => d.seq !== null || d.isNew).map(d => d.path.replace(/\.md$/, '')).sort() as string[], rows: docs.length, entries: updates.length, pending: updates.filter(u => u.pending).length, meta: meta.map(k => Array.isArray(k) ? k[0] : k) as string[] }
})
