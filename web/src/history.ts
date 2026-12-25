import { nowOf, openCompare, Side, showPair } from './compare'
import { baseName, stem } from './notes'
import { place } from './place'
import { ask, get } from './server'
import { fetchText, Note, notes, sync, textNow } from './sync'
import { $, button, chosen, count, date, el, info, notHere, online, same, showInfo, sure, toast, uncover } from './ui'
import { By, writer } from './writers'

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
  links_before: 'Vor dem Anpassen von Links',
  reset: 'Vault zurückgesetzt'
}
const reason = (v: Version) => reasons[v.kind] ?? 'Geändert'

export const textOfVersion = async (rev: number) => (await get(`revisions/${rev}`))?.text()

// --- Renamings

export const renamed = (r: Renaming) => `${r.kind === 'undo' ? 'Umbenennen zurückgenommen' : 'Umbenannt'}: „${stem(r.from)}“ → „${stem(r.to)}“`
export const relinked = (r: Pick<Renaming, 'links' | 'notes'>) => r.links ? `${count(r.links, 'Link', 'Links')} in ${count(r.notes, 'Notiz', 'Notizen')} angepasst` : ''
/** Takes back a renaming together with its links. Possible as long as the note still has that name. */
export function undoButton(note: Note | undefined, r: Renaming, done: (still: () => boolean) => void): HTMLElement {
  if (r.undone) return el('span', 'muted', 'rückgängig gemacht')
  if (note?.path !== r.to) return el('span', '')
  return button('Rückgängig', async () => {
    const still = same(info)
    if (!online()) return
    if (!await sure('Umbenennen rückgängig machen?', 'Rückgängig machen',
      `Die Notiz heißt dann wieder „${stem(r.from)}“. Alle Links zu ihr werden mit zurückgeändert, auch später dazugekommene.`, 'Ihr Text bleibt sonst, wie er ist.')) return
    const answer = await ask('undo', note.id, { step: r.step })
    if (!answer) return
    const { links = 0, notes = 0 } = answer
    toast([`Die Notiz heißt wieder „${stem(r.from)}“.`, links ? `${relinked({ links, notes })}.` : ''].filter(Boolean).join(' '))
    done(still)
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
/** Whoever wrote what a version has did not have to do with the reason for it: somebody else may have deleted the note. */
function about(v: Version) {
  const by = v.kind === 'import' ? '' : writersOf(v.by)
  return by && !v.step && v.kind !== 'edit' ? `geschrieben: ${by}` : by
}

/** Entries that are drawn in one go. */
const AT_ONCE = 100

async function show(note: Note, still = chosen(info)) {
  const all: Entry[] | undefined = await (await get(`docs/${note.id}/revisions`))?.json()
  if (!all || !still()) return
  const versions = all.filter(e => e.id !== undefined)
  let lastDay = ''
  const row = (e: Entry) => {
    const rows = []
    if (dayOf(e.at) !== lastDay) rows.push(el('h2', '', lastDay = dayOf(e.at)))
    if (e.id === undefined) {
      rows.push(el('div', 'row renamed', el('span', '', el('span', '', `${time(e.at)} · ${renamed(e)}`), el('span', 'muted', [relinked(e), writersOf(e.by)].filter(Boolean).join(' · '))),
        undoButton(note, e, still => show(notes.get(note.id) ?? note, still))))
      return rows
    }
    const b = button('', () => open(note, versions, versions.indexOf(e)))
    b.ariaHasPopup = 'dialog'
    b.append(el('span', '', `${time(e.at)} · ${reason(e)}`), el('span', 'muted', about(e)))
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

async function open(first: Note, versions: Version[], index: number) {
  const still = chosen(info)
  /** It may have been deleted and have come back since then. */
  const now = () => notes.get(first.id) ?? first
  if (!now().loaded && !(sync.lean && await fetchText(now()))) return toast(sync.lean ? notHere('Diese Notiz') : 'Diese Notiz wird noch geladen.')
  const texts = new Map<number, string>()
  /** That of a version of this note. Nothing if it cannot be read, then that is on the screen. */
  const side = async (v: Version): Promise<Side | undefined> => {
    const text = texts.get(v.id) ?? await textOfVersion(v.id)
    if (text === undefined) return
    texts.set(v.id, text)
    return { name: nameOf(v), text }
  }
  /** Says as exactly as necessary when it was made. */
  const nameOf = (v: Version) => {
    const alike = (ms: number) => versions.some(o => o !== v && Math.floor(o.at / ms) === Math.floor(v.at / ms))
    if (!alike(60_000)) return date(v.at)
    const exact = new Date(v.at).toLocaleString('de', { dateStyle: 'medium', timeStyle: 'medium' })
    return alike(1000) ? `${exact} (${reason(v)})` : exact
  }
  const version = versions[index]
  const picked = await side(version)
  if (!picked || !still()) return

  const select = el('select', '')
  const option = (value: string, text: string) => Object.assign(el('option', '', text), { value })
  const others = el('optgroup', '', ...versions.flatMap((v, i) => i === index ? [] : [option(String(i), `${date(v.at)} · ${reason(v)}`)]))
  others.label = 'Andere Fassungen'
  select.append(option('now', 'dem Text von jetzt'), ...versions[index + 1] ? [option('before', 'der Fassung davor')] : [], ...versions.length > 1 ? [others] : [])
  const back = button('Diese Fassung wiederherstellen', async () => {
    if (!await ask('revert', first.id, { rev: version.id })) return
    await uncover(0)
    toast(`Die Fassung vom ${date(version.at)} ist wieder da. Der Text davor steht im Verlauf.`)
  })
  back.className = 'main'
  // One that has just come back is still on its way.
  const look = () => { if (now().loaded) back.hidden = notes.has(first.id) && textNow(now()) === picked.text }
  look()

  let last = 'now'
  let turn = 0
  const pair = async () => {
    if (select.value === 'now' && !now().loaded && !await fetchText(now())) return void toast(notHere('Diese Notiz'))
    if (select.value === 'now') return { older: picked, newer: nowOf(now()), chosen: picked, same: versions[index + 1] && 'Was in dieser Fassung neu war, zeigt der Vergleich mit der Fassung davor.' }
    const i = select.value === 'before' ? index + 1 : Number(select.value)
    const other = await side(versions[i])
    // The older one always comes first, so that new is what has been added.
    return other && (i > index ? { older: other, newer: picked, chosen: picked } : { older: picked, newer: other, chosen: picked })
  }
  select.onchange = async () => {
    const mine = ++turn
    const next = await pair()
    if (mine !== turn) return
    if (next) { last = select.value; showPair(next) }
    else select.value = last
  }
  openCompare(`${baseName(first.path)}, Fassung vom ${picked.name}`, [el('label', 'with', 'Vergleichen mit', select), back], (await pair())!, look)
}
