import { notes, sync } from './sync'
import { $, dialogOpen } from './ui'

// The browser opens the page as it was stored last, so that it also opens without a connection, and fetches a newer one meanwhile.
// Whoever has not touched anything yet gets that at once. Everybody else gets a button, because loading again takes the cursor away.

let touched = false
for (const type of ['pointerdown', 'keydown', 'wheel']) addEventListener(type, () => { touched = true }, { capture: true, once: true, passive: true })
const button = $('update')
button.onclick = () => location.reload()

/** Without HTTPS or if the browser forbids it there is no service worker; then the page only opens with a connection. */
const worker = navigator.serviceWorker
/** Without one the page has just come from the server. */
let before = worker?.controller
worker?.addEventListener('controllerchange', () => {
  if (before && !touched && !dialogOpen() && ![...notes.values()].some(n => n.storing)) location.reload()
  else button.hidden = !before
  before = worker.controller
})
const registered = worker?.register('/sw.js').catch(console.warn)

/** A page that stays open for days would not notice. The server comes back with a new version after a restart. */
let online = false
export function lookForUpdate() {
  if (online === (sync.state === 'online')) return
  online = !online
  if (online) registered?.then(r => r?.update()).catch(() => {})
}
