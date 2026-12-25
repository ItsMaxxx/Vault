import { test as base, expect } from '@playwright/test'
import { ChildProcess, execFileSync, spawn } from 'node:child_process'
import { cp, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

/** With VAULT_IMAGE the tests run against this Docker image instead of the program built here. */
const image = process.env.VAULT_IMAGE
const docker = (...args: string[]) => execFileSync('docker', args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })

/** For tests with a large vault: `cargo build --release`. */
const program = process.env.VAULT_SERVER ?? '../target/debug/vault-server'

/** Docker gives a container a new random port at every start, but a page must find its server again. */
const freePort = () => new Promise<number>(ok => {
  const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address() as AddressInfo; s.close(() => ok(port)) })
})

/** One server with its own folders. The only place that knows which program the server is. */
export class Server {
  url = ''
  private process?: ChildProcess
  private container = ''
  /** Lets the first user in. Only printed as long as there is none. */
  setupCode = ''
  constructor(readonly dir: string, private demo = false, public login = false) {}
  get notes() { return join(this.dir, this.demo ? 'state/notes' : 'notes') }
  get state() { return join(this.dir, 'state') }

  /** Keeps its address when started again. */
  async start(web = 'dist-test') {
    if (image && !this.container) {
      this.url = `http://127.0.0.1:${await freePort()}`
      this.container = docker('create', '-p', `127.0.0.1:${new URL(this.url).port}:8080`, '-v', `${this.notes}:/notes`, '-v', `${resolve(web)}:/web:ro`, image).toString().trim()
    }
    if (this.login && !this.url) this.url = `http://localhost:${await freePort()}`
    const options = { stdio: ['ignore', 'pipe', 'inherit'] as ['ignore', 'pipe', 'inherit'], windowsHide: true }
    const child = this.process = image ? spawn('docker', ['start', '--attach', this.container], options)
      : spawn(program, ['--state', this.state, '--web', web,
        '--port', new URL(this.url || 'http://x:0').port || '0', ...this.demo ? ['--demo'] : ['--notes', this.notes], ...this.login ? ['--origin', this.url] : []], options)
    const url = await new Promise<string>((ok, no) => {
      let output = ''
      child.stdout.on('data', d => {
        output += d
        const m = this.login ? /^(?:Einrichtungscode: (\S+)\r?\n)?Anmeldung: (\S+)/m.exec(output) : /Vault: ()(\S+)/.exec(output)
        if (m) { this.setupCode = m[1] ?? ''; ok(m[2]) }
      })
      child.on('exit', code => no(new Error(`server ended with ${code}`)))
    })
    if (!image) this.url = url
  }
  async stop(signal: 'SIGTERM' | 'SIGKILL' = 'SIGTERM') {
    const child = this.process
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    const ended = new Promise(ok => child.once('exit', ok))
    if (image) docker('kill', '-s', signal, this.container)
    else child.kill(signal)
    await ended
  }
  kill() { return this.stop('SIGKILL') }
  /** A database of the stopped server: that of the first vault, or `accounts.db`. */
  database(name = 'vault.db') {
    if (image) docker('cp', `${this.container}:/state`, this.state)
    return join(this.state, name)
  }
  async remove() {
    await this.kill()
    if (this.container) docker('rm', '-v', this.container)
    await rm(this.dir, { recursive: true, force: true, maxRetries: 5 })
  }
}

export const test = base.extend<{ demo: boolean; login: boolean; server: Server; policy: void }>({
  demo: [false, { option: true }],
  login: [false, { option: true }],
  server: async ({ demo, login }, use) => {
    const server = new Server(await mkdtemp(join(tmpdir(), 'vault-test-')), demo, login)
    if (!demo) await cp('demo', server.notes, { recursive: true })
    await use(server)
    await server.remove()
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
