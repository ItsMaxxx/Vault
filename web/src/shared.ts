import { ChangeSet, Extension, Text } from '@codemirror/state'
import { EditorView, ViewPlugin, ViewUpdate } from '@codemirror/view'
import { yCollab, ySyncAnnotation, YSyncConfig, ySyncFacet } from 'y-codemirror.next'
import * as Y from 'yjs'

// Connects an editor to the text of a note. Like `ySync` of y-codemirror.next, but while a word is being composed on a phone
// changes from elsewhere in its line wait: drawing that line anew would make the keyboard insert the word a second time.
// Only this editor shows them later. The shared text has them at once, and own edits get into it at once too.

class Shared extends YSyncConfig {
  /** Leads from the text in the editor to the shared text. */
  held: ChangeSet
  constructor(text: Y.Text) {
    super(text, null)
    this.held = ChangeSet.empty(text.length)
  }
  // Undo remembers the cursor by its place in the shared text.
  toYPos(pos: number, assoc?: number) { return super.toYPos(this.held.mapPos(pos), assoc) }
  fromYPos(at: Y.RelativePosition) {
    const { pos, assoc } = super.fromYPos(at)
    return { pos: this.held.invertedDesc.mapPos(pos), assoc }
  }
}

const sync = ViewPlugin.define(view => {
  const conf = view.state.facet(ySyncFacet) as Shared
  let timer = 0

  /** Shows changes from elsewhere, except those that have to wait. */
  function show(all: ChangeSet, wait = true) {
    const { doc, selection: { main } } = view.state
    // On Android CodeMirror looks at the last letter or Enter a moment later, and drops it if the text changes before.
    const { delayedFlush, delayedAndroidKey } = (view as unknown as { observer: { delayedFlush: number; delayedAndroidKey: unknown } }).observer
    const unread = delayedFlush > -1 || delayedAndroidKey
    const from = unread ? 0 : doc.lineAt(main.from).from, to = unread ? doc.length : doc.lineAt(main.to).to
    const busy = wait && (unread || view.compositionStarted)
    const now: { from: number; to: number; insert: Text }[] = [], later: typeof now = []
    all.iterChanges((a, b, _a, _b, insert) => (busy && a <= to && b >= from ? later : now).push({ from: a, to: b, insert }))
    const changes = ChangeSet.of(now, all.length)
    conf.held = ChangeSet.of(later, all.length).map(changes)
    if (now.length) view.dispatch({ changes, annotations: ySyncAnnotation.of(conf) })
    // Asking again notices every end of the word, also one without an event.
    clearTimeout(timer)
    if (later.length) timer = window.setTimeout(() => show(conf.held), 100)
  }

  const observer = (event: Y.YTextEvent, tr: Y.Transaction) => {
    if (tr.origin === conf) return
    const changes = []
    let at = 0
    for (const { insert, delete: gone = 0, retain = 0 } of event.delta) {
      changes.push({ from: at, to: at + gone, insert: insert as string | undefined })
      at += gone + retain
    }
    // Undo is an own change and must be seen.
    show(conf.held.compose(ChangeSet.of(changes, conf.held.newLength)), !(tr.origin instanceof Y.UndoManager))
  }
  conf.ytext.observe(observer)

  return {
    update(u: ViewUpdate) {
      if (!u.docChanged || u.transactions[0]?.annotation(ySyncAnnotation) === conf) return
      // At the same place the own text comes first, so the word stays whole.
      const changes = u.changes.map(conf.held, true)
      conf.held = conf.held.map(u.changes)
      conf.ytext.doc.transact(() => {
        let moved = 0
        changes.iterChanges((from, to, _from, _to, insert) => {
          if (to > from) conf.ytext.delete(from + moved, to - from)
          if (insert.length) conf.ytext.insert(from + moved, insert.toString())
          moved += insert.length - (to - from)
        })
      }, conf)
    },
    destroy() {
      clearTimeout(timer)
      conf.ytext.unobserve(observer)
    }
  }
})

export function sharedText(text: Y.Text, undoManager: Y.UndoManager): Extension {
  // The first two parts are the ones replaced here, the others are for undo.
  return [ySyncFacet.of(new Shared(text)), sync, (yCollab(text, null, { undoManager }) as Extension[]).slice(2)]
}

/** Whether an editor shows what is in the note, apart from what waits. */
export function agrees(view: EditorView, text: Y.Text) {
  return (view.state.facet(ySyncFacet) as Shared).held.apply(view.state.doc).toString() === text.toString()
}
