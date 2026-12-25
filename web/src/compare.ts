import { compareTexts, Line, Part } from './diff'
import { fetchText, Note, notes, onNames, onText, textNow } from './sync'
import { $, button, count, date, drop, el, fill, notHere, storage, toast } from './ui'
import { textAndWriters, Written } from './writers'

// The window that shows what is different between two texts of a note, or one of them as it is.

export interface Side {
  name: string
  text: string
  writers?: () => Promise<Written[] | undefined>
  /** The text of now, which goes on changing. */
  note?: string
}
interface Pair {
  older: Side
  newer: Side
  /** The one somebody has chosen, for „Nur Text“. */
  chosen: Side
  /** What there is to know before reading, for example that the note is deleted now. */
  hint?: string
  /** What helps if both are the same. */
  same?: string
  parts?: Part[]
  written?: Written[]
}

export const NOW = 'jetzt'
export const nowOf = (note: Note): Side => ({ name: NOW, note: note.id, ...textAndWriters(note) })

const dialog = $<HTMLDialogElement>('compare')
const body = $('compare-body')
const wide = matchMedia('(min-width: 900px)')
const box = $('compare-who').querySelector('input')!
const views = { under: $('compare-under'), beside: $('compare-beside'), text: $('compare-text') }
type View = keyof typeof views
let view: View = 'under'
let pair: Pair | undefined
/** Whoever chooses again before the answer has come wants only the last one. */
let turn = 0

const chosenView = (): View => storage(() => localStorage.getItem('compare')) === 'beside' ? 'beside' : 'under'
/** `changed`: called when any note has another text or is gone. */
export function openCompare(title: string, tools: HTMLElement[], first: Omit<Pair, 'parts' | 'written'>, changed = () => {}) {
  view = chosenView()
  onChange = changed
  $('compare-tools').replaceChildren(...tools)
  showPair(first)
  fill(dialog, title, ...body.childNodes)
  dialog.scrollTop = 0
}
export function showPair({ older, newer, chosen, hint, same }: Omit<Pair, 'parts' | 'written'>) {
  pair = { older, newer, chosen, hint, same }
  look()
  void draw()
}

// Whoever reads does not want everything to move, so the window only says that it is not up to date any more.
const stale = $('compare-stale')
let onChange = () => {}
let looking = 0
function look() {
  const id = pair?.newer.note
  const note = notes.get(id ?? '')
  // It has just come back and is still on its way.
  if (note && !note.loaded) return
  stale.hidden = !id || note !== undefined && textNow(note) === pair!.newer.text
  stale.querySelector('button')!.hidden = !note
  stale.querySelector('span')!.textContent = stale.hidden ? '' : note ? 'Der Text hat sich inzwischen geändert.' : 'Diese Notiz ist inzwischen gelöscht.'
}
const soon = () => { if (pair) looking ||= window.setTimeout(() => { looking = 0; if (pair) { look(); onChange() } }, 300) }
onText.add(soon)
onNames.add(soon)
stale.querySelector('button')!.onclick = async () => {
  const note = notes.get(pair?.newer.note ?? '')
  if (note && !note.loaded && !await fetchText(note)) return toast(notHere('Diese Notiz'))
  if (!pair || !note || note.id !== pair.newer.note) return
  const newer = nowOf(note)
  showPair({ ...pair, newer, chosen: pair.chosen === pair.newer ? newer : pair.chosen })
  // The button is gone, and with it the place of the keyboard.
  $('compare-close').focus({ preventScroll: true })
}

