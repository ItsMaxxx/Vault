import { defaultKeymap, indentWithTab, insertNewlineAndIndent } from '@codemirror/commands'
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { EditorState, Extension, Prec, StateField } from '@codemirror/state'
import { Decoration, DecorationSet, EditorView, keymap, ViewPlugin, WidgetType } from '@codemirror/view'
import { tags as t } from '@lezer/highlight'
import { yUndoManagerKeymap } from 'y-codemirror.next'
import * as Y from 'yjs'
import { sizeLimit, wholeCharacters } from './limits'
import { attachFiles } from './attach'
import { extractKey } from './extract'
import { onFiles } from './files'
import { formatKeys } from './format'
import { frontMatter } from './links'
import { allNotes, findNote, isBase } from './notes'
import { focusAt, preview, refreshLinks } from './preview'
import { isFile } from './render'
import { foundMarks } from './reveal'
import { embedIn, findSection, MAX_DEPTH, Range, sectionOnly, visibleRange } from './section'
import { sharedText } from './shared'
import { covered, suggestions } from './suggest'
import { onNames, sync, textOf, want } from './sync'
import { notHere } from './ui'
import { host, live, measure, settings } from './views'

// With it, Chrome on Android doubles letters of the word being typed when the note changes elsewhere at that moment.
;(EditorView as unknown as { EDIT_CONTEXT: boolean }).EDIT_CONTEXT = false

let all = allNotes()
onNames.add(() => {
  const now = allNotes()
  if (now !== all) refreshLinks()
  all = now
})
onFiles.add(refreshLinks)

const look = syntaxHighlighting(HighlightStyle.define([
  { tag: t.heading1, fontSize: '1.5em', fontWeight: '700' },
  { tag: t.heading2, fontSize: '1.25em', fontWeight: '700' },
  { tag: t.heading3, fontSize: '1.1em', fontWeight: '700' },
  { tag: t.strong, fontWeight: '700' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: t.strikethrough, textDecoration: 'line-through' },
  { tag: t.monospace, fontFamily: 'ui-monospace, monospace' },
  { tag: t.processingInstruction, color: 'var(--muted)' }
]))

/** Undo history per place in a page. It outlives the editor, which CodeMirror drops when scrolled away. */
const histories = new Map<string, Y.UndoManager>()
function history(place: string, text: Y.Text) {
  let h = histories.get(place)
  if (!h || h.scope[0] !== text) histories.set(place, h = new Y.UndoManager(text))
  return h
}

/** When the work that is running now began to build embeds. */
let begun = 0
/** Embeds of very large notes take long. After a while the others wait, so that the page can answer in between. */
function busy() {
  if (!begun) { begun = performance.now(); setTimeout(() => { begun = 0 }) }
  return performance.now() - begun > 300
}

const heights = new Map<string, number>()
const cleanups = new WeakMap<HTMLElement, () => void>()

class EmbedWidget extends WidgetType {
  constructor(readonly target: string, readonly place: string, readonly trail: Y.Text[]) { super() }
  eq(o: EmbedWidget) { return o.place === this.place }
  get estimatedHeight() { return heights.get(this.place) ?? 160 }
  ignoreEvent() { return true }

  toDOM(outer: EditorView) {
    const dom = document.createElement('div')
    dom.contentEditable = 'false'
    dom.dataset.target = this.target
    dom.addEventListener('click', e => {
      if (!dom.classList.contains('tap')) return
      e.stopPropagation()
      settings.openSheet(this.target)
    })
    const [name, ...rest] = this.target.split('#')
    const anchor = rest.join('#')
    let view: EditorView | undefined
    let text: Y.Text | undefined
    let watched: Y.Text | undefined

    let timer = 0
    const later = () => { timer ||= window.setTimeout(() => { timer = 0; show() }) }
    // Runs again when notes come, go or are renamed, and while a section is missing also when the text changes.
    const show = () => {
      const note = findNote(name)
      const now = note?.loaded ? textOf(note) : undefined
      if (view && now === text) return
      if (busy()) return later()
      if (view) destroyEditor(view)
      view = undefined
      watched?.unobserve(later)
      watched = undefined
      text = now
      const base = isBase(name)
      const range = text && anchor && !base ? findSection(text.toString(), anchor) : null
      if (note && !text) void want(note)
      const problem = !text ? !note ? `„${name}“ gibt es nicht.` : sync.lean && sync.state !== 'online' ? notHere(`„${name}“`) : `„${name}“ wird geladen …`
        : anchor && !range && !base ? `„${anchor}“ gibt es in „${name}“ nicht.`
        : this.trail.includes(text) ? `„${name}“ enthält sich selbst.`
        : this.trail.length > MAX_DEPTH ? 'Zu tief verschachtelt.' : ''
      const readOnly = settings.mode === 'sheet'
      dom.className = problem ? 'embed embed-message' : readOnly ? 'embed tap' : 'embed'
      dom.textContent = problem
      if (readOnly && !problem) { dom.role = 'button'; dom.ariaLabel = `${this.target} öffnen` }
      else dom.role = dom.ariaLabel = null
      if (problem) (watched = text)?.observe(later)
      else view = createEditor({
        parent: dom, name, text: text!, place: this.place, trail: this.trail, readOnly,
        section: range ? { ...range, anchor } : undefined, extra: leaveEmbed(outer, dom),
        // `this` in it is the note around it.
        base: base ? { view: anchor, self: this.trail.at(-1) } : undefined
      })
    }
    show()
    onNames.add(show)
    const ro = new ResizeObserver(() => {
      if (dom.offsetHeight) heights.set(this.place, dom.offsetHeight)
      measure(outer)
    })
    ro.observe(dom)
    cleanups.set(dom, () => {
      ro.disconnect()
      onNames.delete(show)
      clearTimeout(timer)
      watched?.unobserve(later)
      if (view) destroyEditor(view)
    })
    return dom
  }

