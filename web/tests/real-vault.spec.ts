import { createHash } from 'node:crypto'
import { cp, readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, Server, test } from './fixture'
import { saved } from './page'

// VAULT_TESTDATA is a folder with real notes. It is only copied. Everything printed here is a number, never a name or a text.
const source = process.env.VAULT_TESTDATA
test.skip(({ isMobile }) => !source || isMobile, 'VAULT_TESTDATA is not set')

async function hashes(dir: string) {
  const found = new Map<string, string>()
  for (const e of await readdir(dir, { recursive: true, withFileTypes: true })) {
    const path = join(e.parentPath, e.name)
    const name = path.slice(dir.length + 1)
    if (e.isFile() && !name.startsWith('.vault')) found.set(name, createHash('sha256').update(await readFile(path)).digest('hex'))
  }
  return found
}
const notes = (files: Map<string, string>) => [...files.keys()].filter(name => /\.(md|base)$/.test(name))

test('a real vault stays the same byte for byte and comes back when its files vanish', async ({ page, server }) => {
  test.setTimeout(180_000)
  await rm(server.notes, { recursive: true })
  await cp(source!, server.notes, { recursive: true })
  const before = await hashes(server.notes)
  const different = async (s: Server) => {
    const now = await hashes(s.notes)
    return [...new Set([...before.keys(), ...now.keys()])].filter(name => before.get(name) !== now.get(name)).length
  }
  const seconds = async (what: () => Promise<unknown>) => { const begin = Date.now(); await what(); return (Date.now() - begin) / 1000 }

  const imported = await seconds(() => server.start())
  const opened = await seconds(async () => { await page.goto(server.url); await saved(page) })
  const again = await seconds(async () => { await page.reload(); await saved(page) })
  expect(await page.locator('#entries a').count()).toBe(notes(before).length)
  await page.waitForTimeout(8000)
  expect(await different(server)).toBe(0)

  await server.stop()
  for (const name of notes(before)) await rm(join(server.notes, name))
  expect(await different(server)).toBe(notes(before).length)
  await server.start()
  const back = await seconds(() => expect.poll(() => different(server), { timeout: 100_000 }).toBe(0))
  await page.waitForTimeout(5000)
  expect(await different(server)).toBe(0)
  await expect(page.locator('#status')).toContainText('Hinweis')
  expect(await page.locator('#entries a').count()).toBe(notes(before).length)
  console.log(`${before.size} files, ${notes(before).length} notes: server ready after ${imported} s, page complete after ${opened} s and ${again} s when reloaded, all files back after ${back} s`)
})
