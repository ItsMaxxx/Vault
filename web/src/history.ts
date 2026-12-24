import { NOW, openCompare, Side, showPair } from './compare'
import { baseName, stem } from './notes'
import { place } from './place'
import { ask, get } from './server'
import { Note, notes, textNow } from './sync'
import { $, button, count, date, el, info, online, showInfo, sure, toast, uncover } from './ui'
import { By, textAndWriters, writer } from './writers'

// The versions of a note: docs/speichern-und-abgleich.md, "Verlauf".

interface Version { id: number; at: number; kind: string; path: string; step?: number; by: By[] }
export interface Renaming { step: number; at: number; kind: 'rename' | 'undo'; from: string; to: string; links: number; notes: number; undone: boolean }
type Entry = Version | Renaming & { id?: undefined; by: By[] }

const reasons: Record<string, string> = {
  import: 'Aus dem Ordner eingelesen',
  edit: 'Geschrieben',
  outside: 'Vor einer Änderung im Ordner',
  delete: 'Vor dem Löschen',
  revert: 'Vor dem Wiederherstellen einer Fassung',
  mark: 'Stand des Vaults festgehalten',
  links: 'Links angepasst',
  reset: 'Vault zurückgesetzt'
}
/** An older server kept the text from before the links were adapted. */
const reason = (v: Version) => v.kind === 'links' && !v.step ? 'Vor dem Anpassen von Links' : reasons[v.kind] ?? 'Geändert'

export const nowOf = (note: Note): Side => ({ name: NOW, ...textAndWriters(note) })
export const textOfVersion = async (rev: number) => (await get(`revisions/${rev}`))?.text()

// --- Renamings

export const renamed = (r: Renaming) => `${r.kind === 'undo' ? 'Umbenennen zurückgenommen' : 'Umbenannt'}: „${stem(r.from)}“ → „${stem(r.to)}“`
export const relinked = (r: Renaming) => r.links ? `${count(r.links, 'Link', 'Links')} in ${count(r.notes, 'Notiz', 'Notizen')} angepasst` : ''
/** Takes back a renaming together with its links. Possible as long as the note still has that name. */
export function undoButton(note: Note | undefined, r: Renaming, done: () => void): HTMLElement {
  if (r.undone) return el('span', 'muted', 'rückgängig gemacht')
  if (note?.path !== r.to) return el('span', '')
  return button('Rückgängig', async () => {
    if (!online()) return
    const links = r.links ? `${count(r.links, 'Link', 'Links')} in ${count(r.notes, 'Notiz', 'Notizen')} ${r.links === 1 ? 'wird' : 'werden'} mit zurückgeändert.` : 'Links zu ihr waren nicht betroffen.'
    if (!await sure('Umbenennen rückgängig machen?', 'Rückgängig machen', `Die Notiz heißt dann wieder „${stem(r.from)}“. ${links}`, 'Ihr Text bleibt sonst, wie er ist.')) return
    if (!await ask('undo', note.id, { step: r.step })) return
    toast(`Die Notiz heißt wieder „${stem(r.from)}“.`)
    done()
  })
}

// --- The list

