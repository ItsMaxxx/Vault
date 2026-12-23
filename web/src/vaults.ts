import { elsewhere, onDevice } from './others'
import { onVaults, sync, VaultInfo } from './sync'
import { $, askName, button, count, el, explain, online, showInfo, toast, uncover } from './ui'

// Several vaults: which one is open, going to another one, and making one.

const COLOURS = ['#6d5bd0', '#0f8a6d', '#c2571a', '#2f6fd0', '#b03a7a', '#7a7d1c', '#0e8495', '#a3432f']
const colour = (v: VaultInfo) => COLOURS[(v.number - 1) % COLOURS.length]
const own = () => sync.vaults.find(v => v.id === sync.vault)
/** Its name, as soon as there is another one it could be mistaken for. */
export const vaultName = () => sync.vaults.length > 1 ? own()?.name ?? '' : ''

function show() {
  const vault = own()
  $('vault-open').hidden = !vault
  $('vault-name').textContent = vault?.name ?? ''
  document.body.classList.toggle('several', sync.vaults.length > 1)
  if (vault) document.body.style.setProperty('--vault', colour(vault))
}
onVaults.add(show)

/** The window starts again with the other vault, so nothing of this one can get into it. */
async function open(vault: VaultInfo) {
  if (vault.id === sync.vault) return void uncover(0)
  if (sync.state !== 'online') {
    // Without HTTPS the browser does not keep the page, and it would be gone.
    if (!navigator.serviceWorker?.controller) return toast('Zum Wechseln braucht dieses Gerät eine Verbindung zum Server.')
    if (!await onDevice(vault.id)) return toast(`„${vault.name}“ war auf diesem Gerät noch nie offen. Beim ersten Mal braucht es eine Verbindung.`)
  }
  await uncover(0)
  location.hash = `#${vault.id}/`
}

const reasons: Record<string, string> = {
  name_invalid: 'Dieser Name geht nicht. Er wird auch der Name eines Ordners: höchstens 60 Zeichen, nicht erlaubt sind zum Beispiel / : ? * " < > |',
  name_taken: 'Einen Vault mit diesem Namen gibt es schon.',
  too_many: 'Mehr Vaults kann dieser Server nicht verwalten.'
}
async function post(path: string, name: string): Promise<{ id?: string } | undefined> {
  const answer = await fetch(`/api/v1/vaults${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) })
    .catch(() => undefined)
  const json = await answer?.json().catch(() => ({}))
  if (answer?.ok) return json
  if (!answer || answer.status === 401) explain(answer ? 'signedout' : 'offline')
  else toast(reasons[json.error] ?? 'Der Server konnte das nicht ausführen.')
}
const taken = (except?: VaultInfo) => (name: string) =>
  sync.vaults.some(v => v !== except && v.name.toLowerCase() === name.toLowerCase()) ? reasons.name_taken : undefined

async function add() {
  if (!online()) return
  // Only the last window in the page can be used, and that is the list.
  await uncover(0)
  const name = await askName('Neuer Vault', 'Anlegen', '', taken(), 'So heißt dann auch sein Ordner auf dem Server.')
  const made = name && await post('', name)
  if (!made) return
  await open({ id: made.id!, name, number: 0 })
}
async function rename(vault: VaultInfo) {
  if (!online()) return
  await uncover(0)
  const name = await askName('Vault umbenennen', 'Umbenennen', vault.name, taken(vault), 'Sein Ordner auf dem Server behält den alten Namen.')
  if (name && name !== vault.name) await post(`/${vault.id}`, name)
}

$('vault-open').onclick = () => showInfo('Vaults',
  ...sync.vaults.map(v => {
    const unsent = elsewhere.get(v.id)
    const about = v.id === sync.vault ? 'gerade geöffnet'
      : unsent ? `${count(unsent.notes + unsent.files, 'Änderung', 'Änderungen')} nur auf diesem Gerät` : ''
    const dot = el('span', 'dot')
    dot.style.background = colour(v)
    const choose = button('', () => open(v))
    choose.className = 'vault'
    choose.append(dot, el('span', '', el('span', '', v.name), el('span', 'muted', about)))
    if (v.id === sync.vault) choose.ariaCurrent = 'true'
    return el('div', 'row', choose, el('div', 'actions', button('Umbenennen', () => rename(v))))
  }),
  el('p', 'muted', 'Jeder Vault hat eigene Notizen, Anhänge und Tags. Suche und Links bleiben im geöffneten.'),
  button('Neuer Vault', add))
