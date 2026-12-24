import { baseName, folderOf } from './notes'
import { ask, get } from './server'
import { request } from './sync'
import { $, button, count, date, day, el, explain, info, online, showInfo, sure, toast } from './ui'
import { settings } from './views'

// Deleted notes: docs/speichern-und-abgleich.md, "Papierkorb".

interface Deleted { id: string; path: string; at: number; until: number }

export async function restore(id: string) {
  if (await ask('restore', id)) settings.openNote(id)
}

/** True for one note and for many. */
const forGood = [
  'Geräte ohne Verbindung entfernen sie, sobald sie wieder verbunden sind. Hat dort jemand weitergeschrieben und noch nichts davon gesendet, geht das nicht verloren: Dann kommt die Notiz mit diesem Text zurück.',
  'Backups und Sicherungskopien der Datenbank enthalten sie noch, bis diese ablaufen.'
]

async function purge(note: Deleted) {
  if (!online() || !await sure('Endgültig löschen?', 'Endgültig löschen',
    `„${baseName(note.path)}“ lässt sich danach nicht wiederherstellen. Der Text und der ganze Verlauf sind dann weg.`, ...forGood)) return
  if (!await ask('purge', note.id)) return
  await show(true)
  toast(`„${baseName(note.path)}“ ist endgültig gelöscht.`)
}

async function empty(list: Deleted[], b: HTMLButtonElement) {
  if (!online() || !await sure('Papierkorb leeren?', 'Papierkorb leeren',
    `${count(list.length, 'Notiz wird', 'Notizen werden')} endgültig gelöscht, mit Text und Verlauf. Das lässt sich nicht rückgängig machen.`,
    ...forGood)) return
  b.disabled = true
  let done = 0
  for (const { id } of list) {
    b.textContent = `Gelöscht: ${done} von ${list.length} …`
    const { refused } = await request('purge', id)
    // Somebody has just brought it back or was faster.
    if (refused === 'not_deleted' || refused === 'unknown') continue
    if (refused) { explain(refused); break }
    done++
  }
  await show(true)
  if (done === list.length) toast('Der Papierkorb ist leer.')
}

/** `again`: only if the window was not closed in the meantime. */
async function show(again = false) {
  const list: Deleted[] | undefined = await (await get('trash'))?.json()
  if (!list || again && !info.open) return
  const all = button('Papierkorb leeren', () => empty(list, all))
  showInfo('Papierkorb',
    el('p', 'muted', list.length ? 'Gelöschte Notizen bleiben 30 Tage hier. Danach löscht Vault sie endgültig.' : 'Der Papierkorb ist leer. Gelöschte Notizen bleiben 30 Tage hier.'),
    ...list.map(d => el('div', 'row wide',
      el('span', '', el('span', '', baseName(d.path)),
        el('span', 'muted', [folderOf(d.path), `gelöscht ${date(d.at)}`].filter(Boolean).join(' · ')),
        el('span', 'muted', `wird am ${day(d.until)} endgültig gelöscht`)),
      el('div', 'actions', button('Wiederherstellen', () => restore(d.id)), button('Endgültig löschen', () => purge(d))))),
    ...list.length ? [el('div', 'actions end', all)] : [])
}
$('trash-open').onclick = () => show()