  destroy(dom: HTMLElement) { cleanups.get(dom)?.() }
}

function embedDecorations(state: EditorState, page: string, trail: Y.Text[]): DecorationSet {
  const found = []
  const seen = new Map<string, number>()
  const shown = state.field(visibleRange, false) ?? { from: 0, to: state.doc.length }
  const first = state.doc.lineAt(shown.from)
  let from = first.from
  for (const text of state.doc.iterLines(first.number, state.doc.lineAt(shown.to).number + 1)) {
    const to = from + text.length
    const target = embedIn(text)
    // Pictures and other files are drawn by the preview.
    if (target && !isFile(target.split('#')[0])) {
      const count = seen.get(target) ?? 0
      seen.set(target, count + 1)
      found.push(Decoration.line({ class: 'embed-line' }).range(from))
      found.push(Decoration.widget({ widget: new EmbedWidget(target, `${page}>${target}*${count}`, trail), block: true, side: 1 }).range(to))
    }
    from = to + 1
  }
  return Decoration.set(found, true)
}

const embeds = (page: string, trail: Y.Text[]) => StateField.define<DecorationSet>({
  create: s => embedDecorations(s, page, trail),
  update: (d, tr) => tr.docChanged ? embedDecorations(tr.state, page, trail) : d,
  provide: f => EditorView.decorations.from(f)
})

/** Arrow keys walk from an embed back into the page around it. */
function leaveEmbed(host: EditorView, dom: HTMLElement): Extension {
  const leave = (dir: -1 | 1) => (view: EditorView) => {
    const sel = view.state.selection.main
    if (!sel.empty) return false
    const range = view.state.field(visibleRange, false) ?? { from: 0, to: view.state.doc.length }
    const next = view.moveVertically(sel, dir > 0)
    const edge = view.state.doc.lineAt(dir < 0 ? range.from : range.to)
    if (view.state.doc.lineAt(sel.head).number !== edge.number) return false
    // Inside a wrapped line there may still be a row to move to.
    if (next.head !== sel.head && next.head > edge.from && next.head < edge.to) return false
    const line = host.state.doc.lineAt(host.posAtDOM(dom))
    focusAt(host, dir < 0 ? line.to : Math.min(host.state.doc.length, line.to + 1))
    return true
  }
  return Prec.highest(keymap.of([{ key: 'ArrowUp', run: leave(-1) }, { key: 'ArrowDown', run: leave(1) }]))
}

function enterEmbed(dir: -1 | 1) {
  return (view: EditorView) => {
    const sel = view.state.selection.main
    if (!sel.empty || settings.mode === 'sheet') return false
    const here = view.state.doc.lineAt(sel.head)
    const n = dir > 0 ? here.number : here.number - 1
    if (n < 1 || !embedIn(view.state.doc.line(n).text)) return false
    const inner = embedAt(view, view.state.doc.line(n).to)
    // The text of a base is only there for whoever wants to change it.
    if (!inner || inner.state.facet(host).base) return false
    const range = inner.state.field(visibleRange, false) ?? { from: 0, to: inner.state.doc.length }
    focusAt(inner, dir > 0 ? range.from : range.to)
    return true
  }
}
/** The editor of the embed whose line ends here, if it is drawn at the moment. */
export function embedAt(view: EditorView, at: number): EditorView | undefined {
  for (const [inner] of live) {
    const dom = inner.dom.parentElement
    if (dom?.classList.contains('embed') && dom.closest('.cm-editor') === view.dom && view.posAtDOM(dom) === at) return inner
  }
}

