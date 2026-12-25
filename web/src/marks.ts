import { NOW, nowOf, openCompare } from './compare'
import { relinked, renamed, Renaming, textOfVersion, undoButton } from './history'
import { baseName, stem } from './notes'
import { change, get, sent, whenBack } from './server'
import { fetchText, notes, sync } from './sync'
import { $, askName, button, chosen, count, date, drop, el, explain, fill, info, notHere, online, same, showInfo, sure, toast, uncover } from './ui'

// Named states of the whole vault: docs/speichern-und-abgleich.md, "Stände".

interface Mark { id: number; name: string; at: number; auto: boolean; notes: number; missing: number }
/** The version with the text of that state. Without a number it was empty. */
interface Then { id: string; path: string; rev: number | null }
interface Changes { changed: Then[]; back: Then[]; trash: { id: string; path: string }[]; renamed: { id: string; from: string; to: string }[]; missing: number; seq: number }
type Step = Omit<Renaming, 'kind' | 'step'> & { id: number; kind: 'rename' | 'undo' | 'reset'; mark?: number; doc?: string }

const dialog = $<HTMLDialogElement>('state')
$('state-close').onclick = () => drop(dialog)

/** Steps that are drawn in one go. */
const AT_ONCE = 10

async function show(still = chosen(info)) {
  const marks: Mark[] | undefined = await (await get('marks'))?.json()
  const steps: Step[] | undefined = marks && await (await get('steps'))?.json()
  if (!marks || !steps || !still()) return
  const input = el('input', '')
  Object.assign(input, { required: true, maxLength: 100, autocomplete: 'off', placeholder: 'zum Beispiel: Vor dem Aufräumen' })
  const keep = el('button', 'main', 'Festhalten')
  const form = el('form', 'keep', el('label', '', 'Name für den Stand von jetzt', input), keep)
  form.onsubmit = async e => {
    e.preventDefault()
    const name = input.value.trim()
    if (keep.disabled || !name) return
    keep.disabled = true
    const still = same(info)
    const made = await change('marks', { name })
    keep.disabled = false
    if (!made) return
    await show(still)
    toast(`„${name}“ ist festgehalten.`)
  }
  const list = (from: number): HTMLElement[] => {
    const rows = steps.slice(from, from + AT_ONCE).map(s => stepRow(s, marks))
    if (steps.length <= from + AT_ONCE) return rows
    const more = button('Ältere anzeigen', () => { const next = list(from + AT_ONCE); more.replaceWith(...next); next[0].querySelector('button')?.focus() })
    more.className = 'fold'
    return [...rows, more]
  }
  showInfo('Verlauf des Vaults',
    el('p', 'muted', 'Ein Stand hält alle Notizen fest, wie sie gerade sind. Später kannst du damit vergleichen oder den ganzen Vault darauf zurücksetzen. Stände bleiben, bis du sie löschst, und solange bleiben auch gelöschte Notizen daraus im Papierkorb. Nur was du dort selbst endgültig löschst, kommt nicht zurück. Bilder und andere Anhänge gehören nicht dazu.'),
    form,
    el('h2', '', 'Festgehaltene Stände'),
    ...marks.length ? marks.map(m => {
      const b = button('Vergleichen', () => open(m))
      b.ariaLabel = `Vergleichen: ${m.name}`
      b.ariaHasPopup = 'dialog'
      return el('div', 'row', el('span', '', el('span', '', m.name), el('span', 'muted', about(m))), b)
    }) : [el('p', 'muted', 'Noch keiner.')],
    el('h2', '', 'Umbenannt und zurückgesetzt'),
    ...steps.length ? list(0) : [el('p', 'muted', 'Noch nichts.')])
}
$('vault-history').onclick = () => show()

const about = (m: Mark) => [date(m.at), count(m.notes, 'Notiz', 'Notizen'), m.auto ? 'von selbst festgehalten' : ''].filter(Boolean).join(' · ')