async function draw() {
  if (!pair) return
  const mine = ++turn
  const { older, newer, chosen, hint, same } = pair
  const beside = wide.matches && view === 'beside'
  views.beside.hidden = !wide.matches
  for (const [name, b] of Object.entries(views)) b.ariaPressed = String(name === (view === 'beside' && !beside ? 'under' : view))
  $('compare-who').hidden = view === 'text' || !newer.writers || older.text === newer.text
  $('compare-about').hidden = false
  if (view === 'text') {
    $('compare-about').hidden = Boolean(chosen.text)
    $('compare-about').textContent = 'Diese Fassung ist leer.'
    return body.replaceChildren(el('pre', 'plain', ...pages(chosen.text)))
  }
  const parts = pair.parts ??= compareTexts(older.text, newer.text)
  const changed = parts.filter(p => !p.same).length
  $('compare-about').replaceChildren(...hint ? [hint, ' '] : [], changed
    ? `${count(changed, 'Stelle ist', 'Stellen sind')} anders:`
    : `Kein Unterschied zwischen ${older.name} und ${newer.name}.${same ? ` ${same}` : ''}`)
  const show = (written?: Written[]) => body.replaceChildren(...changed ? [
    beside ? el('div', 'pair heads', el('strong', '', upper(older.name)), el('strong', '', upper(newer.name)))
      : el('p', 'muted legend', el('span', 'old', `− früher: ${older.name}`), el('span', 'new', newer.name === NOW ? `+ ${NOW}` : `+ später: ${newer.name}`)),
    el('div', beside ? 'diff beside' : 'diff', ...lines(rowsOf(parts, beside, written), beside, written))
  ] : [])
  show(box.checked ? pair.written : undefined)
  if (!box.checked || pair.written || !newer.writers) return
  const written = await newer.writers()
  if (mine !== turn) return
  // The reason why not is on the screen.
  if (!written) { box.checked = false; return }
  pair.written = written
  show(written)
}
const upper = (text: string) => text[0].toUpperCase() + text.slice(1)

for (const [name, b] of Object.entries(views)) {
  b.onclick = () => {
    view = name as View
    if (name !== 'text') storage(() => localStorage.setItem('compare', name))
    void draw()
  }
}
box.onchange = () => { void draw() }
wide.onchange = () => { if (dialog.open) void draw() }
$('compare-close').onclick = () => drop(dialog)
dialog.addEventListener('close', () => { if (!dialog.open) { turn++; pair = undefined; box.checked = false; body.replaceChildren() } })

/** A long text in pieces, so that the browser only has to lay out those on the screen. */
function pages(text: string): HTMLElement[] {
  const all = []
  for (let from = 0; from < text.length;) {
    const end = text.length - from > 20_000 ? text.indexOf('\n', from + 10_000) + 1 || text.length : text.length
    all.push(el('div', '', text.slice(from, end)))
    from = end
  }
  return all
}

// --- Rows

/** A line, or part of a very long one. `mark` has the numbers of those who wrote in this place, if there are several. */
interface Row { same?: boolean; old?: Line & { rest?: boolean }; new?: Line & { rest?: boolean }; mark?: Map<string, number>; fold?: Row[]; by?: Node[] }

const LONGEST = 2000
/** Rows that are drawn in one go. */
const AT_ONCE = 300
/** Rows around a change that help to find the place. */
const AROUND = 2

function cut(line: Line): (Line & { rest?: boolean })[] {
  const all = []
  for (let at = 0; !at || at < line.text.length;) {
    let end = Math.min(at + LONGEST, line.text.length)
    // Not between the two halves of a letter.
    if (/[\ud800-\udbff]/.test(line.text[end - 1] ?? '') && end < line.text.length) end++
    const inside = ([from, to]: [number, number]): [number, number] => [Math.max(from, at) - at, Math.min(to, end) - at]
    all.push({ text: line.text.slice(at, end), from: line.from + at, rest: at > 0, marks: line.marks?.map(inside).filter(([from, to]) => from < to) })
    if (end === at) break
    at = end
  }
  return all
}

/** Puts away the middle of rows that say nothing new. */
function fold(rows: Row[], before: number, after: number): Row[] {
  return rows.length < before + after + 3 ? rows : [...rows.slice(0, before), { fold: rows.slice(before, rows.length - after) }, ...rows.slice(rows.length - after)]
}
const quiet = (line?: Line) => !line || line.marks?.length === 0

