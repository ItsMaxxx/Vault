import { indentLess, indentMore, insertTab } from '@codemirror/commands'
import { ensureSyntaxTree, indentUnit, syntaxTree } from '@codemirror/language'
import { ChangeSpec, EditorSelection, EditorState, Extension, Line, Prec } from '@codemirror/state'
import { Command, EditorView, keymap } from '@codemirror/view'
import { SyntaxNode } from '@lezer/common'

// Writes the marks of Markdown for somebody who presses a button or a key. Everything here only changes the text.

const treeOf = (state: EditorState) => ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state)

/** The nodes around a place, from the inside to the outside. Notes inside of columns count as notes of their own. */
export function* around(state: EditorState, pos: number, side: -1 | 1 = -1): Generator<SyntaxNode> {
  for (let node: SyntaxNode | null = treeOf(state).resolveInner(pos, side); node && !node.type.isTop; node = node.parent) yield node
}
export const inside = (state: EditorState, pos: number, names: RegExp, side: -1 | 1 = 1) => [...around(state, pos, side)].some(node => names.test(node.name))

// --- Bold, italic and the like

export const INLINE = { '**': 'StrongEmphasis', '*': 'Emphasis', '~~': 'Strikethrough', '==': 'Highlight', '`': 'InlineCode' } as const
export type InlineMark = keyof typeof INLINE

