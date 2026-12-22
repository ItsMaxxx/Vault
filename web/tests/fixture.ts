import { test as base, expect, Page } from '@playwright/test'
import { ChildProcess, spawn } from 'node:child_process'
import { cp, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** One server with its own folders. The only place that knows which program the server is. */
export class Server {
  url = ''
  private process?: ChildProcess
  constructor(readonly dir: string, private demo = false) {}
  get notes() { return join(this.dir, this.demo ? 'state/notes' : 'notes') }
  get state() { return join(this.dir, 'state') }

  /** Keeps its address when started again. */
  async start(web = 'dist-test') {
    const child = this.process = spawn(process.execPath, ['tests/standin.ts', '--state', this.state, '--web', web,
      '--port', new URL(this.url || 'http://x:0').port || '0', ...this.demo ? ['--demo'] : ['--notes', this.notes]], { stdio: ['ignore', 'pipe', 'inherit'] })
    this.url = await new Promise((ok, no) => {
      child.stdout!.on('data', d => { const m = /Vault: (\S+)/.exec(String(d)); if (m) ok(m[1]) })
      child.on('exit', code => no(new Error(`server ended with ${code}`)))
    })
  }
  async stop(signal: NodeJS.Signals = 'SIGTERM') {
    const child = this.process
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    const ended = new Promise(ok => child.once('exit', ok))
    child.kill(signal)
    await ended
  }
  kill() { return this.stop('SIGKILL') }
  async restart() { await this.stop(); await this.start() }
}

export const test = base.extend<{ demo: boolean; server: Server; policy: void }>({
  demo: [false, { option: true }],
  server: async ({ demo }, use) => {
    const dir = await mkdtemp(join(tmpdir(), 'vault-test-'))
    const server = new Server(dir, demo)
    if (!demo) await cp('demo', server.notes, { recursive: true })
    await use(server)
    await server.kill()
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  },
  // Every test fails if the page does something the Content-Security-Policy forbids.
  policy: [async ({ context }, use) => {
    const blocked: string[] = []
    context.on('console', m => { if (m.text().includes('Content Security Policy')) blocked.push(m.text()) })
    await use()
    expect(blocked).toEqual([])
  }, { auto: true }]
})
export { expect }

/** Opens a note the way a reader does: list, filter, tap. */
export async function openNote(page: Page, name: string) {
  if (!await page.locator('#list').isVisible()) await page.locator('#menu').click()
  await page.locator('#filter').fill(name)
  await page.locator('#entries a').filter({ has: page.getByText(name, { exact: true }) }).click()
  await expect(page.locator('#title')).toContainText(name)
}