/** The bar stays at the top and covers what is behind it. */
/** Nothing is left of the page once a device has been locked. */
const barHeight = (view: EditorView) => (view.dom.closest('dialog')?.querySelector('.bar') ?? document.getElementById('bar'))?.clientHeight ?? 0

/**
 * What is being read stays where it is when something above it gets another height: an embed that is drawn for the first time
 * or changed elsewhere. CodeMirror does that only with the focus or right after the wheel, and takes what is behind the bar for visible.
 */
function keepPlace(view: EditorView) {
  const { inputState, viewState } = view as unknown as { inputState: object; viewState: { scrollAnchorAt: (top: number) => unknown } }
  Object.defineProperty(inputState, 'lastWheelEvent', { get: () => Infinity, set: () => {} })
  const anchorAt = viewState.scrollAnchorAt
  viewState.scrollAnchorAt = top => {
    const height = top + barHeight(view)
    // Below this embed it is up to the editor around it. The first line never moves.
    return height > view.contentHeight ? view.lineBlockAt(0) : anchorAt.call(viewState, height)
  }
}
const measureChanges = ViewPlugin.define(view => ({ update(u) { if (u.docChanged || u.viewportChanged) measure(view) } }))

/**
 * On Android CodeMirror leaves the cursor of the browser alone for a second after a finger has moved it, so that its handles can be dragged.
 * Who types in that second and changes how the line is drawn, by a second tag for example, would go on writing somewhere else.
 * And what a button or a key selects would be lost, because the old place is read again.
 */
const keepCursor = ViewPlugin.define(view => ({
  update(u) {
    const { inputState, docView } = view as unknown as { inputState: { androidSelectionNeedsFlush: boolean; endAndroidSelection: () => void }; docView: { domChanged: unknown } }
    // `domChanged` is set while CodeMirror takes over what the browser has changed.
    if (!u.docChanged && !(u.selectionSet && !docView.domChanged)) return
    // The cursor is set right after this anyway, and not from in here.
    inputState.androidSelectionNeedsFlush = false
    inputState.endAndroidSelection()
  }
}))

export interface EditorOptions {
  parent: HTMLElement
  name: string
  text: Y.Text
  place: string
  trail?: Y.Text[]
  readOnly?: boolean
  /** Shows only this part of the note. */
  section?: Range & { anchor: string }
  extra?: Extension
  /** It is a base: which of its views is shown, and the note it is embedded in. */
  base?: { view: string; self?: Y.Text }
}

export function createEditor(o: EditorOptions): EditorView {
  const trail = [...(o.trail ?? []), o.text]
  const view = new EditorView({
    parent: o.parent,
    state: EditorState.create({
      doc: o.text.toString(),
      // In the hidden part, typing would do nothing or break the heading.
      selection: { anchor: o.base ? 0 : o.section?.to ?? frontMatter(o.text.toString()) },
      extensions: [
        host.of({ text: o.text, place: o.place, embed: trail.length > 1, base: o.base }),
        // Before the keys that lead out of an embed.
        o.base ? [] : suggestions,
        o.section ? sectionOnly(o.section, o.section.anchor) : [],
        o.extra ?? [],
        keymap.of([{ key: 'ArrowDown', run: enterEmbed(1) }, { key: 'ArrowUp', run: enterEmbed(-1) }]),
        preview(o.base !== undefined),
        foundMarks,
        o.base ? keymap.of([indentWithTab]) : [attachFiles, formatKeys, extractKey],
        keymap.of([...yUndoManagerKeymap, ...defaultKeymap]),
        look,
        EditorView.lineWrapping,
        // The sheet already stands above the buttons for writing.
        EditorView.scrollMargins.of(view => ({ top: barHeight(view), bottom: view.dom.closest('dialog') ? 0 : covered.bottom })),
        // CodeMirror turns all writing aids off by default.
        EditorView.contentAttributes.of({ 'aria-label': o.name, ...o.base ? { class: 'definition', autocapitalize: 'none' } : { autocapitalize: 'sentences', autocorrect: 'on', spellcheck: 'true', writingsuggestions: 'true' } }),
        o.readOnly ? [EditorState.readOnly.of(true), EditorView.editable.of(false)] : [],
        // Chrome on Android makes two line breaks of Enter if the selection reaches the end of a line.
        EditorView.inputHandler.of((view, from, to, text) => text === '\n\n' && from < to && insertNewlineAndIndent(view)),
        sizeLimit(() => settings.tooLarge()),
        wholeCharacters,
        sharedText(o.text, history(o.place, o.text)),
        o.base ? [] : embeds(o.place, trail),
        keepCursor,
        measureChanges
      ]
    })
  })
  keepPlace(view)
  live.set(view, o.text)
  return view
}

export function destroyEditor(view: EditorView) {
  live.delete(view)
  view.destroy()
}