function rowsOf(parts: Part[], beside: boolean, written?: Written[]): Row[] {
  return parts.flatMap((part, i) => {
    const [old, now] = [part.old.flatMap(cut), part.new.flatMap(cut)]
    if (part.same) return fold(now.map((line, n) => ({ same: true, old: old[n], new: line })), i ? AROUND : 0, i < parts.length - 1 ? AROUND : 0)
    let rows: Row[] = beside ? Array.from({ length: Math.max(old.length, now.length) }, (_, n) => ({ old: old[n], new: now[n] }))
      : [...old.map(old => ({ old })), ...now.map(line => ({ new: line }))]
    // Within a very long line there may be a lot that is the same.
    const shown: Row[] = []
    for (let from = 0; from < rows.length;) {
      let to = from
      while (to < rows.length && quiet(rows[to].old) && quiet(rows[to].new)) to++
      if (to > from) shown.push(...fold(rows.slice(from, to), 1, 1))
      if (to < rows.length) shown.push(rows[to++])
      from = to
    }
    rows = shown
    if (!written) return rows
    const names = new Map<string, number>()
    const latest = new Map<string, number>()
    for (const line of now) for (const [from, to] of line.marks ?? [[0, line.text.length]]) {
      for (const { who, at } of runs(written, line.from + from, line.from + to)) {
        if (!names.has(who)) names.set(who, names.size + 1)
        latest.set(who, Math.max(latest.get(who) ?? 0, at))
      }
    }
    if (!names.size) return rows
    const by = [...names].map(([who, n]) => el('span', '', ...names.size > 1 ? [el('sup', '', String(n)), ' '] : [], who, latest.get(who) ? `, ${date(latest.get(who)!)}` : ''))
    const at = beside ? 0 : rows.findIndex(r => r.new)
    return rows.toSpliced(at, 0, { by }).map(r => names.size > 1 ? { ...r, mark: names } : r)
  })
}

const UNKNOWN = 'nicht bekannt'
/** Who wrote `from` to `to`. */
function runs(written: Written[], from: number, to: number): Written[] {
  let low = 0
  for (let high = written.length; low < high;) {
    const middle = low + high >> 1
    if (written[middle].to <= from) low = middle + 1
    else high = middle
  }
  const found: Written[] = []
  for (; from < to; low++) {
    const next = written[low]
    if (!next || next.from > from) found.push({ from, to: Math.min(to, next?.from ?? to), who: UNKNOWN, at: 0 })
    if (next && next.from < to) found.push({ ...next, from: Math.max(from, next.from), to: Math.min(to, next.to) })
    from = Math.min(to, next?.to ?? to)
  }
  return found
}

/** Draws rows, and a button for the rest if there are too many. */
function lines(rows: Row[], beside: boolean, written?: Written[]): HTMLElement[] {
  const more = (text: string, rest: Row[]) => {
    const b = button(text, () => {
      const next = lines(rest, beside, written)
      b.replaceWith(...next)
      // Whoever uses the keyboard goes on from here.
      next[0].tabIndex = -1
      next[0].focus({ preventScroll: true })
    })
    b.className = 'fold'
    return b
  }
  const drawn = rows.slice(0, AT_ONCE).map(row => {
    if (row.fold) {
      const n = row.fold.filter(r => !(r.new ?? r.old)?.rest).length
      return more(n ? `${count(n, 'gleiche Zeile', 'gleiche Zeilen')} anzeigen` : 'Gleichen Text dazwischen anzeigen', row.fold)
    }
    if (row.by) {
      const by = el('p', 'by', 'Geschrieben: ', ...row.by.flatMap((who, i) => i ? [' · ', who] : [who]))
      return beside ? el('div', 'pair', el('span', ''), by) : by
    }
    if (!beside) return line(row, row.new ? 'new' : 'old', written)
    return el('div', 'pair', line(row, 'old', written), line(row, 'new', written))
  })
  return rows.length > AT_ONCE ? [...drawn, more('Weiter anzeigen', rows.slice(AT_ONCE))] : drawn
}

function line(row: Row, side: 'old' | 'new', written?: Written[]): HTMLElement {
  const line = row[side]
  if (!line) return el('div', 'line none')
  if (row.same) return el('div', 'line', line.text)
  const tag = side === 'old' ? 'del' : 'ins'
  const change = (from: number, to: number) => !row.mark || !written || side === 'old' ? [el(tag, '', line.text.slice(from, to))]
    : runs(written, line.from + from, line.from + to).map(r => {
      const part = el(tag, '', line.text.slice(r.from - line.from, r.to - line.from), el('sup', '', String(row.mark!.get(r.who))))
      part.title = r.who
      return part
    })
  const text: (string | Node)[] = []
  let at = 0
  for (const [from, to] of line.marks ?? [[0, line.text.length]]) {
    text.push(line.text.slice(at, from), ...change(from, to))
    at = to
  }
  const sign = el('span', 'sign', side === 'old' ? '−' : '+')
  sign.ariaHidden = 'true'
  return el('div', `line ${side}${line.marks ? '' : ' whole'}`, sign, el('span', 'unseen', side === 'old' ? 'Früher: ' : 'Neu: '), ...text, line.text.slice(at))
}
