import { Extension, StateEffect, StateField } from '@codemirror/state'
import { Decoration, DecorationSet, EditorView } from '@codemirror/view'
import { cellAt } from './preview'
import { Hit, live } from './views'

// Shows a place that was searched for, and marks for a moment what was found there.

/** Long enough to find it with the eyes. */
const SHOWN = 5000

const mark = StateEffect.define<readonly Hit[]>()
const word = Decoration.mark({ class: 'found' })
const row = Decoration.line({ class: 'found-line' })
export const foundMarks: Extension = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(set, tr) {
    set = set.map(tr.changes)
    for (const e of tr.effects) {
      if (!e.is(mark)) continue
      const hits = e.value.filter(h => h.from < h.to && h.to <= tr.newDoc.length)
      set = hits.length ? Decoration.set([row.range(tr.newDoc.lineAt(hits[0].from).from), ...hits.map(h => word.range(h.from, h.to))], true) : Decoration.none
    }
    return set
  },
  provide: f => EditorView.decorations.from(f)
})

const frame = () => new Promise(requestAnimationFrame)
const timers = new WeakMap<EditorView, number>()
/** The marked cell of a drawn table. */
let marked: HTMLElement | undefined
let markedTimer = 0
function markCell(cell?: HTMLElement) {
  clearTimeout(markedTimer)
  marked?.classList.remove('found')
  marked = cell
  cell?.classList.add('found')
  if (cell) markedTimer = window.setTimeout(markCell, SHOWN)
}

/** Goes to the first of these places. The others in its line are marked as well. */
export async function showHits(view: EditorView, hits: readonly Hit[]) {
  if (!hits.length) return
  markCell()
  const at = Math.min(hits[0].from, view.state.doc.length)
  view.dispatch({ effects: [mark.of(hits), EditorView.scrollIntoView(at, { y: 'center' })] })
  clearTimeout(timers.get(view))
  timers.set(view, window.setTimeout(() => { if (live.has(view)) view.dispatch({ effects: mark.of([]) }) }, SHOWN))
  // What was not on the screen before is drawn now.
  await frame()
  await frame()
  const cell = live.has(view) && cellAt(view, at)
  if (!cell) return
  cell.scrollIntoView({ block: 'center', inline: 'nearest' })
  markCell(cell)
}

/** Finds something that is drawn only when it gets on the screen. */
export async function until<T>(look: () => T | undefined): Promise<T | undefined> {
  for (const end = performance.now() + 3000; performance.now() < end;) {
    const found = look()
    if (found !== undefined) return found
    await frame()
  }
}
