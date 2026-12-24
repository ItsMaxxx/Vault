import { leftFiles, waitingCount } from './files'
import { lookElsewhere, unsentElsewhere } from './others'
import { forgetDevice, hold, leftovers, notes, ready, signedIn, sync, unsentCount } from './sync'
import { $, button, date, drop, el, explain, info, layers, lift, online, openDialog, showInfo, toast, uncover } from './ui'

// Signing in, setting up and the account. Rules: docs/anmeldung.md.

const dialog = $<HTMLDialogElement>('login')
const passkeys = 'PublicKeyCredential' in window

// The link with the setup code. It must not stay in the address, which otherwise names the open note.
let setupCode = ''
function takeCode() {
  const code = /^#setup=(.*)/.exec(location.hash)?.[1]
  if (!code) return false
  setupCode = code
  history.replaceState(history.state, '', '/')
  return true
}
takeCode()
// The link of a server that has started again, opened in the same tab.
addEventListener('hashchange', () => { if (takeCode() && sync.state === 'setup') setUp() })

// --- Asking the server

class Refused extends Error {
  constructor(readonly reason: string, readonly seconds = 0) { super(reason) }
}
const reasons: Record<string, string> = {
  wrong: 'Passwort oder Code stimmt nicht.',
  code_used: 'Dieser Code wurde schon benutzt. Warte, bis die App den nächsten zeigt.',
  setup_code: 'Der Einrichtungscode stimmt nicht. Er steht im Fenster des Servers und gilt nur, bis der Server neu startet.',
  password: 'Das Passwort braucht mindestens 12 Zeichen.',
  code: 'Der Code stimmt nicht. Geht die Uhr auf beiden Geräten richtig?',
  passkey: 'Dieser Passkey passt nicht zu diesem Vault.',
  cancelled: 'Abgebrochen, oder hier gibt es keinen passenden Passkey.',
  exists: 'Dort liegt schon ein Passkey für Vault.',
  offline: 'Der Server ist nicht erreichbar.',
  signed_out: 'Du bist nicht mehr angemeldet.'
}
function say(error: unknown): string {
  if (!(error instanceof Refused)) { console.error(error); return 'Das hat nicht geklappt.' }
  if (error.reason !== 'wait') return reasons[error.reason] ?? 'Der Server konnte das nicht ausführen.'
  const time = error.seconds > 90 ? `${Math.ceil(error.seconds / 60)} Minuten` : `${error.seconds} Sekunden`
  return `Zu viele falsche Versuche. Bitte ${time} warten${passkeys ? ' oder den Passkey benutzen' : ''}.`
}

