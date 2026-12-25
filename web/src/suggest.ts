import { acceptCompletion, autocompletion, Completion, CompletionContext, CompletionResult, completionStatus, selectedCompletion, startCompletion } from '@codemirror/autocomplete'
import { EditorState, Extension, Prec } from '@codemirror/state'
import { Command, EditorView, keymap, tooltips } from '@codemirror/view'
import { chooseFiles } from './attach'
import { NEW_BASE } from './base-view'
import { files, fileName, linkTo } from './files'
import { formatDate } from './fill'
import { insertBlock, inside, setHeading, toggleBullets, toggleNumbers, toggleQuote, toggleTask, wrapLink } from './format'
import { allTags } from './index'
import { bestOf, fittingNotes, MOST, recentNotes } from './names'
import { askProperty } from './panel'
import { allowedPath, baseName, findNote, folderOf, getNote, linkToNote, nameKey, pathOf } from './notes'
import { fitsName } from './search'
import { findSection, loose, rowsOf } from './section'
import { fetchText, sync } from './sync'
import { tagAt } from './tags'
import { insertTemplate, templates } from './templates'

// Offers what fits while somebody writes: notes after `[[`, tags after `#`, and things to insert after `/`.

/** Where nothing is a link or a tag. */
const CODE = /^(FencedCode|CodeBlock|InlineCode|Math|BlockMath|URL|HTMLTag|HTMLBlock)$/

// --- Links

