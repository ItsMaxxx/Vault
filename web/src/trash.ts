import { baseName, folderOf } from './notes'
import { ask, get, whenBack } from './server'
import { request } from './sync'
import { $, button, chosen, count, date, day, el, explain, info, online, same, showInfo, sure, toast } from './ui'
import { settings } from './views'

// Deleted notes: docs/speichern-und-abgleich.md, "Papierkorb".

/** `marks`: how many states it belongs to. As long as there is one it stays, so nobody knows until when. */
interface Deleted { id: string; path: string; at: number; until: number | null; marks: number }

export async function restore(id: string) {
  if (await ask('restore', id)) settings.openNote(id)
}

/** True for one note and for many. */
const forGood = [
  'Festgehaltene Stände bringen sie danach nicht zurück. Bilder und andere Anhänge bleiben im Ordner liegen.',
  'Geräte ohne Verbindung entfernen sie, sobald sie wieder verbunden sind. Hat dort jemand weitergeschrieben und noch nichts davon gesendet, geht das nicht verloren: Dann kommt die Notiz mit diesem Text zurück.',
  'Backups und Sicherungskopien der Datenbank enthalten sie noch, bis diese ablaufen.'
]

async function purge(note: Deleted) {
  const still = same(info)
  if (!online() || !await sure('Endgültig löschen?', 'Endgültig löschen',
    `„${baseName(note.path)}“ lässt sich danach nicht wiederherstellen. Der Text und der ganze Verlauf sind dann weg.`,
    ...note.marks ? [`Sie gehört zu ${count(note.marks, 'festgehaltenen Stand', 'festgehaltenen Ständen')} und fehlt dann auch dort.`] : [], ...forGood)) return
  if (!await ask('purge', note.id)) return
  await show(still)
  toast(`„${baseName(note.path)}“ ist endgültig gelöscht.`)
}

async function empty(left: Map<Deleted, HTMLElement>, stay: number, b: HTMLButtonElement) {
  const still = same(info)
  const all = left.size
  if (!online() || !await sure('Papierkorb leeren?', 'Papierkorb leeren',
    `${count(all, 'Notiz wird', 'Notizen werden')} endgültig gelöscht, mit Text und Verlauf. Das lässt sich nicht rückgängig machen.`,
    ...stay ? [`${count(stay, 'Notiz bleibt, denn sie gehört', 'Notizen bleiben, denn sie gehören')} zu einem festgehaltenen Stand.`] : [], ...forGood)) return
  b.disabled = true
  let done = 0
  for (const [note, row] of [...left]) {
    b.textContent = `Gelöscht: ${done} von ${all} …`
    const { refused } = await request('purge', note.id)
    // Somebody has just brought it back or was faster.
    if (refused && refused !== 'not_deleted' && refused !== 'unknown') {
      b.disabled = false
      b.textContent = 'Papierkorb leeren'
      if (refused === 'lost' || refused === 'offline') toast(`${done} von ${count(all, 'Notiz', 'Notizen')} gelöscht, dann ist die Verbindung abgebrochen.`)
      else explain(refused)
      // The list may still have the last one, although it is gone.
      if (await whenBack(() => still() && !b.disabled)) await show(still)
      return
    }
    if (!refused) done++
    left.delete(note)
    row.remove()
  }
  await show(still)
  if (done === all) toast(stay ? `${count(done, 'Notiz ist', 'Notizen sind')} endgültig gelöscht.` : 'Der Papierkorb ist leer.')
}

async function show(still = chosen(info)) {
  const list: Deleted[] | undefined = await (await get('trash'))?.json()
  if (!list || !still()) return
  const rows = new Map(list.map(d => [d, el('div', 'row wide',
    el('span', '', el('span', '', baseName(d.path)),
      el('span', 'muted', [folderOf(d.path), `gelöscht ${date(d.at)}`].filter(Boolean).join(' · ')),
      el('span', 'muted', d.until === null ? 'bleibt, weil ein festgehaltener Stand sie braucht' : `wird am ${day(d.until)} endgültig gelöscht`)),
    el('div', 'actions', button('Wiederherstellen', () => restore(d.id)), button('Endgültig löschen', () => purge(d))))]))
  // What a state needs only goes one by one, or when the state is deleted.
  const free = new Map([...rows].filter(([d]) => d.until !== null))
  const all = button('Papierkorb leeren', () => empty(free, rows.size - free.size, all))
  showInfo('Papierkorb',
    el('p', 'muted', list.length ? 'Gelöschte Notizen bleiben 30 Tage hier. Danach löscht Vault sie endgültig. Was zu einem festgehaltenen Stand gehört, bleibt, bis du den Stand löschst.' : 'Der Papierkorb ist leer. Gelöschte Notizen bleiben 30 Tage hier.'),
    ...rows.values(),
    ...free.size ? [el('div', 'actions end', all)] : [])
}
$('trash-open').onclick = () => show()