async function post(path: string, body: object = {}): Promise<any> {
  const answer = await fetch(`/api/v1/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    .catch(() => { throw new Refused('offline') })
  const json = await answer.json().catch(() => ({}))
  if (!answer.ok) throw new Refused(json.error ?? 'failed', json.seconds)
  return json
}

/** For changes of the account. The server wants to know now and then who sits here. */
async function change(path: string, body?: object): Promise<any> {
  try { return await post(path, body) } catch (error) {
    if (!(error instanceof Refused) || error.reason !== 'confirm') throw error
  }
  if (!await askWho('Zur Sicherheit noch einmal anmelden')) throw new Refused('unconfirmed')
  return post(path, body)
}

/** What others see in the list of devices. */
function deviceName() {
  const agent = navigator.userAgent
  const find = (list: [RegExp, string][]) => list.find(([pattern]) => pattern.test(agent))?.[1]
  // An iPad says it is a Mac.
  const system = /Mac/.test(agent) && navigator.maxTouchPoints > 1 && !/iPhone/.test(agent) ? 'iPad'
    : find([[/iPad/, 'iPad'], [/iPhone/, 'iPhone'], [/Android/, 'Android'], [/Windows/, 'Windows'], [/Mac/, 'Mac'], [/Linux/, 'Linux']])
  const browser = matchMedia('(display-mode: standalone)').matches ? 'App'
    : find([[/Edg/, 'Edge'], [/OPR/, 'Opera'], [/Firefox|FxiOS/, 'Firefox'], [/Chrome|CriOS/, 'Chrome'], [/Safari/, 'Safari']])
  return `${browser ?? 'Browser'}${system ? ` auf ${system}` : ''}`
}

// --- Passkeys

const decode = (text: string) => Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0))
const encode = (data: ArrayBuffer) => btoa(Array.from(new Uint8Array(data), b => String.fromCharCode(b)).join(''))
  .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
/** Not with `toJSON`: password managers put their own objects in place of those of the browser, and not all of them have it. */
const toJson = (c: PublicKeyCredential, response: Record<string, ArrayBuffer | null>) => ({
  id: c.id, rawId: encode(c.rawId), type: c.type, clientExtensionResults: {},
  response: Object.fromEntries(Object.entries(response).map(([name, data]) => [name, data && encode(data)]))
})
const refused = (error: any) => { throw new Refused(error?.name === 'InvalidStateError' ? 'exists' : 'cancelled') }

async function passkeyLogin(): Promise<{ device: string }> {
  const { id, options: { publicKey } } = await post('login/passkey/begin')
  const c = await navigator.credentials.get({ publicKey: { ...publicKey, challenge: decode(publicKey.challenge) } }).catch(refused) as PublicKeyCredential
  const { authenticatorData, clientDataJSON, signature, userHandle } = c.response as AuthenticatorAssertionResponse
  return post('login/passkey', { id, name: deviceName(), credential: toJson(c, { authenticatorData, clientDataJSON, signature, userHandle }) })
}

/** Where a passkey lies, by the number its maker gives to all of them. */
const makers: Record<string, string> = {
  'd548826e79b4db40a3d811116f7e8349': 'Bitwarden',
  'ea9b8d664d011d213ce4b6b48cb575d4': 'Google Passwortmanager',
  'fbfc3007154e4ecc8c0b6e020557d7bd': 'Apple Passwörter',
  'dd4ec289e01d41c9bb8970fa845d4bf2': 'Apple Passwörter',
  '08987058cadc4b81b6e130de50dcbe96': 'Windows Hello',
  '9ddd1817af5a4672a2b93e3dd95000a9': 'Windows Hello',
  '6028b017b1d44c02b4b3afcdafc96bb2': 'Windows Hello'
}
async function addPasskey() {
  const { id, options: { publicKey } } = await change('account/passkeys/begin')
  const c = await navigator.credentials.create({
    publicKey: {
      ...publicKey, challenge: decode(publicKey.challenge), user: { ...publicKey.user, id: decode(publicKey.user.id) },
      excludeCredentials: (publicKey.excludeCredentials ?? []).map((e: { id: string }) => ({ ...e, id: decode(e.id) }))
    }
  }).catch(refused) as PublicKeyCredential
  const response = c.response as AuthenticatorAttestationResponse
  const maker = response.getAuthenticatorData ? new Uint8Array(response.getAuthenticatorData()).subarray(37, 53) : []
  const name = makers[Array.from(maker, b => b.toString(16).padStart(2, '0')).join('')] ?? deviceName()
  await change('account/passkeys', { id, name, credential: toJson(c, { attestationObject: response.attestationObject, clientDataJSON: response.clientDataJSON }) })
}

// --- The dialog

/** Nothing can be done without it: there is no note to go back to. */
let forced = false
/** What the dialog asks for. `other`: nothing that depends on the connection, or something that must be read first. */
let step: 'login' | 'setup' | 'other' = 'other'
dialog.addEventListener('close', () => {
  if (forced) return lift(dialog)
  hold(false)
})
$('login-close').onclick = () => drop(dialog)

function show(title: string, body: HTMLElement, what: typeof step = 'other') {
  step = what
  $('login-title').textContent = title
  $('login-close').hidden = forced
  $('login-body').replaceChildren(body)
  if (!dialog.open) forced ? lift(dialog) : openDialog(dialog)
  body.querySelector<HTMLElement>('input:not([hidden])')?.focus()
}
async function done() {
  if (!dialog.open) return
  const depth = layers.findIndex(l => l.dialog === dialog)
  forced = false
  if (depth >= 0) await uncover(depth)
  else drop(dialog)
}

function field(label: string, attributes: Partial<HTMLInputElement>): [HTMLLabelElement, HTMLInputElement] {
  const input = el('input', '')
  Object.assign(input, { required: true, autocapitalize: 'off', spellcheck: false }, attributes)
  return [el('label', '', label, input), input]
}
/** Nobody has to say who they are. Without this, password managers take another field for the name, like the setup code. */
function hiddenName() {
  const input = el('input', '')
  return Object.assign(input, { hidden: true, name: 'username', autocomplete: 'username', value: 'Vault' })
}
const codeField = (label = 'Code aus der 2FA-App') => field(label, { name: 'code', autocomplete: 'one-time-code', inputMode: 'numeric' })
function newPasswordField() {
  const [label, input] = field('Passwort (mindestens 12 Zeichen)', { type: 'password', name: 'password', autocomplete: 'new-password', minLength: 12, maxLength: 200 })
  const show = el('button', 'plain', 'Passwort anzeigen')
  show.type = 'button'
  show.onclick = () => {
    input.type = input.type === 'password' ? 'text' : 'password'
    show.textContent = input.type === 'password' ? 'Passwort anzeigen' : 'Passwort verbergen'
  }
  return [label, input, show] as const
}

/** Runs one thing at a time and says below the form what went wrong. */
function form(submit: () => Promise<unknown>, ...children: HTMLElement[]) {
  const error = el('p', 'error')
  error.role = 'alert'
  const f = el('form', '', ...children, error)
  // Should the script ever fail, the password must not get into the address.
  f.method = 'post'
  const run = async (what: () => Promise<unknown>) => {
    if (f.ariaBusy === 'true') return
    f.ariaBusy = 'true'
    error.textContent = ''
    try { await what() } catch (e) { error.textContent = say(e) }
    f.ariaBusy = 'false'
  }
  f.onsubmit = e => { e.preventDefault(); run(submit) }
  return { f, run }
}
function main(text: string) {
  const b = el('button', 'main', text)
  b.type = 'submit'
  return b
}
function other(text: string, onclick: () => void, className = '') {
  const b = el('button', className, text)
  b.type = 'button'
  b.onclick = onclick
  return b
}

/** Shows the login. Resolves to whether somebody has signed in. */
function askWho(title: string): Promise<boolean> {
  return new Promise(resolve => {
    let ok = false
    const enter = async (login: Promise<{ device: string }>) => {
      const { device } = await login
      ok = true
      await signedIn(device)
      await done()
      resolve(true)
    }
    const [passwordLabel, password] = field('Passwort', { type: 'password', name: 'password', autocomplete: 'current-password' })
    const [codeLabel, code] = codeField()
    const lost = other('Kein Zugriff auf die App? Wiederherstellungscode benutzen', () => {
      const [label] = field('Wiederherstellungscode', {})
      codeLabel.firstChild!.replaceWith(label.firstChild!)
      code.inputMode = 'text'
      code.autocomplete = 'off'
      code.value = ''
      code.focus()
      lost.remove()
    }, 'plain')
    const { f, run } = form(() => enter(post('login', { password: password.value, code: code.value, name: deviceName() })),
      hiddenName(), passwordLabel, codeLabel, lost, main('Anmelden'))
    if (passkeys) f.append(other('Mit Passkey anmelden', () => run(() => enter(passkeyLogin()))))
    if (!ready()) f.append(el('p', 'muted', 'Melde dich nur auf eigenen Geräten an: Vault legt dort eine Kopie aller Notizen ab.'))
    show(title, f, 'login')
    dialog.addEventListener('close', () => { if (!ok && !forced) resolve(false) }, { once: true })
  })
}

// --- Setting up

/** The picture and the secret for the app, then a first code from it. */
async function appSteps(secret: { secret: string; uri: string; qr: string }, submit: (code: string) => Promise<unknown>) {
  const picture = el('img', 'qr')
  picture.src = `data:image/svg+xml,${encodeURIComponent(secret.qr)}`
  picture.alt = 'QR-Code für die 2FA-App'
  const link = el('a', '', 'In einer App auf diesem Gerät öffnen')
  link.href = secret.uri
  const [codeLabel, code] = codeField('Code, den die App jetzt zeigt')
  return form(() => submit(code.value),
    el('p', '', 'Scanne das Bild mit deiner 2FA-App oder trage den Schlüssel dort ein. In Bitwarden gehört er beim Eintrag für Vault in das Feld „Authentifizierungsschlüssel“.'),
    picture, el('p', '', 'Schlüssel: ', el('code', '', secret.secret)), el('p', '', link), codeLabel, main('Weiter')).f
}

function showCodes(codes: string[], then: () => void) {
  const text = codes.join('\n')
  const copy = other('Kopieren', () => navigator.clipboard.writeText(text).then(() => toast('Kopiert.'), () => toast('Bitte von Hand kopieren.')))
  const file = other('Als Datei speichern', () => {
    const link = el('a', '')
    link.href = URL.createObjectURL(new Blob([`Wiederherstellungscodes für Vault\nJeder gilt einmal, zusammen mit dem Passwort.\n\n${text}\n`], { type: 'text/plain' }))
    link.download = 'Vault-Wiederherstellungscodes.txt'
    link.click()
  })
  show('Wiederherstellungscodes', form(async () => then(),
    el('p', '', 'Mit einem dieser Codes kommst du hinein, wenn die 2FA-App fehlt. Jeder gilt einmal. Sie werden nur jetzt gezeigt. Bewahre sie außerhalb deines Passwortmanagers auf, am besten auf Papier.'),
    el('pre', 'codes', text), el('div', 'actions', copy, file), main('Ich habe sie gesichert')).f)
}

/** Set if the answer to the setup got lost, and with it the recovery codes. */
let codesLost = false

function setUp(message = '') {
  const [setupLabel, setup] = field('Einrichtungscode (steht im Fenster des Servers)', { name: 'setup', autocomplete: 'off', value: setupCode })
  const [passwordLabel, password, reveal] = newPasswordField()
  /** The server has started again since then and has a new code, so there must be a field for it. */
  const withCode = async <T>(what: Promise<T>) => {
    try { return await what } catch (error) {
      if (!(error instanceof Refused) || error.reason !== 'setup_code') throw error
      setupCode = ''
      setUp(say(error))
    }
  }
  const { f } = form(async () => {
    const secret = await withCode(post('setup/begin', { setup: setup.value }))
    if (!secret) return
    show('2FA einrichten', await appSteps(secret, async code => {
      // Until the codes are safe and the dialog closes.
      hold(true)
      codesLost = false
      try {
        const answer = await withCode(post('setup', { setup: setup.value, password: password.value, secret: secret.secret, code, name: deviceName() }))
        if (!answer) return hold(false)
        setupCode = ''
        await signedIn(answer.device)
        showCodes(answer.recovery, () => passkeys ? offerPasskey() : done())
      } catch (error) {
        codesLost = error instanceof Refused && error.reason === 'offline'
        hold(false)
        throw error
      }
    }), 'setup')
  }, ...setupCode ? [] : [setupLabel], hiddenName(), passwordLabel, reveal,
  el('p', 'muted', 'Speichere es am besten gleich in deinem Passwortmanager. Vault kann dir ein vergessenes Passwort nicht zuschicken.'), main('Weiter'))
  f.querySelector('.error')!.textContent = message
  show('Vault einrichten', f, 'setup')
}

function offerPasskey() {
  show('Noch schneller: Passkey', form(async () => {
    await addPasskey()
    await done()
    toast('Passkey gespeichert. Damit kannst du dich ab jetzt ohne Passwort und Code anmelden.')
  }, el('p', '', 'Mit einem Passkey meldest du dich ohne Passwort und Code an. Er funktioniert auf keiner nachgebauten Website. Bitwarden bietet an, ihn beim Eintrag für Vault zu speichern.'),
  main('Passkey anlegen'), other('Später, unter „Konto“', done)).f)
}

export function signIn() {
  if (sync.state === 'setup') setUp()
  else askWho('Anmelden')
}

/** Called whenever the connection changes. */
export function followLogin() {
  const out = sync.state === 'signedout' || sync.state === 'setup'
  $('account-open').hidden = !sync.login
  $('signin').hidden = !out
  $('signin').textContent = sync.state === 'setup' ? 'Einrichten' : 'Anmelden'
  if (out && (dialog.open ? step !== 'other' && step !== (sync.state === 'setup' ? 'setup' : 'login') : !ready() || sync.state === 'setup' && setupCode)) {
    forced = !ready()
    signIn()
  }
  // Another window was faster, or the answer got lost.
  if (sync.state === 'online' && dialog.open && (forced && step === 'login' || step === 'setup')) {
    done()
    if (codesLost) toast('Vault ist eingerichtet, aber die Wiederherstellungscodes konnten nicht gezeigt werden. Erzeuge unter „Konto“ neue.')
    codesLost = false
  }
}

// --- The account

interface Account {
  recovery: number
  devices: { id: string; name: string; state: 'active' | 'ended' | 'leaving' | 'wipe' | 'wiped'; own: boolean; seen: number; online: boolean }[]
  passkeys: { id: number; name: string; at: number; used: number | null; here: boolean }[]
}

const deviceStates = {
  ended: 'abgemeldet, seine Kopie der Notizen liegt noch dort',
  leaving: 'abgemeldet, löscht seine Kopie, sobald es wieder Verbindung hat',
  wipe: 'gesperrt, wird gelöscht, sobald es wieder Verbindung hat',
  wiped: 'gesperrt und gelöscht'
}

/** `again`: only if the window is still there. Whoever has closed it while the answer was on its way does not want it back. */
async function showAccount(again = false) {
  if (!online()) return
  const answer = await fetch('/api/v1/account').catch(() => undefined)
  if (!answer?.ok) return explain(answer?.status === 401 ? 'signedout' : 'offline')
  const account: Account = await answer.json()
  if (again && !info.open) return
  /** Does something and shows the result, or says what went wrong. */
  const act = (what: () => Promise<unknown>, message = '') => async () => {
    try {
      await what()
      if (info.open) await showAccount(true)
      if (message) toast(message)
    } catch (error) {
      if (!(error instanceof Refused) || error.reason !== 'unconfirmed') toast(say(error))
    }
  }
  const row = (title: string, about: string, ...actions: HTMLElement[]) =>
    el('div', 'row', el('span', '', el('span', '', title), el('span', 'muted', about)), el('div', 'actions', ...actions))

  const devices = account.devices.map(d => row(d.name + (d.own ? ' (dieses Gerät)' : ''),
    d.state !== 'active' ? deviceStates[d.state] : d.online ? 'gerade verbunden' : `zuletzt ${date(d.seen)}`,
    ...d.own || d.state !== 'active' ? [] : [button('Abmelden', act(() => change('account/devices/end', { id: d.id })))],
    ...d.own || d.state !== 'active' && d.state !== 'ended' ? [] : [button('Sperren und löschen', () => {
      if (confirm(`„${d.name}“ sofort abmelden und seine Kopie der Notizen löschen?\n\nWas dort noch nicht gesendet wurde, geht verloren. Gelöscht wird erst, wenn das Gerät wieder Verbindung hat. Bis dahin schützt nur seine Displaysperre.`)) {
        act(() => change('account/devices/wipe', { id: d.id }))()
      }
    })]))
  const keys = account.passkeys.map(p => row(p.name, !p.here ? 'gilt nur unter einer anderen Adresse'
    : `angelegt ${date(p.at)}, ${p.used ? `zuletzt benutzt ${date(p.used)}` : 'noch nie benutzt'}`,
  button('Entfernen', () => {
    if (confirm(`Mit dem Passkey „${p.name}“ kann man sich danach nicht mehr anmelden. Entfernen?`)) act(() => change('account/passkeys/remove', { id: p.id }))()
  })))

  showInfo('Konto',
    el('h2', '', 'Geräte'), ...devices,
    el('h2', '', 'Passkeys'),
    ...keys.length ? keys : [el('p', 'muted', 'Mit einem Passkey meldest du dich ohne Passwort und Code an.')],
    ...passkeys ? [button('Passkey anlegen', act(addPasskey, 'Passkey gespeichert.'))] : [],
    el('h2', '', 'Passwort und 2FA'),
    row('Passwort', 'meldet alle anderen Geräte ab', button('Ändern', act(newPassword))),
    row('2FA-App', 'die alte App gilt danach nicht mehr', button('Neu verbinden', act(newApp))),
    row('Wiederherstellungscodes', `noch ${account.recovery} von 10`, button('Neue erzeugen', act(async () => {
      const { recovery } = await change('account/recovery')
      showCodes(recovery, () => { done(); showAccount() })
    }))),
    el('h2', '', 'Dieses Gerät'),
    row('Abmelden', 'entfernt auch die Notizen von diesem Gerät', button('Abmelden', signOut)))
}
$('account-open').onclick = () => showAccount()

async function newPassword() {
  const [label, password, reveal] = newPasswordField()
  show('Neues Passwort', form(async () => {
    const value = password.value
    await change('account/password', { password: value })
    await done()
    toast('Das Passwort ist geändert. Alle anderen Geräte sind abgemeldet.')
  }, label, reveal, main('Ändern')).f)
}

async function newApp() {
  const secret = await change('account/totp/begin')
  show('2FA neu verbinden', await appSteps(secret, async code => {
    await change('account/totp', { secret: secret.secret, code })
    await done()
    toast('Ab jetzt gelten die Codes der neuen App.')
  }))
}

async function signOut() {
  if (!online()) return
  await lookElsewhere()
  const unsent = unsentElsewhere() + unsentCount() + [...notes.values()].filter(n => n.isNew || n.refused || n.storing).length + (await leftovers(true)).length + waitingCount() + (await leftFiles(true)).length
  if (!confirm(unsent ? 'Auf diesem Gerät liegen Änderungen, die noch nicht auf dem Server sind. Beim Abmelden gehen sie verloren. Trotzdem abmelden?'
    : 'Abmelden und die Notizen von diesem Gerät entfernen? Auf dem Server bleiben sie.')) return
  try {
    // From now on the server answers this browser that it has to delete its copy, should it not get to it now.
    await post('logout')
    await forgetDevice()
  } catch (error) { toast(say(error)) }
}