/** What stands between `[[` and the cursor. `to` is behind the rest of the name, `closed` what ends a link that is already there. */
interface Open { from: number; to: number; typed: string; closed: string | undefined }
function openLink(state: EditorState, pos: number): Open | undefined {
  const line = state.doc.lineAt(pos)
  const before = line.text.slice(0, pos - line.from)
  const at = before.lastIndexOf('[[')
  if (at < 0) return
  const typed = before.slice(at + 2)
  if (/[[\]|]/.test(typed)) return
  const after = /^([^[\]|#]*)((?:[#|][^[\]]*)?\]\])/.exec(line.text.slice(pos - line.from))
  return { from: line.from + at + 2, to: pos + (after?.[1].length ?? 0), typed, closed: after?.[2] }
}
/** Writes this into the open link and closes it. */
function complete(view: EditorView, from: number, text: string, label = '') {
  const open = openLink(view.state, view.state.selection.main.head)
  if (!open) return
  // In a table the mark would begin a new cell.
  const pipe = inside(view.state, open.from, /^Table$/) ? '\\|' : '|'
  const insert = text + (open.closed ? '' : `${label && pipe + label}]]`)
  const end = from + insert.length + (open.closed === ']]' ? 2 : 0)
  view.dispatch({ changes: { from, to: open.to, insert }, selection: { anchor: end }, userEvent: 'input.complete', scrollIntoView: true })
}

/** `goOn` is the name alone, for whoever types `#` to choose a heading next. */
interface LinkOption extends Completion { goOn?: () => string }

function noteOptions(open: Open): LinkOption[] {
  const typed = open.typed.trim()
  const option = (note: Parameters<typeof linkToNote>[0], alias = ''): LinkOption => ({
    label: alias || baseName(note.path), detail: [alias && baseName(note.path), folderOf(note.path)].filter(Boolean).join(' · '),
    apply: (view, _, from) => complete(view, from, linkToNote(note), alias), goOn: () => linkToNote(note)
  })
  if (!typed) return recentNotes().map(note => option(note))
  const found = fittingNotes(typed).map(({ note, score, alias }) => ({ score, title: alias || baseName(note.path), option: () => option(note, alias) }))
  for (const { path } of files.values()) {
    const { score } = fitsName(typed, path)
    if (score) found.push({ score: score / 2, title: fileName(path), option: () => ({ label: fileName(path), detail: [folderOf(path), 'Anhang'].filter(Boolean).join(' · '), apply: (view, _, from) => complete(view, from, linkTo(path)) }) })
  }
  const out = bestOf(found).map(f => f.option())
  if (!findNote(typed) && allowedPath(pathOf(typed))) out.push({ label: typed, detail: 'gibt es noch nicht', apply: (view, _, from) => complete(view, from, typed) })
  return out
}

/** A heading as Obsidian writes it into a link: without what would end the link. */
const plainHeading = (text: string) => text.replace(/^#+\s+/, '').replace(/%%|\[\[|\]\]|[:#|^\\]/g, ' ').replace(/\s+/g, ' ').trim()
/** All headings and marked blocks, each with the anchor that leads to it. */
export function anchorsOf(text: string): { anchor: string; label: string; detail: string }[] {
  const out: { anchor: string; label: string; detail: string }[] = []
  const above: { level: number; name: string }[] = []
  const rows = rowsOf(text)
  const times = Map.groupBy(rows.filter(r => r.level), r => loose(plainHeading(r.text)))
  for (const { from, text: line, level } of rows) {
    if (level) {
      while (above.length && above.at(-1)!.level >= level) above.pop()
      above.push({ level, name: plainHeading(line) })
      // One that is there several times needs those above it.
      for (let n = 1; n <= above.length; n++) {
        const anchor = above.slice(-n).map(a => a.name).join('#')
        const key = loose(above.at(-1)!.name)
        // Looking for each of them would take too long in a large note.
        if (!key || times.get(key)!.length > 1 && findSection(text, anchor)?.from !== from) continue
        out.push({ anchor, label: above.at(-1)!.name, detail: n > 1 ? above.at(-n)!.name : '' })
        break
      }
    }
    const block = /(?:^|\s)(\^[\w-]+)\s*$/.exec(line)
    if (block) out.push({ anchor: block[1], label: block[1], detail: line.slice(0, block.index).trim().slice(0, 60) })
  }
  return out
}
function anchorOptions(text: string, typed: string): Completion[] {
  const blocks = typed.startsWith('^')
  return anchorsOf(text).filter(a => a.anchor.startsWith('^') === blocks)
    .map((a, i) => ({ a, i, score: typed.replace('^', '') ? fitsName(typed.replace('^', ''), `${a.label} ${blocks ? a.detail : ''}`.replaceAll('/', ' ')).score : 1 }))
    // In the order of the note as long as they fit equally well.
    .filter(o => o.score).sort((x, y) => Math.round(y.score / 20) - Math.round(x.score / 20) || x.i - y.i).slice(0, 100)
    .map(({ a }) => ({ label: a.label, detail: a.detail, apply: (view, _, from) => complete(view, from, a.anchor) }))
}

function linkSource({ state, pos }: CompletionContext): CompletionResult | null {
  const open = openLink(state, pos)
  if (!open || inside(state, open.from - 2, CODE)) return null
  const hash = open.typed.indexOf('#')
  if (hash < 0) return result(open.from, noteOptions(open))
  const name = open.typed.slice(0, hash).trim()
  const text = name ? getNote(name)?.toString() : state.doc.toString()
  return text === undefined ? null : result(open.from + hash + 1, anchorOptions(text, open.typed.slice(open.typed.lastIndexOf('#') + 1)))
}
const result = (from: number, options: Completion[]): CompletionResult | null => options.length ? { from, options, filter: false } : null

// --- Tags

function tagSource({ state, pos }: CompletionContext): CompletionResult | null {
  const line = state.doc.lineAt(pos)
  const [, before, typed] = /(^|.*\s)#(\S*)$/.exec(line.text.slice(0, pos - line.from)) ?? []
  // At the start of a line it may become a heading.
  if (typed === undefined || !typed && !before.trim() || typed && tagAt(`#${typed}x`, 0) !== `#${typed}x`) return null
  const from = pos - typed.length
  if (inside(state, from - 1, CODE) || inside(state, from - 1, /^FrontMatter$/)) return null
  const wanted = nameKey(typed)
  const found = allTags().map(tag => ({ tag, score: tag.key === wanted ? 1000 : tag.key.startsWith(wanted) ? 500 : fitsName(typed, tag.key.replaceAll('/', ' ')).score }))
    .filter(({ score }) => score)
  // First, so that Enter never makes another tag out of a new one.
  if (typed && found.length && !found.some(f => f.score === 1000)) found.push({ tag: { key: wanted, name: typed, count: 0 }, score: 1000 })
  if (found.length === 1 && found[0].score === 1000) return null
  return result(from, found.sort((a, b) => b.score - a.score || b.tag.count - a.tag.count).slice(0, MOST)
    .map(({ tag }) => ({ label: `#${tag.name}`, detail: tag.key === wanted ? '' : String(tag.count), apply: tag.name })))
}

// --- Things to insert

interface Insert extends Completion {
  /** Other words somebody may look for. */
  also?: string
  /** `from` and `to` are around what was typed to get here. */
  run: (view: EditorView, from: number, to: number) => void
}
const onLine = (command: Command) => (view: EditorView, from: number, to: number) => {
  view.dispatch({ changes: { from, to }, userEvent: 'input.complete' })
  command(view)
}
const write = (text: () => string) => (view: EditorView, from: number, to: number) => {
  const insert = text()
  view.dispatch({ changes: { from, to, insert }, selection: { anchor: from + insert.length }, userEvent: 'input.complete', scrollIntoView: true })
}
const block = (text: string, select: string) => (view: EditorView, from: number, to: number) => {
  const at = text.indexOf(select)
  insertBlock(view, from, to, text, { from: at, to: at + select.length })
}
const today = (format: string) => () => formatDate(new Date(), format)
const callout = (label: string, kind: string, also: string): Insert => ({ label, also, run: block(`> [!${kind}] Titel\n> Text`, 'Titel') })
const INSERTS: Insert[] = [
  { label: 'Überschrift 1', also: 'heading titel h1', run: onLine(setHeading(1)) },
  { label: 'Überschrift 2', also: 'heading titel h2', run: onLine(setHeading(2)) },
  { label: 'Überschrift 3', also: 'heading titel h3', run: onLine(setHeading(3)) },
  { label: 'Aufzählung', also: 'liste punkte bullet', run: onLine(toggleBullets) },
  { label: 'Nummerierte Liste', also: 'zahlen aufzählung', run: onLine(toggleNumbers) },
  { label: 'Aufgabe', also: 'checkbox kästchen todo task', run: onLine(toggleTask) },
  { label: 'Link zu einer Notiz', also: 'verlinken', run: (view, from, to) => { view.dispatch({ changes: { from, to }, userEvent: 'input.complete' }); wrapLink(view) } },
  { label: 'Notiz einbetten', also: 'embed', run: (view, from, to) => { insertBlock(view, from, to, '!'); wrapLink(view) } },
  { label: 'Bild oder Datei', also: 'anhang foto pdf', run: (view, from, to) => { view.dispatch({ changes: { from, to }, userEvent: 'input.complete' }); chooseFiles(view, from) } },
  { label: 'Tabelle', also: 'table spalten', run: block('| Spalte 1 | Spalte 2 |\n| --- | --- |\n|  |  |', 'Spalte 1') },
  { label: 'Zitat', also: 'quote', run: onLine(toggleQuote) },
  callout('Hinweis', 'note', 'callout kasten info'),
  callout('Tipp', 'tip', 'callout kasten merke'),
  callout('Warnung', 'warning', 'callout kasten achtung'),
  { label: 'Code', also: 'codeblock programm', run: (view, from, to) => insertBlock(view, from, to, '```\n\n```', { from: 4, to: 4 }) },
  { label: 'Formel', also: 'mathe latex', run: (view, from, to) => insertBlock(view, from, to, '$$\n\n$$', { from: 3, to: 3 }) },
  { label: 'Base', also: 'tabelle datenbank notizen ansicht', run: (view, from, to) => insertBlock(view, from, to, `\`\`\`base\n${NEW_BASE}\`\`\``, { from: 8, to: 8 }) },
  { label: 'Eigenschaft', also: 'property status frontmatter yaml', run: (view, from, to) => {
    view.dispatch({ changes: { from, to }, userEvent: 'input.complete' })
    const at = view.coordsAtPos(from) ?? view.dom.getBoundingClientRect()
    askProperty({ getBoundingClientRect: () => new DOMRect(at.left, at.top, 0, at.bottom - at.top), closest: selector => view.dom.closest(selector) }, view)
  } },
  // At the very top `---` would begin the properties of the note.
  { label: 'Trennlinie', also: 'strich', run: (view, from, to) => insertBlock(view, from, to, view.state.sliceDoc(0, from).trim() ? '---\n' : '***\n') },
  { label: 'Datum', also: 'heute tag', run: write(today('DD.MM.YYYY')) },
  { label: 'Datum ausgeschrieben', also: 'heute wochentag', run: write(today('dddd, D. MMMM YYYY')) },
  { label: 'Uhrzeit', also: 'jetzt', run: write(today('HH:mm')) }
]
const PREVIEWS: Record<string, () => string> = { Datum: today('DD.MM.YYYY'), 'Datum ausgeschrieben': today('dddd, D. MMMM YYYY'), Uhrzeit: today('HH:mm') }

function insertOptions(typed: string): Completion[] {
  const all: Insert[] = [...INSERTS, ...templates().map(note => ({ label: baseName(note.path), detail: 'Vorlage', also: 'vorlage template', run: (view: EditorView, from: number, to: number) => insertTemplate(view, note, from, to) }))]
  return all.map((insert, i) => ({ insert, i, score: typed ? fitsName(typed, insert.label.replaceAll('/', ' '), insert.also?.split(' ')).score : 1 }))
    .filter(o => o.score).sort((a, b) => Math.round(b.score) - Math.round(a.score) || a.i - b.i)
    .map(({ insert: { label, detail, run } }) => ({ label, detail: detail ?? PREVIEWS[label]?.(), apply: (view, _, from, to) => run(view, from, to) }))
}
function insertSource({ state, pos, explicit }: CompletionContext): CompletionResult | null {
  const line = state.doc.lineAt(pos)
  const typed = /(?:^|\s)\/(\S*)$/.exec(line.text.slice(0, pos - line.from))?.[1]
  const from = typed === undefined ? pos : pos - typed.length - 1
  if (typed === undefined && !explicit || [-1, 1].some(side => inside(state, from, /^FrontMatter$/, side as 1) || inside(state, from, CODE, side as 1) && !(side < 0 && typed !== undefined))) return null
  return result(from, insertOptions(typed ?? ''))
}

// ---

const source = (context: CompletionContext): CompletionResult | null => {
  if (context.state.readOnly) return null
  const found = linkSource(context) ?? tagSource(context) ?? insertSource(context)
  // Asked for with a button or key, it would come back after every letter.
  return found && context.explicit ? { ...found, update: (_, from, _to, now) => source(now) ?? { from, options: [] } } : found
}
/** Headings of a note whose text is not on this device yet. */
function laterSource(context: CompletionContext): Promise<CompletionResult | null> | undefined {
  const open = sync.lean && openLink(context.state, context.pos)
  const note = open && open.typed.includes('#') ? findNote(open.typed.slice(0, open.typed.indexOf('#')).trim() || '#') : undefined
  if (note && !note.loaded) return fetchText(note).then(ok => ok && !context.aborted ? source(context) : null)
}
/** Shows at the cursor what can be inserted. */
export const offerInserts = startCompletion

/** What covers the lower end of the window, see bar.ts. */
export const covered = { bottom: 0 }

/** Has to come before everything else that listens to the arrow keys. */
export const suggestions: Extension = [
  EditorState.phrases.of({ Completions: 'Vorschläge' }),
  Prec.highest(keymap.of([{ key: 'Tab', run: acceptCompletion }])),
  autocompletion({ override: [context => laterSource(context) ?? source(context)], icons: false, maxRenderedOptions: 100 }),
  tooltips({
    tooltipSpace: view => {
      // The sheet may be lower than the list.
      const top = view.dom.closest('dialog') ? 0 : document.getElementById('bar')!.getBoundingClientRect().bottom
      return { top, left: 0, right: document.documentElement.clientWidth, bottom: innerHeight - covered.bottom }
    }
  }),
  // `#` after a note was chosen in the list goes on to its headings.
  EditorView.inputHandler.of((view, from, to, text) => {
    if (text !== '#' || from !== to || completionStatus(view.state) !== 'active') return false
    const open = openLink(view.state, from)
    const chosen: LinkOption | null = selectedCompletion(view.state)
    if (!open || !chosen?.goOn || !open.typed.trim() || open.typed.includes('#') || findNote(open.typed)) return false
    const insert = `${chosen.goOn()}#`
    view.dispatch({ changes: { from: open.from, to: from, insert }, selection: { anchor: open.from + insert.length }, userEvent: 'input.type', scrollIntoView: true })
    return true
  })
]