function stepRow(s: Step, marks: Mark[]): HTMLElement {
  const row = (title: string, more: string, action: HTMLElement) => el('div', 'row', el('span', '', el('span', '', title), el('span', 'muted', [date(s.at), more].filter(Boolean).join(' · '))), action)
  if (s.kind !== 'reset') {
    const r = { ...s, kind: s.kind, step: s.id }
    return row(renamed(r), relinked(r), undoButton(notes.get(s.doc ?? ''), r, show))
  }
  const before = marks.find(m => m.id === s.mark)
  return row(`Zurückgesetzt auf „${s.to}“`, count(s.notes, 'Notiz', 'Notizen'),
    s.undone ? el('span', 'muted', 'rückgängig gemacht') : before ? button('Rückgängig', () => reset(before)) : el('span', ''))
}

// --- One state

const changesOf = async (mark: number): Promise<Changes | undefined> => (await get(`marks/${mark}/changes`))?.json()

async function open(mark: Mark) {
  const still = chosen(info)
  const now = await changesOf(mark.id)
  if (!now || !still()) return
  const section = (title: string, what: string, rows: HTMLElement[]) => rows.length ? [el('h2', '', `${title} (${rows.length})`), el('p', 'muted', what), el('div', 'versions', ...rows)] : []
  const entry = (path: string, onclick: () => void) => {
    const b = button(stem(path), onclick)
    b.ariaHasPopup = 'dialog'
    return b
  }
  const sections = [
    ...section('Text geändert', 'Wähle eine Notiz, um den Unterschied zu sehen.', now.changed.map(n => entry(n.path, () => compare(mark, n)))),
    ...section('Seither gelöscht', 'Beim Zurücksetzen kommen sie wieder.', now.back.map(n => entry(n.path, () => compare(mark, n)))),
    ...section('Seither neu', 'Beim Zurücksetzen kommen sie in den Papierkorb.', now.trash.map(n => entry(n.path, () => compare(mark, n)))),
    ...section('Seither umbenannt', 'Beim Zurücksetzen heißen sie wieder wie damals.', now.renamed.map(n => el('div', 'row', `„${stem(n.to)}“ → „${stem(n.from)}“`)))
  ]
  const rename = button('Umbenennen', async () => {
    const [still, here] = [same(info), same(dialog)]
    if (!online()) return
    const name = await askName('Stand umbenennen', 'Umbenennen', mark.name, undefined, 'Höchstens 100 Zeichen.')
    if (!name || name === mark.name || !await change(`marks/${mark.id}`, { name })) return
    if (here()) drop(dialog)
    await show(still)
  })
  const remove = button('Stand löschen', async () => {
    const [still, here] = [same(info), same(dialog)]
    if (!online() || !await sure('Stand löschen?', 'Stand löschen', `Auf „${mark.name}“ kannst du den Vault danach nicht mehr zurücksetzen.`, 'Die Notizen und ihr Verlauf bleiben, wie sie sind. Liegt eine davon im Papierkorb und braucht sie kein anderer Stand, gilt für sie wieder die Frist dort, mindestens aber 7 Tage.')) return
    if (!await change(`marks/${mark.id}`, undefined, 'DELETE')) return
    if (here()) drop(dialog)
    await show(still)
  })
  const back = button('Vault zurücksetzen …', () => reset(mark))
  back.className = 'main'
  back.hidden = !sections.length
  fill(dialog, mark.name,
    el('p', 'muted', about(mark)),
    ...lost(now.missing),
    el('p', '', sections.length ? 'Das hat sich seither geändert:' : now.missing ? 'Sonst hat sich seither nichts geändert.' : 'Seither hat sich nichts geändert.'),
    ...sections,
    el('div', 'actions end', remove, rename, back))
  dialog.scrollTop = 0
}
const lost = (n: number) => n ? [el('p', '', `${count(n, 'Notiz', 'Notizen')} von damals ${n === 1 ? 'lässt' : 'lassen'} sich nicht zurückholen, zum Beispiel weil ${n === 1 ? 'sie' : 'einige'} inzwischen endgültig gelöscht ${n === 1 ? 'wurde' : 'wurden'}.`)] : []

