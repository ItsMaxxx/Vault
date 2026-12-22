import { expect, test } from '@playwright/test'
import { spawn, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

// Copies of the start scripts, beside programs that build nothing. There is no server to start, so they end after copying.
let dir = ''
const env: Record<string, string> = {}

test.beforeEach(({}, info) => {
  test.skip(info.project.name !== 'desktop', 'no browser is involved')
  dir = mkdtempSync(join(tmpdir(), 'vault-start-'))
  for (const name of ['web', 'tools']) mkdirSync(join(dir, name))
  for (const name of ['Start.cmd', 'Anmeldung testen.cmd', 'start.mjs']) copyFileSync(join('..', name), join(dir, name))
  for (const name of ['npm', 'cargo']) {
    writeFileSync(join(dir, 'tools', `${name}.cmd`), '@exit /b 0\r\n')
    writeFileSync(join(dir, 'tools', name), '#!/bin/sh\n', { mode: 0o755 })
  }
  for (const [name, value] of Object.entries(process.env)) if (name.toUpperCase() !== 'PATH') env[name] = value!
  env.PATH = [join(dir, 'tools'), dirname(process.execPath), join(process.env.SystemRoot ?? '', 'System32'), '/usr/bin', '/bin'].join(delimiter)
  // A Vault that is running on this computer has nothing to do with it.
  env.NODE_OPTIONS = '--import=data:text/javascript,globalThis.fetch=()=>Promise.reject()'
})
test.afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }) })

function folder(path: string, note: string) {
  mkdirSync(join(dir, path), { recursive: true })
  writeFileSync(join(dir, path, `${note}.md`), 'erfunden\n')
  return join(dir, path)
}
/** The notes in every copy. */
const copies = () => Object.fromEntries(readdirSync(join(dir, 'daten/kopien')).map(name => [name, readdirSync(join(dir, 'daten/kopien', name, 'notizen'))]))

test('folders with the same name get copies of their own', () => {
  const start = (path: string) => spawnSync(process.execPath, [join(dir, 'start.mjs'), path], { env, windowsHide: true })
  const [work, home] = [folder('Arbeit/Notizen', 'Plan'), folder('Privat/Notizen', 'Tagebuch')]
  start(work)
  start(home)
  writeFileSync(join(dir, 'daten/kopien/Notizen/notizen/Neu.md'), 'in Vault geschrieben\n')
  start(work)
  start(home)
  expect(copies()).toEqual({ Notizen: ['Neu.md', 'Plan.md'], 'Notizen 2': ['Tagebuch.md'] })
})

test('a folder dropped on Start.cmd may have any name', () => {
  test.skip(process.platform !== 'win32', 'Start.cmd is for Windows')
  // As the Explorer does it: quotes only if there is a space.
  const drop = (path: string) => spawnSync('cmd.exe', ['/c', `""${join(dir, 'Start.cmd')}" ${path.includes(' ') ? `"${path}"` : path}"`],
    { env, input: '', encoding: 'utf8', windowsVerbatimArguments: true, windowsHide: true }).stdout
  const names = ['Notizen', 'Meine Notizen', 'Notizen&ver', 'Öl^b(c)', '100%PATH%', 'Hallo!Du!', 'Tee & (Kaffee) ^ 5% !x!']
  for (const name of names) expect(drop(folder(name, name))).not.toContain('Microsoft Windows')
  expect(copies()).toEqual(Object.fromEntries(names.map(name => [name, [`${name}.md`]])))
  // From an open window only the parameter holds the folder.
  writeFileSync(join(dir, 'Fenster.cmd'), '@call "%~dp0Start.cmd" "%~dp0Von Hand & so"\r\n')
  spawnSync('cmd.exe', ['/c', join(dir, 'Fenster.cmd')], { env: { ...env, x: folder('Von Hand & so', 'Von Hand') }, input: '', windowsHide: true })
  names.push('Von Hand & so')
  expect(copies()['Von Hand & so']).toEqual(['Von Hand.md'])
  rmSync(join(dir, 'daten/kopien/Von Hand & so'), { recursive: true })
  names.pop()
  // A double click opens the example notes and copies nothing.
  drop('')
  expect(copies()).toEqual(Object.fromEntries(names.map(name => [name, [`${name}.md`]])))
})

test('the login can be tried by a double click', async () => {
  test.skip(process.platform !== 'win32', 'Start.cmd is for Windows')
  const used = await new Promise(ok => connect(8422, '127.0.0.1').on('connect', () => ok(true)).on('error', () => ok(false)))
  test.skip(Boolean(used), 'somebody is trying it at the moment')
  mkdirSync(join(dir, 'target/release'), { recursive: true })
  copyFileSync('../target/debug/vault-server.exe', join(dir, 'target/release/vault-server.exe'))
  // No window: the address is only printed.
  writeFileSync(join(dir, 'tools', 'quiet.mjs'), `import child from 'node:child_process'
    import { syncBuiltinESMExports } from 'node:module'
    globalThis.fetch = () => Promise.reject()
    const { spawn } = child
    child.spawn = (program, args, options) => program === 'explorer' ? console.log('OPEN ' + args[0]) : spawn(program, args, { ...options, windowsHide: true })
    syncBuiltinESMExports()`)
  const quiet = pathToFileURL(join(dir, 'tools', 'quiet.mjs')).href
  const start = () => new Promise<string>((ok, no) => {
    const child = spawn('cmd.exe', ['/c', `""${join(dir, 'Anmeldung testen.cmd')}""`],
      { env: { ...env, NODE_OPTIONS: `--import=${quiet}` }, windowsVerbatimArguments: true, windowsHide: true })
    let output = ''
    const listen = (data: Buffer) => {
      output += data
      if (!/OPEN .*\n/.test(output)) return
      spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true })
    }
    child.stdout.on('data', listen)
    child.stderr.on('data', listen)
    child.on('exit', () => /OPEN /.test(output) ? ok(output) : no(new Error(output)))
  })
  const [first, second] = [await start(), await start()]
  const [, code] = /Einrichtungscode: (\w{16})/.exec(first)!
  expect(first).toContain(`OPEN http://localhost:8422/#setup=${code}\n`)
  expect(first).not.toContain('Handy im WLAN')
  expect(second).toContain('OPEN http://localhost:8422/#setup=')
  expect(second).not.toContain(code)
  expect(readdirSync(join(dir, 'daten/anmeldung/demo'))).toContain('vault.db')
})
