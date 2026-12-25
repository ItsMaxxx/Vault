import { stem } from './notes'
import { sync } from './sync'

// What all parts of the page use: elements, messages and what lies above the page.

export const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T

/** All text from notes and names gets into the page here, never as HTML. */
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, ...children: (string | Node)[]) {
  const e = document.createElement(tag)
  e.className = className
  e.append(...children)
  return e
}
export function button(text: string, onclick: () => void) {
  const b = el('button', '', text)
  b.onclick = onclick
  return b
}
export const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`
/** The browser may forbid websites to store anything. Then only this window knows it. */
export function storage<T>(use: () => T): T | undefined {
  try { return use() } catch {}
}
export const date = (ms: number) => new Date(ms).toLocaleString('de', { dateStyle: 'medium', timeStyle: 'short' })
export const day = (ms: number) => new Date(ms).toLocaleDateString('de', { dateStyle: 'medium' })

// --- Messages

let toastTimer = 0
export function toast(text: string, action?: string, run?: () => void) {
  clearTimeout(toastTimer)
  $('toast-text').textContent = text
  $('toast-action').textContent = action ?? ''
  $('toast-action').hidden = !action
  $('toast-action').onclick = () => { $('toast').hidden = true; run?.() }
  $('toast').hidden = false
  toastTimer = window.setTimeout(() => { $('toast').hidden = true }, 8000)
}
const reasons: Record<string, string> = {
  offline: 'Das geht nur mit Verbindung zum Server.',
  signedout: 'Dafür musst du dich erst wieder anmelden.',
  lost: 'Die Verbindung ist dabei abgebrochen. Ob es geklappt hat, siehst du, sobald sie wieder da ist.',
  path_taken: 'Eine Notiz mit diesem Namen gibt es schon.',
  path_invalid: 'Dieser Name geht nicht. Nicht erlaubt sind zum Beispiel : ? * " < > | # ^ [ ]',
  renamed_since: 'Das geht nicht mehr. Die Notiz wurde inzwischen noch einmal umbenannt.',
  too_large: 'Das ist zu groß für den Server.',
  unknown: 'Das gibt es nicht mehr.',
  damaged: 'Diese Fassung ist beschädigt und lässt sich nicht mehr lesen. Andere Fassungen kannst du weiter öffnen.',
  not_deleted: 'Das geht nur im Papierkorb. Die Notiz ist inzwischen wieder da.',
  name_invalid: 'Dieser Name geht nicht. Er braucht 1 bis 100 Zeichen.',
  unsent: 'Hier Geschriebenes ist noch nicht ganz beim Server angekommen. Bitte versuche es gleich noch einmal.'
}
export const explain = (reason: string) => toast(reasons[reason === 'offline' && sync.state === 'signedout' ? 'signedout' : reason]
  ?? 'Der Server konnte das nicht ausführen.')
/** For whoever needs a text that has not come. */
export const notHere = (what: string) => `${what} ist nicht auf diesem Gerät${sync.state === 'online' ? ' und noch unterwegs. Versuche es gleich noch einmal.' : '. Zu sehen, sobald der Server erreichbar ist.'}`
export const online = () => sync.state === 'online' || void explain('offline')

// --- What lies above the page: the list on a phone, the sheet, the dialogs. Each has an entry in the history, so the back button closes it.

interface Layer { close: () => void; dialog?: HTMLDialogElement }
export const layers: Layer[] = []
/** The browser goes back a little later. Everything that changes the history waits for it. */
let traffic = Promise.resolve()
let arrived: (() => void) | undefined

export function cover(layer: Layer) {
  const depth = layers.push(layer)
  traffic = traffic.then(() => history.pushState(depth, ''))
}
export function uncover(depth: number): Promise<void> {
  const closing = layers.splice(depth).reverse()
  for (const layer of closing) layer.close()
  if (closing.length) traffic = traffic.then(() => new Promise(ok => { arrived = ok; history.go(-closing.length) }))
  return traffic
}
addEventListener('popstate', () => {
  if (arrived) { arrived(); arrived = undefined; return }
  while (layers.length > (history.state ?? 0)) layers.pop()!.close()
})
// After a reload nothing is open any more.
if (history.state) history.go(-history.state)

const dialogs = [...document.querySelectorAll('dialog')]
/** Also one that is not in `layers`, because it cannot be closed: the login. */
export const dialogOpen = () => dialogs.some(d => d.open)
/** What had the focus before a dialog opened. */
const focused = new Map<HTMLDialogElement, Element | null>()

/** Only the last open dialog in the page can be used. */
function block(closing?: HTMLDialogElement) {
  const top = dialogs.findLast(d => d.open && d !== closing)
  for (const e of [$('list'), $('content'), ...dialogs]) e.inert = top !== undefined && e !== top
}
/** Not with `showModal`: that blocks everything else in the window, also the boxes a password manager puts into the page. */
export function lift(dialog: HTMLDialogElement) {
  if (dialog.open) return
  focused.set(dialog, document.activeElement)
  dialog.inert = false
  dialog.show()
  block()
}
/** Each stands for one content of a window, or for the window being closed. */
const contents = new Map<HTMLDialogElement, object>()
/** For whoever has to wait for the server before it fills or refreshes a window. Says afterwards whether that still shows the same. */
export function same(dialog: HTMLDialogElement): () => boolean {
  const content = contents.get(dialog)
  return () => contents.get(dialog) === content
}
const choices = new Map<HTMLDialogElement, object>()
/** The same for opening something, in this window or from it: only what was chosen last counts. */
export function chosen(dialog: HTMLDialogElement): () => boolean {
  const [still, choice] = [same(dialog), {}]
  choices.set(dialog, choice)
  return () => still() && choices.get(dialog) === choice
}

/** Frees what lies below at once: the event comes later, and until then nobody could type there. */
export function drop(dialog: HTMLDialogElement) {
  contents.set(dialog, {})
  block(dialog)
  dialog.close()
}
export function openDialog(dialog: HTMLDialogElement) {
  // Closed a moment ago, and its event is still to come: what belongs to it has to go first.
  const before = dialog.open ? -1 : layers.findIndex(l => l.dialog === dialog)
  if (before >= 0) uncover(before)
  cover({ dialog, close: () => drop(dialog) })
  lift(dialog)
}
for (const dialog of dialogs) {
  dialog.addEventListener('close', () => {
    // The event comes a moment later. By then somebody may have opened it again.
    if (dialog.open) return
    block()
    // A form closes its dialog without `drop`, then the focus is still in there.
    const [before, now] = [focused.get(dialog), document.activeElement]
    if ((now === document.body || !dialog.open && dialog.contains(now)) && before instanceof HTMLElement) before.focus({ preventScroll: true })
    const depth = layers.findIndex(l => l.dialog === dialog)
    if (depth >= 0) uncover(depth)
  })
}
addEventListener('keydown', e => {
  if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || !layers.at(-1)?.dialog) return
  // The last one may be closed already, and only its event is still to come.
  const top = layers.findLastIndex(l => l.dialog?.open)
  if (top >= 0) uncover(top)
})

export const info = $<HTMLDialogElement>('info')
/** Fills a window with a title and a text, and opens it. */
export function fill(dialog: HTMLDialogElement, title: string, ...body: (string | Node)[]) {
  const content = $(`${dialog.id}-body`)
  const lost = content.contains(document.activeElement)
  $(`${dialog.id}-title`).textContent = title
  content.replaceChildren(...body)
  contents.set(dialog, {})
  if (!dialog.open) openDialog(dialog)
  // The button that was just pressed is gone, and with it the place of the keyboard.
  else if (lost) dialog.querySelector('button')!.focus({ preventScroll: true })
}
export const showInfo = (title: string, ...body: (string | Node)[]) => fill(info, title, ...body)
$('info-close').onclick = () => drop(info)

/** Asks before something that many notes feel or that nobody can take back. */
export function sure(title: string, ok: string, ...text: string[]): Promise<boolean> {
  const dialog = $<HTMLDialogElement>('sure')
  sureOk.textContent = ok
  sureOk.ariaDisabled = 'true'
  clearTimeout(sureTimer)
  sureTimer = window.setTimeout(() => { sureOk.ariaDisabled = null }, 600)
  // A message from before would cover the question, and its button belongs to something else.
  $('toast').hidden = true
  // The event of the last question may still be to come, and it must not answer this one.
  answered()
  dialog.returnValue = ''
  fill(dialog, title, ...text.map(t => el('p', '', t)))
  return new Promise(resolve => {
    answered = () => resolve(dialog.returnValue === 'ok')
    dialog.onclose = () => { if (!dialog.open) answered() }
  })
}
let answered = () => {}
$('sure-close').onclick = () => drop($<HTMLDialogElement>('sure'))
const sureOk = $('sure-ok')
let sureTimer = 0
/** The second of two quick taps lands on this button, nobody has read the question by then. A key cannot: it is on the other button. */
sureOk.onclick = e => { if (sureOk.ariaDisabled && e.detail) e.preventDefault() }

/** Asks for a name, usually of a note. Empty if somebody changed their mind. `problem` says what is wrong with a name, then the window stays. */
export function askName(title: string, ok: string, value: string, problem?: (name: string) => string | undefined,
  hint = 'Mit „Ordner/“ davor liegt die Notiz in einem Ordner.'): Promise<string> {
  const dialog = $<HTMLDialogElement>('name')
  const input = $<HTMLInputElement>('name-input')
  const wrong = $('name-problem')
  const name = () => stem(input.value.trim())
  $('name-title').textContent = title
  $('name-ok').textContent = ok
  $('name-hint').textContent = hint
  input.value = value
  wrong.hidden = true
  dialog.returnValue = ''
  openDialog(dialog)
  input.focus()
  dialog.querySelector('form')!.onsubmit = e => {
    const why = problem?.(name())
    wrong.textContent = why ?? ''
    wrong.hidden = !why
    if (why) e.preventDefault()
  }
  return new Promise(resolve => {
    dialog.onclose = () => { if (!dialog.open) resolve(dialog.returnValue && name()) }
  })
}
$('name-close').onclick = () => drop($<HTMLDialogElement>('name'))