/** Shows one note: as it was in that state, and as it is now. */
async function compare(mark: Mark, { id, path, rev }: Partial<Then> & { id: string; path: string }) {
  const still = chosen(dialog)
  const note = notes.get(id)
  if (note && !note.loaded && !(sync.lean && await fetchText(note))) return toast(sync.lean ? notHere('Diese Notiz') : 'Diese Notiz wird noch geladen.')
  const text = rev ? await textOfVersion(rev) : ''
  if (text === undefined || !still()) return
  const older = { name: `„${mark.name}“`, text }
  const newer = note ? nowOf(note) : { name: NOW, text: '' }
  openCompare(baseName(path), [], { older, newer, chosen: rev === undefined ? newer : older,
    hint: rev === undefined ? 'Diese Notiz gab es damals noch nicht.' : note ? undefined : 'Diese Notiz ist inzwischen gelöscht.' })
}

async function reset(mark: Mark) {
  const [inState, inList, still, listed] = [dialog.open, info.open, same(dialog), same(info)]
  // What the window shows may be from a while ago.
  const now = await changesOf(mark.id)
  if (!now) return
  const n = (list: unknown[], one: string, many: string) => list.length ? [`• ${count(list.length, one, many)}.`] : []
  const what = [
    ...n(now.changed, 'Notiz bekommt ihren Text von damals', 'Notizen bekommen ihren Text von damals'),
    ...n(now.back, 'gelöschte Notiz kommt zurück', 'gelöschte Notizen kommen zurück'),
    ...n(now.trash, 'Notiz kommt in den Papierkorb, weil es sie damals noch nicht gab', 'Notizen kommen in den Papierkorb, weil es sie damals noch nicht gab'),
    ...n(now.renamed, 'Notiz heißt wieder wie damals', 'Notizen heißen wieder wie damals')
  ]
  if (!what.length) return toast(now.missing ? `Sonst ist alles schon wie in diesem Stand. ${lost(now.missing)[0].textContent}` : 'Dieser Stand ist genau der von jetzt.')
  if (!await sure(`Auf „${mark.name}“ zurücksetzen?`, 'Zurücksetzen', what.join('\n'), ...lost(now.missing).map(p => p.textContent!),
    'Bilder und andere Anhänge bleiben, wie sie sind.',
    'Der Stand von jetzt wird vorher festgehalten. Du kannst das Zurücksetzen also später rückgängig machen, solange du diesen Stand nicht löschst.')) return
  const done = await change(`marks/${mark.id}/reset`)
  if (!done) {
    // Perhaps only the answer got lost. Then the window shows it.
    if (inState) { if (await whenBack(still)) await open(mark) } else if (inList && await whenBack(listed)) await show(listed)
    return
  }
  await uncover(0)
  toast(`Der Vault ist auf „${mark.name}“ zurückgesetzt.`, 'Rückgängig', () => undo(done))
}

/** Takes a reset back that was done a moment ago. */
async function undo({ mark, seq }: { mark: number; seq: number }) {
  // Also what somebody has just written here.
  if (!online() || !await sent()) return
  const now = await changesOf(mark)
  if (!now) return
  if (now.seq !== seq) {
    // Somebody has gone on writing, and that would be gone as well.
    const all: Mark[] | undefined = await (await get('marks'))?.json()
    const before = all?.find(m => m.id === mark)
    return before ? reset(before) : all && explain('unknown')
  }
  if (await change(`marks/${mark}/reset`)) toast('Der Vault ist wieder wie vor dem Zurücksetzen.')
}
