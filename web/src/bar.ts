import { Command, EditorView } from '@codemirror/view'
import { yUndoManagerKeymap } from 'y-codemirror.next'
import { activeEditor } from './attach'
import { showsBase } from './base-view'
import { extract } from './extract'
import { buttonDeeper, buttonHigher, nextHeading, toggleBullets, toggleInline, toggleNumbers, toggleQuote, toggleTask, wrapLink } from './format'
import { frontMatter } from './links'
import { covered, offerInserts } from './suggest'
import { $, count, storage } from './ui'
import { live } from './views'

// The buttons for writing. They are there while the cursor is in a note: on a touch screen always, elsewhere if somebody wants them.

const bar = $('format')
const toggle = $('format-toggle')
const RUN: Record<string, Command> = {
  insert: offerInserts, link: wrapLink, bold: toggleInline('**'), italic: toggleInline('*'), mark: toggleInline('=='), strike: toggleInline('~~'), code: toggleInline('`'),
  heading: nextHeading, bullets: toggleBullets, numbers: toggleNumbers, task: toggleTask, deeper: buttonDeeper, higher: buttonHigher, quote: toggleQuote,
  extract: view => { extract(view); return true }, undo: yUndoManagerKeymap[0].run!, redo: yUndoManagerKeymap[1].run!
}
// The cursor and the keyboard of a phone stay.
bar.onmousedown = e => e.preventDefault()
for (const b of bar.querySelectorAll<HTMLElement>('[data-run]')) {
  b.tabIndex = -1
  b.onclick = () => { const view = activeEditor(); if (view) RUN[b.dataset.run!](view) }
}

/** How much of the page lies behind the keyboard. Safari does not make the page smaller for it. */
let hidden = 0
let wanted = matchMedia('(pointer: coarse)').matches || storage(() => localStorage.getItem('format')) === 'true'
function show() {
  const view = activeEditor()
  bar.hidden = !wanted || !view || view.state.readOnly || showsBase(view)
  covered.bottom = hidden + (bar.hidden ? 0 : bar.offsetHeight)
  // The sheet stands on it, or a short note in it would be hidden.
  document.documentElement.style.setProperty('--covered', `${covered.bottom}px`)
  toggle.ariaPressed = String(wanted)
}
toggle.onmousedown = e => e.preventDefault()
toggle.onclick = () => { wanted = !wanted; storage(() => localStorage.setItem('format', String(wanted))); show() }
// Between two editors nothing has the focus for a moment.
for (const type of ['focusin', 'focusout']) addEventListener(type, () => setTimeout(show))
show()

const seen = window.visualViewport
const lift = () => {
  hidden = seen && seen.scale === 1 ? Math.max(0, Math.round(innerHeight - seen.height - seen.offsetTop)) : 0
  bar.style.setProperty('--keyboard', `${hidden}px`)
  show()
}
seen?.addEventListener('resize', lift)
seen?.addEventListener('scroll', lift)

// --- How many words the note has

const WORD = /[\p{L}\p{N}]+(?:['’.,:-][\p{L}\p{N}]+)*/gu
export const countWords = (text: string) => text.match(WORD)?.length ?? 0
let shown: EditorView | undefined
let timer = 0
export function showWords(view: EditorView) {
  shown = view
  const { state } = view
  if (showsBase(view)) { $('words').textContent = ''; return }
  const { from, to, empty } = state.selection.main
  const text = state.doc.toString()
  const all = countWords(text.slice(frontMatter(text)))
  $('words').textContent = empty ? count(all, 'Wort', 'Wörter') : `${countWords(state.sliceDoc(from, to))} von ${count(all, 'Wort', 'Wörtern')}`
}
/** Counting a long note takes a moment, so it waits for a pause. */
export function wordsLater() {
  clearTimeout(timer)
  timer = window.setTimeout(() => { if (shown && live.has(shown)) showWords(shown) }, 400)
}
