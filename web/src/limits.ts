import { EditorState, Extension, Text, Transaction } from '@codemirror/state'
import { ySyncAnnotation } from 'y-codemirror.next'

const MAX_LENGTH = 1_000_000

/** Refuses changes that make a note too large. Changes from other devices always get through. */
export const sizeLimit = (refused: () => void): Extension => EditorState.changeFilter.of(tr => {
  if (tr.annotation(ySyncAnnotation) !== undefined || tr.newDoc.length <= MAX_LENGTH || tr.newDoc.length <= tr.startState.doc.length) return true
  refused()
  return false
})

/** Whether a position lies between the two halves of a character such as an emoji. */
function splits(doc: Text, pos: number) {
  return pos > 0 && pos < doc.length && /^[\ud800-\udbff][\udc00-\udfff]$/.test(doc.sliceString(pos - 1, pos + 1))
}

/** Replacing one emoji by a similar one is reported as a change of its second half. Yjs would make two broken characters of that. */
export const wholeCharacters: Extension = EditorState.transactionFilter.of(tr => {
  if (!tr.docChanged || tr.annotation(ySyncAnnotation) !== undefined) return tr
  const before = tr.startState.doc
  const after = tr.newDoc
  const changes: { from: number; to: number; start: number; end: number }[] = []
  let widened = false
  tr.changes.iterChanges((from, to, start, end) => {
    if (splits(before, from) || splits(after, start)) { from--; start--; widened = true }
    if (splits(before, to) || splits(after, end)) { to++; end++; widened = true }
    const last = changes.at(-1)
    if (last && from <= last.to) { last.to = to; last.end = end }
    else changes.push({ from, to, start, end })
  }, true)
  if (!widened) return tr
  const userEvent = tr.annotation(Transaction.userEvent)
  return {
    changes: changes.map(c => ({ from: c.from, to: c.to, insert: after.slice(c.start, c.end) })),
    selection: tr.newSelection,
    effects: tr.effects,
    scrollIntoView: tr.scrollIntoView,
    annotations: userEvent ? Transaction.userEvent.of(userEvent) : undefined
  }
})
