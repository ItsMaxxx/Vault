// Started by Start.cmd: builds Vault, starts it and opens the browser. With a folder: works on a copy of it, only on this PC.
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { basename, join, resolve } from 'node:path'

const root = import.meta.dirname
const say = text => console.log(`\n  ${text}`)
function stop(text) {
  say(`${text}\n`)
  process.exit(1)
}

function build(command, dir, what) {
  say(`${what} …`)
  if (spawnSync(command, { cwd: join(root, dir), shell: true, stdio: ['ignore', 'ignore', 'inherit'] }).status !== 0) {
    stop(`Das hat nicht geklappt (${command}). Läuft Vault noch in einem anderen Fenster? Dann dieses zuerst schließen.`)
  }
}

/** The copy stays: it holds what was edited in Vault. Beside it is written where it comes from, because many folders have the same name. */
function copyOnce(folder) {
  if (!statSync(folder, { throwIfNoEntry: false })?.isDirectory()) stop('Bitte einen Ordner auf Start.cmd ziehen, keine Datei.')
  let dir, source
  for (let n = 1; ; n++) {
    dir = join(root, 'daten', 'kopien', (basename(folder) || 'Laufwerk') + (n > 1 ? ` ${n}` : ''))
    source = join(dir, 'quelle.txt')
    if (!existsSync(dir) || existsSync(source) && readFileSync(source, 'utf8') === folder) break
  }
  mkdirSync(dir, { recursive: true })
  writeFileSync(source, folder)
  const notes = join(dir, 'notizen')
  if (existsSync(notes)) {
    say(`Von diesem Ordner gibt es schon eine Kopie, sie wird weiter benutzt:\n  ${notes}`)
  } else {
    say('Der Ordner wird kopiert, das Original bleibt unberührt …')
    const half = join(dir, 'unfertig')
    rmSync(half, { recursive: true, force: true })
    try {
      cpSync(folder, half, { recursive: true, filter: file => !lstatSync(file).isSymbolicLink() })
      renameSync(half, notes)
    } catch (error) {
      stop(`Das Kopieren hat nicht geklappt: ${error.message}`)
    }
    say(`Die Kopie liegt hier:\n  ${notes}`)
  }
  return ['--state', join(dir, 'stand'), '--notes', notes]
}

// What Windows calls when a folder is dropped: cmd /c ""…\Start.cmd" "D:\Meine Notizen"", without the inner quotes if there is no space.
const dropped = /\\Start\.cmd" "?([^"]+)/i.exec(process.env.VAULT_LINE)?.[1].trim() || process.env.VAULT_ARG || process.argv[2]
const folder = dropped && resolve(dropped)
// Two addresses, because the browser keeps the notes of each address apart.
const port = folder ? 8421 : 8420
const url = `http://127.0.0.1:${port}`
const openBrowser = () => spawn('explorer', [url], { stdio: 'ignore' })

if (await fetch(`${url}/api/v1/health`).then(r => r.ok, () => false)) {
  say(folder ? 'Es ist schon ein eigener Ordner geöffnet. Für einen anderen zuerst das andere Fenster schließen.' : 'Vault läuft schon.')
  openBrowser()
} else {
  const data = folder ? copyOnce(folder) : ['--state', join(root, 'daten'), '--demo']
  build('npm install --no-audit --no-fund', 'web', 'Bausteine der Website werden geprüft')
  build('npm run build', 'web', 'Website wird gebaut')
  build('cargo build --release --quiet', '.', 'Server wird gebaut, beim ersten Mal dauert das einige Minuten')
  const server = spawn(join(root, 'target/release/vault-server'), [...data, '--web', join(root, 'web/dist'), '--port', String(port)],
    { stdio: ['ignore', 'pipe', 'inherit'] })
  // Ctrl+C reaches the server as well. It finishes first.
  process.on('SIGINT', () => {})
  server.stdout.once('data', () => {
    say(`Am PC:          ${url}`)
    // Addresses of virtual networks (WSL, Docker, virtual machines) exist only on this computer.
    for (const [name, list] of folder ? [] : Object.entries(networkInterfaces())) {
      if (/vEthernet|WSL|Docker|VirtualBox|VMware/i.test(name)) continue
      for (const a of list) if (a.family === 'IPv4' && !a.internal) say(`Handy im WLAN:  http://${a.address}:${port}`)
    }
    say(folder ? 'Nur dieser PC kommt an die Notizen.' : 'Fragt Windows, ob Vault ins Netzwerk darf: zulassen, sonst kommt das Handy nicht hin.')
    say('Dieses Fenster offen lassen. Schließen beendet Vault.\n')
    openBrowser()
  })
}
