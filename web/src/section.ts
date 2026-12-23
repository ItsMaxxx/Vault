import { Annotation, EditorSelection, EditorState, Extension, StateField } from '@codemirror/state'
import { Decoration, EditorView } from '@codemirror/view'
import { ySyncAnnotation } from 'y-codemirror.next'

export interface Range { from: number; to: number }

/** Obsidian leaves out some characters when it writes a link to a heading, and finds it without them. */
export const loose = (heading: string) => heading.toLowerCase().replace(/[!"#$%&()*+,.:;<=>?@^`{|}~/[\]\\]/g, ' ').replace(/\s+/g, ' ').trim()

interface Row extends Range { text: string; level: number }
/** All lines, with the level of those that are headings. */
export function rowsOf(doc: string): Row[] {
  const lines: Row[] = []
  let pos = 0
  let fence = ''
  for (const text of doc.split('\n')) {
    const mark = /^\s{0,3}(```+|~~~+)/.exec(text)?.[1]
    if (mark && !fence) fence = mark
    else if (mark && mark.startsWith(fence)) fence = ''
    const level = fence || mark ? 0 : /^(#{1,6})\s/.exec(text)?.[1].length ?? 0
    lines.push({ from: pos, to: pos + text.length, text, level })
    pos += text.length + 1
  }
  return lines
}

/** Finds the part of a note that `#Heading` or `#^block` points to. `to` excludes the closing newline. */
export function findSection(doc: string, anchor: string): Range | null {
  const lines = rowsOf(doc)
  if (anchor.startsWith('^')) {
    let at = lines.findIndex(l => l.text.trimEnd().endsWith(` ${anchor}`))
    // On a line of its own it means the block above it, for example a whole list or table.
    const alone = at < 0 ? lines.findIndex(l => l.text.trim() === anchor) : -1
    if (alone >= 0) {
      at = alone - 1
      while (at > 0 && !lines[at].text.trim()) at--
      let first = at
      while (first > 0 && lines[first - 1].text.trim() && !lines[at].level && !lines[first - 1].level) first--
      return at < 0 ? null : { from: lines[first].from, to: lines[at].to }
    }
    if (at < 0) return null
    let first = at
    if (!/^\s*([-*+]|\d+[.)])\s/.test(lines[at].text)) while (first > 0 && lines[first - 1].text.trim() && !lines[first - 1].level) first--
    return { from: lines[first].from, to: lines[at].to }
  }
  // `#A#B` means heading B below heading A.
  let start = -1
  let end = lines.length
  for (const part of anchor.split('#')) {
    const find = (form: (heading: string) => string) => {
      const wanted = form(part)
      return wanted ? lines.findIndex((l, i) => i > start && i < end && l.level > 0 && form(l.text.replace(/^#+\s+/, '')) === wanted) : -1
    }
    let found = find(heading => heading.trim().toLowerCase())
    if (found < 0) found = find(loose)
    if (found < 0) return null
    start = found
    for (let i = start + 1; i < end; i++) if (lines[i].level && lines[i].level <= lines[start].level) { end = i; break }
  }
  return { from: lines[start].from, to: lines[end - 1].to }
}

/** Notes in notes in notes, but not without end. */
export const MAX_DEPTH = 3
const EMBED = /^!\[\[([^\]|]+)(?:\|[^\]]*)?\]\]\s*$/
/** The note or section that a line embeds, or a file. */
export const embedIn = (line: string): string | undefined => EMBED.exec(line)?.[1].trim()

export const visibleRange = StateField.define<Range & { anchor?: string }>({
  create: s => ({ from: 0, to: s.doc.length }),
  update(range, tr) {
    if (!tr.docChanged) return range
    // Local typing at an edge belongs to the section, changes from elsewhere at an edge do not.
    const remote = tr.annotation(ySyncAnnotation) !== undefined
    const from = tr.changes.mapPos(range.from, remote ? 1 : -1)
    const to = Math.max(from, tr.changes.mapPos(range.to, remote ? -1 : 1))
    // Unless it continues the section. It never shrinks, so nothing vanishes from under the cursor.
    const now = remote && range.anchor ? findSection(tr.newDoc.toString(), range.anchor) : null
    return { from, to: now?.from === from ? Math.max(to, now.to) : to, anchor: range.anchor }
  }
})

/** Set by tests to prove that the check below really notices an edit outside the section. */
export const unguarded = Annotation.define<boolean>()

/** Counts local edits that got outside the visible section. Must stay 0. */
export const guard = { breaches: 0 }

/** Shows only one range of the note. The whole text stays in the editor, so positions match the shared text. */
export function sectionOnly(range: Range, anchor: string): Extension {
  return [
    visibleRange.init(() => ({ ...range, anchor })),
    EditorView.decorations.compute([visibleRange, 'doc'], state => {
      const { from, to } = state.field(visibleRange)
      const hidden = []
      if (from > 1) hidden.push(Decoration.replace({ block: true }).range(0, from - 1))
      if (to + 1 < state.doc.length) hidden.push(Decoration.replace({ block: true }).range(to + 1, state.doc.length))
      return Decoration.set(hidden)
    }),
    EditorState.changeFilter.of(tr => {
      if (tr.annotation(ySyncAnnotation) !== undefined || tr.annotation(unguarded)) return true
      const { from, to } = tr.startState.field(visibleRange)
      let inside = true
      tr.changes.iterChanges((a, b) => { if (a < from || b > to) inside = false })
      return inside
    }),
    EditorState.transactionFilter.of(tr => {
      const { from, to } = tr.state.field(visibleRange)
      const clamp = (n: number) => Math.min(to, Math.max(from, n))
      const sel = tr.newSelection
      if (sel.ranges.every(r => r.from >= from && r.to <= to)) return tr
      return [tr, { selection: EditorSelection.create(sel.ranges.map(r => EditorSelection.range(clamp(r.anchor), clamp(r.head))), sel.mainIndex), sequential: true }]
    }),
    EditorView.updateListener.of(u => {
      for (const tr of u.transactions) {
        if (!tr.docChanged || tr.annotation(ySyncAnnotation) !== undefined) continue
        const { from, to } = tr.startState.field(visibleRange)
        tr.changes.iterChanges((a, b) => { if (a < from || b > to) guard.breaches++ })
      }
    })
  ]
}