function dayOf(ms: number) {
  const from = (days: number) => { const d = new Date(); d.setDate(d.getDate() - days); return d.toDateString() }
  const then = new Date(ms)
  return then.toDateString() === from(0) ? 'Heute' : then.toDateString() === from(1) ? 'Gestern'
    : then.toLocaleDateString('de', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
}
const time = (ms: number) => new Date(ms).toLocaleTimeString('de', { timeStyle: 'short' })
const writersOf = (by: By[]) => [...new Set(by.map(b => writer(b)))].filter(Boolean).join(' · ')

/** Entries that are drawn in one go. */
const AT_ONCE = 100

/** `again`: only if the window was not closed in the meantime. */
async function show(note: Note, again = false) {
  const all: Entry[] | undefined = await (await get(`docs/${note.id}/revisions`))?.json()
  if (!all || again && !info.open) return
  const versions = all.filter(e => e.id !== undefined)
  let lastDay = ''
  const row = (e: Entry) => {
    const rows = []
    if (dayOf(e.at) !== lastDay) rows.push(el('h2', '', lastDay = dayOf(e.at)))
    if (e.id === undefined) {
      rows.push(el('div', 'row renamed', el('span', '', el('span', '', `${time(e.at)} · ${renamed(e)}`), el('span', 'muted', [relinked(e), writersOf(e.by)].filter(Boolean).join(' · '))),
        undoButton(note, e, () => show(notes.get(note.id) ?? note, true))))
      return rows
    }
    const b = button('', () => open(note, versions, versions.indexOf(e)))
    b.ariaHasPopup = 'dialog'
    b.append(el('span', '', `${time(e.at)} · ${reason(e)}`), el('span', 'muted', e.kind === 'import' ? '' : writersOf(e.by)))
    return [...rows, b]
  }
  const draw = (from: number): HTMLElement[] => {
    const rows = all.slice(from, from + AT_ONCE).flatMap(row)
    if (all.length <= from + AT_ONCE) return rows
    const more = button('Ältere anzeigen', () => { const next = draw(from + AT_ONCE); more.replaceWith(...next); next.find(e => e.matches('button'))?.focus() })
    more.className = 'fold'
    return [...rows, more]
  }
  showInfo(`Verlauf: ${baseName(note.path)}`,
    el('p', 'muted', all.length ? 'Wähle eine Fassung, um zu sehen, was sich seitdem geändert hat. Neue Fassungen entstehen von selbst, sobald du eine Weile nichts schreibst.'
      : 'Es gibt noch keine Fassung. Die erste entsteht von selbst, sobald du eine Weile nichts schreibst.'),
    el('div', 'versions', ...draw(0)))
}
$('history-open').onclick = () => {
  const note = notes.get(place().note)
  if (note) void show(note)
}

// --- One version

async function open(note: Note, versions: Version[], index: number) {
  const texts = new Map<number, string>()
  /** That of a version of this note. Nothing if it cannot be read, then that is on the screen. */
  const side = async (v: Version): Promise<Side | undefined> => {
    const text = texts.get(v.id) ?? await textOfVersion(v.id)
    if (text === undefined) return
    texts.set(v.id, text)
    return { name: date(v.at), text }
  }
  const version = versions[index]
  const chosen = await side(version)
  // Closed while waiting.
  if (!chosen || !info.open) return

  const select = el('select', '')
  const option = (value: string, text: string) => Object.assign(el('option', '', text), { value })
  const others = el('optgroup', '', ...versions.flatMap((v, i) => i === index ? [] : [option(String(i), `${date(v.at)} · ${reason(v)}`)]))
  others.label = 'Andere Fassungen'
  select.append(option('now', 'dem Text von jetzt'), ...versions[index + 1] ? [option('before', 'der Fassung davor')] : [], ...versions.length > 1 ? [others] : [])
  const back = button('Diese Fassung wiederherstellen', async () => {
    if (!await ask('revert', note.id, { rev: version.id })) return
    await uncover(0)
    toast(`Die Fassung vom ${date(version.at)} ist wieder da. Der Text davor steht im Verlauf.`)
  })
  back.className = 'main'
  back.hidden = textNow(note) === chosen.text

  let last = 'now'
  let turn = 0
  const pair = async () => {
    if (select.value === 'now') return { older: chosen, newer: nowOf(note), chosen, same: versions[index + 1] && 'Was in dieser Fassung neu war, zeigt der Vergleich mit der Fassung davor.' }
    const i = select.value === 'before' ? index + 1 : Number(select.value)
    const other = await side(versions[i])
    // The older one always comes first, so that new is what has been added.
    return other && (i > index ? { older: other, newer: chosen, chosen } : { older: chosen, newer: other, chosen })
  }
  select.onchange = async () => {
    const mine = ++turn
    const next = await pair()
    if (mine !== turn) return
    if (next) { last = select.value; showPair(next) }
    else select.value = last
  }
  openCompare(`${baseName(note.path)}, Fassung vom ${date(version.at)}`, [el('label', 'with', 'Vergleichen mit', select), back], (await pair())!)
}