/** What begins a line and is not its text. */
const START = /^([ \t]*(?:>[ \t]?)*[ \t]*)((?:[-*+]|\d+[.)])[ \t]+)?(\[[ xX]\][ \t]+)?(#{1,6}[ \t]+)?/

/** Marks what is selected, or the word at the cursor, or takes the marks away again. */
export const toggleInline = (mark: InlineMark): Command => view => {
  const { state } = view
  if (state.readOnly) return false
  const { main } = state.selection
  const name = INLINE[mark]
  const size = mark.length
  const nodesIn = (from: number, to: number) => {
    const found: { from: number; to: number }[] = []
    treeOf(state).iterate({ from, to, enter: node => { if (node.name === name && node.from < to && node.to > from) found.push({ from: node.from, to: node.to }) } })
    return found
  }
  const bare = ({ from, to }: { from: number; to: number }): ChangeSpec[] => {
    // `code` may have more than one mark at its ends.
    const marks = state.sliceDoc(from, to).match(/^`+/)?.[0].length ?? size
    return [{ from, to: from + marks }, { from: to - marks, to }]
  }

  if (main.empty) {
    const pos = main.head
    const node = [...around(state, pos), ...around(state, pos, 1)].find(n => n.name === name)
    if (node) {
      const end = bare(node)[1] as { from: number }
      // Whoever has written the bold word wants to go on without it.
      if (pos === end.from && pos > node.from + size) view.dispatch({ selection: { anchor: node.to }, userEvent: 'select' })
      else view.dispatch({ changes: bare(node), userEvent: 'delete' })
      return true
    }
    const line = state.doc.lineAt(pos)
    const count = (text: string) => { let n = 0; while (text[n] === mark[0]) n++; return n }
    const before = count([...line.text.slice(0, pos - line.from)].reverse().join('')), after = count(line.text.slice(pos - line.from))
    // Pressed twice without typing anything.
    if (before === size && after === size) { view.dispatch({ changes: { from: pos - size, to: pos + size }, userEvent: 'delete' }); return true }
    const word = state.wordAt(pos)
    if (!word) {
      view.dispatch({ changes: { from: pos, insert: mark + mark }, selection: { anchor: pos + size }, userEvent: 'input' })
      return true
    }
    const changes = state.changes([{ from: word.from, insert: mark }, { from: word.to, insert: mark }])
    view.dispatch({ changes, selection: { anchor: pos + size }, userEvent: 'input' })
    return true
  }

  // Marks end with their line, and what begins a line stays outside of them.
  const parts: { from: number; to: number }[] = []
  for (let line = state.doc.lineAt(main.from); ; line = state.doc.line(line.number + 1)) {
    let from = Math.max(main.from, line.from + START.exec(line.text)![0].length), to = Math.min(main.to, line.to)
    const text = from < to ? state.sliceDoc(from, to) : ''
    if (text.trim()) {
      from += text.length - text.trimStart().length
      to -= text.length - text.trimEnd().length
      parts.push({ from, to })
    }
    if (line.to >= main.to) break
  }
  if (!parts.length) return false
  const nodes = parts.map(part => nodesIn(part.from, part.to))
  const marked = parts.every((part, i) => nodes[i].some(n => n.from <= part.from && n.to >= part.to))
  const changes: ChangeSpec[] = []
  for (const [i, part] of parts.entries()) {
    changes.push(...nodes[i].flatMap(bare))
    if (marked) continue
    // What is marked already and reaches out of the selection belongs to it.
    const from = Math.min(part.from, ...nodes[i].map(n => n.from)), to = Math.max(part.to, ...nodes[i].map(n => n.to))
    changes.push({ from, insert: mark }, { from: to, insert: mark })
  }
  const set = state.changes(changes)
  const from = set.mapPos(parts[0].from, 1), to = set.mapPos(parts.at(-1)!.to, -1)
  view.dispatch({ changes: set, selection: main.anchor <= main.head ? { anchor: from, head: to } : { anchor: to, head: from }, userEvent: 'input' })
  return true
}

// --- Headings, lists, quotes: whole lines

interface Row { line: Line; before: string; bullet: string; task: string; heading: string; text: string }
function rowsOf(state: EditorState): Row[] {
  const { from, to, empty } = state.selection.main
  const rows: Row[] = []
  const last = state.doc.lineAt(to)
  // Selected up to the start of a line does not mean that line.
  const end = !empty && last.from === to ? last.number - 1 : last.number
  for (let n = state.doc.lineAt(from).number; n <= end; n++) {
    const line = state.doc.line(n)
    const [all, before, bullet = '', task = '', heading = ''] = START.exec(line.text)!
    rows.push({ line, before, bullet, task, heading, text: line.text.slice(all.length) })
  }
  // Empty lines between others stay empty.
  const full = rows.filter(r => r.line.text.trim())
  return full.length ? full : rows
}
/** Writes these starts before the text of each line. The cursor stays in the text. */
function restart(view: EditorView, rows: Row[], start: (row: Row, i: number) => string) {
  const { state } = view
  const changes = state.changes(rows.map((row, i) => ({ from: row.line.from, to: row.line.to - row.text.length, insert: start(row, i) })))
  const { anchor, head } = state.selection.main
  const move = (pos: number) => {
    const row = rows.find(r => pos >= r.line.from && pos <= r.line.to)
    return changes.mapPos(row ? Math.max(pos, row.line.to - row.text.length) : pos, 1)
  }
  view.dispatch({ changes, selection: { anchor: move(anchor), head: move(head) }, userEvent: 'input', scrollIntoView: true })
  return true
}
const lineCommand = (run: (rows: Row[], state: EditorState) => (row: Row, i: number) => string): Command => view => {
  if (view.state.readOnly) return false
  const rows = rowsOf(view.state)
  return restart(view, rows, run(rows, view.state))
}

/** The same once more makes it text again. */
export const setHeading = (level: number) => lineCommand(rows => {
  const mark = `${'#'.repeat(level)} `
  const off = rows.every(r => r.heading.trim() === mark.trim())
  return r => r.before + (off ? r.bullet + r.task : mark)
})
/** Large, smaller, small, text. */
export const nextHeading = lineCommand(rows => {
  const level = rows[0].heading.trim().length
  return r => level < 3 ? `${r.before}${'#'.repeat(level + 1)} ` : r.before
})
export const toggleBullets = lineCommand(rows => {
  const off = rows.every(r => /^[-*+]/.test(r.bullet) && !r.task)
  return r => r.before + (off ? '' : '- ')
})
export const toggleNumbers = lineCommand((rows, { doc }) => {
  const off = rows.every(r => /^\d/.test(r.bullet) && !r.task)
  const numbers = new Map<string, number>()
  const { line, before } = rows[0]
  const above = line.number > 1 && START.exec(doc.line(line.number - 1).text)
  if (above && above[1] === before && /^\d/.test(above[2] ?? '')) numbers.set(before, parseInt(above[2]))
  return r => {
    // Each depth counts for itself, and a deeper one begins anew below the next point.
    for (const other of numbers.keys()) if (other.length > r.before.length) numbers.delete(other)
    const n = (numbers.get(r.before) ?? 0) + 1
    numbers.set(r.before, n)
    return r.before + (off ? '' : `${n}. `)
  }
})
/** Text becomes an open task, an open one done, and a done one open again. */
export const toggleTask = lineCommand(rows => {
  const open = rows.some(r => !r.task), done = rows.every(r => /x/i.test(r.task))
  return r => r.before + (r.bullet || '- ') + (open ? r.task || '[ ] ' : done ? '[ ] ' : '[x] ')
})
export const toggleQuote: Command = view => {
  const { state } = view
  if (state.readOnly) return false
  const rows = rowsOf(state)
  const first = rows[0].line.number, last = rows.at(-1)!.line.number
  const off = rows.every(r => /^[ \t]*>/.test(r.line.text))
  const changes = []
  // Empty lines in between too, or it would be several quotes.
  for (let n = first; n <= last; n++) {
    const { from, text } = state.doc.line(n)
    const mark = /^([ \t]*)>[ \t]?/.exec(text)
    if (!off) changes.push({ from, insert: text ? '> ' : '>' })
    else if (mark) changes.push({ from: from + mark[1].length, to: from + mark[0].length })
  }
  const set = state.changes(changes)
  const { anchor, head } = state.selection.main
  view.dispatch({ changes: set, selection: { anchor: set.mapPos(anchor, 1), head: set.mapPos(head, 1) }, userEvent: 'input' })
  return true
}

/**
 * Puts something on lines of its own: here if the line is empty apart from `from` to `to`, which vanishes, or else below it.
 * `select` is what is selected in it afterwards.
 */
export function insertBlock(view: EditorView, from: number, to: number, text: string, select: { from: number; to: number } = { from: text.length, to: text.length }) {
  const { doc } = view.state
  const line = doc.lineAt(from)
  const before = doc.sliceString(line.from, from), after = doc.sliceString(to, line.to)
  const full = (n: number) => n >= 1 && n <= doc.lines && doc.line(n).text.trim() !== ''
  const alone = !(before + after).trim()
  // Directly below a text, a line would make a heading of it and a table would be part of it.
  const lead = !alone ? '\n\n' : full(line.number - 1) ? '\n' : ''
  const insert = lead + text + (full(line.number + 1) ? '\n' : '')
  const gone = { from: after.trim() ? from : line.from + before.trimEnd().length, to }
  const changes = view.state.changes(alone ? { from: line.from, to: line.to, insert } : [gone, { from: line.to, insert }])
  const at = (alone ? line.from : line.to - (gone.to - gone.from)) + lead.length
  view.dispatch({ changes, selection: { anchor: at + select.from, head: at + select.to }, userEvent: 'input.complete', scrollIntoView: true })
}

// --- Tab: deeper in a list, on to the next cell in a table

/** The text of each cell in a row, without the space around it. */
function cellsOf(line: Line): { from: number; to: number }[] {
  const start = /^[ \t>]*\|?/.exec(line.text)![0].length
  const cells = []
  for (let from = start, at = start; at <= line.text.length; at++) {
    if (line.text[at] === '\\') { at++; continue }
    if (at < line.text.length && line.text[at] !== '|') continue
    const text = line.text.slice(from, at)
    // Behind the last mark there is no cell.
    if (at < line.text.length || text.trim()) {
      const lead = text.trim() ? text.length - text.trimStart().length : Math.min(1, text.length)
      cells.push({ from: line.from + from + lead, to: line.from + from + (text.trim() ? text.trimEnd().length : lead) })
    }
    from = at + 1
  }
  return cells
}
function toCell(dir: -1 | 1): Command {
  return view => {
    const { state } = view
    const { doc, selection: { main } } = state
    const table = !state.readOnly && [...around(state, main.head), ...around(state, main.head, 1)].find(n => n.name === 'Table')
    if (!table) return false
    const first = doc.lineAt(table.from).number, last = doc.lineAt(table.to).number
    const cells = []
    // The second line only says where the text of a column stands.
    for (let n = first; n <= last; n++) if (n !== first + 1) cells.push(...cellsOf(doc.line(n)))
    const next = dir > 0 ? cells.find(c => c.from > main.to) : cells.findLast(c => c.to < main.from)
    if (next) view.dispatch({ selection: { anchor: next.from, head: next.to }, scrollIntoView: true, userEvent: 'select' })
    else if (dir > 0) {
      const row = doc.line(last)
      const lead = `\n${/^[ \t>]*/.exec(doc.line(first).text)![0]}| `
      view.dispatch({
        changes: { from: row.to, insert: `${lead}${' | '.repeat(cellsOf(doc.line(first)).length - 1)} |` },
        selection: { anchor: row.to + lead.length }, scrollIntoView: true, userEvent: 'input'
      })
    }
    return true
  }
}
const inList = (state: EditorState) => rowsOf(state).some(r => r.bullet)
const deeper: Command = view => toCell(1)(view) || (inList(view.state) ? indentMore(view) : insertTab(view))
const higher: Command = view => toCell(-1)(view) || indentLess(view)
/** On a button they do nothing outside of lists and tables: there a tab makes code of a text. */
export const buttonDeeper: Command = view => toCell(1)(view) || inList(view.state) && indentMore(view)
export const buttonHigher = higher

/** Something typed around what is selected, or before the cursor. */
export function wrapLink(view: EditorView) {
  const { from, to, empty } = view.state.selection.main
  if (view.state.readOnly) return false
  const text = view.state.sliceDoc(from, to)
  if (empty || /[\n[\]|#^]/.test(text)) {
    // Typed, so that the names of notes are offered.
    view.dispatch({ changes: { from: to, insert: '[[' }, selection: { anchor: to + 2 }, userEvent: 'input.type', scrollIntoView: true })
  } else view.dispatch({ changes: [{ from, insert: '[[' }, { from: to, insert: ']]' }], selection: EditorSelection.range(from + 2, to + 2), userEvent: 'input' })
  return true
}
/** `[text](address)`, with the cursor where something is missing. */
const wrapAddress: Command = view => {
  const { from, to } = view.state.selection.main
  if (view.state.readOnly) return false
  const text = view.state.sliceDoc(from, to)
  if (text.includes('\n')) return false
  const url = /^(https?:\/\/|mailto:)\S+$/.test(text)
  view.dispatch({ changes: { from, to, insert: url ? `[](${text})` : `[${text}]()` }, selection: { anchor: url || !text ? from + 1 : from + text.length + 3 }, userEvent: 'input' })
  return true
}

export const formatKeys: Extension = [
  // Like Obsidian. Below `1.` two spaces would not be deep enough.
  indentUnit.of('\t'),
  Prec.high(keymap.of([
    { key: 'Mod-b', run: toggleInline('**') },
    { key: 'Mod-i', run: toggleInline('*') },
    { key: 'Mod-k', run: wrapAddress },
    { key: 'Mod-l', run: toggleTask },
    { key: 'Tab', run: deeper, shift: higher }
  ]))
]
