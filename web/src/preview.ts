import { ensureSyntaxTree, syntaxTree } from '@codemirror/language'
import { cursorLineBoundaryBackward, cursorLineBoundaryForward, selectLineBoundaryBackward, selectLineBoundaryForward } from '@codemirror/commands'
import { EditorSelection, EditorState, Extension, Prec, Range as Marked, SelectionRange, StateEffect, StateField, Text } from '@codemirror/state'
import { Command, Decoration, DecorationSet, EditorView, keymap, ViewPlugin, ViewUpdate, WidgetType } from '@codemirror/view'
import { SyntaxNode, SyntaxNodeRef, Tree } from '@lezer/common'
import type * as Y from 'yjs'
import { BaseBlock } from './base-view'
import { findFile } from './files'
import { inSingleQuotes, wikiParts } from './links'
import { isColumn, obsidianMarkdown, walk } from './markdown'
import { definitions, formula } from './math'
import { enterPanel, PanelBlock } from './panel'
import { isPicture, pictureHeight, pictureSize } from './pictures'
import { readProperties } from './properties'
import { BREAK, element, Embedded, embeddedFile, imageLabel, imageTarget, insideLink, linkAttributes, linkText, linkUrl, markdownTarget, PLAIN_TAGS, renderFile, renderTable, targetOf, webAddress, WRAPPERS } from './render'
import { visibleRange } from './section'
import { tagName } from './tags'
import { host, live, measure, settings, Target } from './views'

// Shows a note as it is meant to be read: marks are hidden, tables and formulas are drawn. Where the cursor is, the text itself
// stands, so that everything can be edited. The text never changes by being shown.

// --- Where the text itself is shown

const focused = StateEffect.define<boolean>()
const held = StateEffect.define<boolean>()
/** Names have changed, so links may lead somewhere else. */
const renamed = StateEffect.define()

interface Shown { focused: boolean; held: boolean; ranges: readonly { from: number; to: number }[] }
/**
 * The cursor, but only while the editor has the focus. While the mouse is pressed nothing changes: the text would move away
 * under it, and a click would select something.
 */
const shown = StateField.define<Shown>({
  create: () => ({ focused: false, held: false, ranges: [] }),
  update(was, tr) {
    const now = { ...was }
    for (const e of tr.effects) {
      if (e.is(focused)) now.focused = e.value
      if (e.is(held)) now.held = e.value
    }
    if (now.held) {
      if (tr.docChanged) now.ranges = was.ranges.map(r => ({ from: tr.changes.mapPos(r.from, -1), to: tr.changes.mapPos(r.to, 1) }))
    } else now.ranges = now.focused ? tr.newSelection.ranges : []
    const same = now.ranges.length === was.ranges.length && now.ranges.every((r, i) => r.from === was.ranges[i].from && r.to === was.ranges[i].to)
    return same && now.focused === was.focused && now.held === was.held ? was : same ? { ...now, ranges: was.ranges } : now
  }
})
const touched = (state: EditorState, from: number, to: number) => state.field(shown).ranges.some(r => r.from <= to && r.to >= from)
const rangesChanged = (a: EditorState, b: EditorState) => a.field(shown).ranges !== b.field(shown).ranges

const holdMouse = ViewPlugin.fromClass(class {
  release = () => {
    removeEventListener('mouseup', this.release, true)
    removeEventListener('dragend', this.release, true)
    // After CodeMirror is done with the click.
    setTimeout(this.settle)
  }
  settle = () => {
    if (!live.has(this.view) || !this.view.state.field(shown).held) return
    const hidden = this.view.plugin(marks)?.decorations
    const selection = hidden && settled(this.view.state, hidden, this.view.state.selection.main)
    this.view.dispatch({ effects: held.of(false), ...selection && { selection } })
  }
  constructor(readonly view: EditorView) {}
  press() {
    this.view.dispatch({ effects: held.of(true) })
    addEventListener('mouseup', this.release, true)
    addEventListener('dragend', this.release, true)
  }
  destroy() {
    removeEventListener('mouseup', this.release, true)
    removeEventListener('dragend', this.release, true)
  }
}, { eventHandlers: { mousedown(e) { if (!e.button) this.press() } } })

// --- Links

export function linkIn(event: Event): HTMLElement | null {
  const link = event.target instanceof Element ? event.target.closest<HTMLElement>('.link') : null
  return link && (link.dataset.url ?? link.dataset.name ?? link.dataset.tag) !== undefined ? link : null
}
/** In a link whose text is being edited a click only moves the cursor. */
const follows = (link: HTMLElement, event: MouseEvent) => event.button < 2 && (event.ctrlKey || event.metaKey || event.button === 1 || !link.classList.contains('open'))

const followLinks = EditorView.domEventHandlers({
  // Otherwise the cursor lands in the link, and on a phone the keyboard comes up.
  mousedown(event) {
    const link = linkIn(event)
    if (!link || !follows(link, event)) return false
    event.preventDefault()
    return true
  },
  click: follow,
  auxclick: follow
})
export function follow(event: MouseEvent, view: EditorView) {
  const link = linkIn(event)
  if (!link || !follows(link, event)) return false
  // An embed on a phone opens its sheet on every other tap.
  event.stopPropagation()
  event.preventDefault()
  settings.openLink(targetOf(link), view, event.ctrlKey || event.metaKey || event.button === 1)
  return true
}

function partsOf(state: EditorState, node: SyntaxNodeRef) {
  const parts = wikiParts(state.sliceDoc(node.from, node.to).replace(/^!?\[\[|\]\]$/g, ''))
  // An apostrophe in the YAML block.
  if (parts.name.includes("''") && node.node.parent?.name === 'FrontMatter' && inSingleQuotes(state.sliceDoc(state.doc.lineAt(node.from).from, node.from))) parts.name = parts.name.replaceAll("''", "'")
  return parts
}

/** Opens the link the cursor is in. */
function followAtCursor(view: EditorView) {
  const { head } = view.state.selection.main
  for (const side of [-1, 1] as const) {
    for (let node: SyntaxNode | null = treeOf(view.state).resolveInner(head, side); node; node = node.parent) {
      const target = targetOfNode(view.state, node)
      if (target) { settings.openLink(target, view, false); return true }
    }
  }
  return false
}
function targetOfNode(state: EditorState, node: SyntaxNode): Target | null {
  if (node.name === 'WikiLink') return partsOf(state, node)
  if (node.name === 'Tag') return insideLink(node) ? null : { name: '', anchor: '', tag: tagName(state.sliceDoc(node.from, node.to)) }
  if (node.name === 'Link') {
    const url = linkUrl(node)
    return url ? markdownTarget(state.sliceDoc(url.from, url.to)) : null
  }
  const url = node.name === 'URL' && !insideLink(node) && webAddress(state.sliceDoc(node.from, node.to))
  return url ? { name: '', anchor: '', url } : null
}

// --- The tree

/** The whole tree if it takes only a moment. Otherwise CodeMirror goes on in the background and says when there is more. */
const treeOf = (state: EditorState): Tree => ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state)

/** The commands the formulas of a note define, for all of its formulas. */
const macros = new WeakMap<Text, string>()
function macrosOf(state: EditorState, tree: Tree): string {
  const known = macros.get(state.doc)
  if (known !== undefined) return known
  let found = ''
  const text = state.doc.toString()
  for (const { index } of text.matchAll(/\$[^$]*\\(?:\w*newcommand|\w*newenvironment|Declare|g?def|let)(?![a-z])/g)) {
    let node: SyntaxNode | null = tree.resolveInner(index, 1)
    while (node && node.name !== 'Math' && node.name !== 'BlockMath') node = node.parent
    if (node) found += definitions(texOf(state.doc, node))
  }
  // The rest of a large note may have more.
  if (tree.length >= state.doc.length) macros.set(state.doc, found)
  return found
}
/** What is between the dollar signs, without the marks of a quote around it. */
function texOf(doc: Text, node: SyntaxNode): string {
  const ends = node.getChildren('MathMark')
  let out = '', at = ends[0].to
  for (const mark of node.getChildren('QuoteMark')) {
    if (mark.from < at) continue
    out += doc.sliceString(at, mark.from)
    at = mark.to
  }
  return out + doc.sliceString(at, ends[1]?.from ?? node.to)
}

// --- Marks, links, boxes: only for what is on the screen

const hide = Decoration.replace({})
/** Hides what makes the line what it is. The cursor stays behind it. */
const hideStart = Decoration.replace({ start: true })
const lineClass = new Map<string, Decoration>()
function line(name: string) {
  let found = lineClass.get(name)
  if (!found) lineClass.set(name, found = Decoration.line({ class: name }))
  return found
}

class Checkbox extends WidgetType {
  constructor(readonly checked: boolean) { super() }
  eq(o: Checkbox) { return o.checked === this.checked }
  ignoreEvent() { return true }
  toDOM(view: EditorView) {
    const box = document.createElement('input')
    box.type = 'checkbox'
    box.className = 'task'
    box.checked = this.checked
    box.ariaLabel = 'Erledigt'
    // The cursor stays where it is, and the keyboard of a phone stays away.
    box.onmousedown = e => e.preventDefault()
    box.onclick = e => {
      e.stopPropagation()
      // The widget follows the text. If the change is refused, it still shows what is true.
      e.preventDefault()
      const at = view.posAtDOM(box)
      const mark = /^(?:[-*+]|\d+[.)])?[ \t]*\[([ xX])\]/.exec(view.state.sliceDoc(at, view.state.doc.lineAt(at).to))
      if (!mark) return
      const from = at + mark[0].length - 2
      view.dispatch({ changes: { from, to: from + 1, insert: mark[1] === ' ' ? 'x' : ' ' }, userEvent: 'input.toggle' })
    }
    return box
  }
}

class Formula extends WidgetType {
  constructor(readonly tex: string, readonly display: boolean, readonly macros: string) { super() }
  eq(o: Formula) { return o.tex === this.tex && o.display === this.display && o.macros === this.macros }
  ignoreEvent() { return true }
  toDOM(view: EditorView) {
    const dom = formula(this.tex, this.display, () => measure(view), this.macros)
    // A phone would put the cursor anywhere but here.
    dom.onmousedown = e => { if (!view.state.readOnly) e.preventDefault() }
    dom.onclick = () => { if (!view.state.readOnly) focusAt(view, view.posAtDOM(dom) + (this.display ? 2 : 1)) }
    return dom
  }
}

/** An attachment in the text: a picture, or the name of a file that can be opened. */
class Attached extends WidgetType {
  /** Changes with everything that decides how it looks. */
  readonly key: string
  readonly version: string
  /** `alone` in its line, which then begins with this. */
  constructor(readonly what: Embedded, readonly alone?: string) {
    super()
    this.key = JSON.stringify([what, alone])
    const file = findFile(what.name)
    this.version = file ? `${file.path} ${file.v}` : linkAttributes(what).class
  }
  eq(o: Attached) { return o.key === this.key && o.version === this.version }
  get estimatedHeight() {
    if (this.alone === undefined) return -1
    if (!isPicture(this.what.name)) return 36
    return heights.get(this.key + this.version) ?? pictureHeight(findFile(this.what.name), pictureSize(this.what.label), (document.getElementById('editor')?.clientWidth ?? 800) - 32)
  }
  ignoreEvent() { return true }
  toDOM(view: EditorView) {
    const edit = () => { if (view.dom.contains(dom)) focusAt(view, view.state.doc.lineAt(view.posAtDOM(dom)).to) }
    const changed = () => {
      if (this.alone !== undefined && dom.offsetHeight) heights.set(this.key + this.version, dom.offsetHeight)
      measure(view)
    }
    const shown = renderFile(this.what, changed, view.state.readOnly ? undefined : edit)
    if (!isPicture(this.what.name)) for (const type of ['click', 'auxclick'] as const) shown.addEventListener(type, e => follow(e, view))
    if (this.alone === undefined) { shown.contentEditable = 'false'; return shown }
    const dom = document.createElement('div')
    dom.className = `attachment${this.alone.includes('>') ? ' quote' : ''}`
    dom.contentEditable = 'false'
    // A tab is as wide as four letters, like in the text.
    const indent = this.alone.replace(/[\s\S]*>/, '').replace(/\t/g, '    ').length
    if (indent) dom.style.marginLeft = `${indent}ch`
    dom.append(shown)
    // Beside the picture there is room for the cursor.
    dom.addEventListener('mousedown', e => { if (!view.state.readOnly) e.preventDefault() })
    dom.addEventListener('click', e => { if (!e.defaultPrevented && !view.state.readOnly) edit() })
    return dom
  }
}

class Break extends WidgetType {
  eq() { return true }
  toDOM() { return document.createElement('br') }
}
/** Other words than those in the text, also as a link. */
class Words extends WidgetType {
  constructor(readonly text: string, readonly attributes: Record<string, string> = {}) { super() }
  eq(o: Words) { return o.text === this.text && JSON.stringify(o.attributes) === JSON.stringify(this.attributes) }
  ignoreEvent() { return false }
  toDOM() { return element('span', this.attributes, this.text) }
}

const CALLOUT = /^[\s>]*\[!(\s*[^\]\s][^\]]*)\]([+-]?)[ \t]*/
const KINDS: Record<string, string> = {
  tip: 'good', hint: 'good', important: 'good', success: 'good', check: 'good', done: 'good',
  warning: 'warn', caution: 'warn', attention: 'warn', question: 'warn', help: 'warn', faq: 'warn',
  failure: 'bad', fail: 'bad', missing: 'bad', danger: 'bad', error: 'bad', bug: 'bad',
  quote: 'calm', cite: 'calm', example: 'plan', abstract: 'plan', summary: 'plan', tldr: 'plan'
}

function decorate(view: EditorView): DecorationSet {
  const { state } = view
  const { doc } = state
  const out: Marked<Decoration>[] = []
  const tree = treeOf(state)
  const blocks = state.field(drawn).set
  const read = (from: number, to: number) => doc.sliceString(from, to)
  /** Tags such as `<u>` that are still open, per element they are in. */
  let tags: { name: string; from: number; to: number; parent: number }[] = []
  /** Where a table ends whose text is shown. Its rows stay one line each. */
  let raw = 0
  const lines = (from: number, to: number, name: string, screen: { from: number; to: number }) => {
    for (let at = Math.max(from, doc.lineAt(screen.from).from); at <= Math.min(to, screen.to); at = doc.lineAt(at).to + 1) out.push(line(name).range(doc.lineAt(at).from))
  }
  const conceal = (from: number, to: number, instead = hide) => { if (to > from && doc.lineAt(from).to >= to) out.push(instead.range(from, to)) }

  for (const screen of view.visibleRanges) {
    tags = []
    raw = 0
    walk(tree, screen.from, screen.to, ref => {
      const { name, from, to } = ref
      if (name === 'Table' || name === 'BlockMath') {
        let covered = false
        blocks.between(from, to, () => { covered = true; return false })
        if (covered) return false
        // Beside a bullet it is part of the line.
        if (name === 'BlockMath' && ref.node.getChildren('MathMark').length > 1 && !touched(state, from, to)) {
          conceal(from, to, Decoration.replace({ widget: new Formula(texOf(doc, ref.node), true, macrosOf(state, tree)) }))
          return false
        }
        if (name === 'Table') { lines(from, to, 'raw', screen); raw = to }
      } else if (name.startsWith('ATXHeading')) {
        const mark = ref.node.getChild('HeaderMark')!
        const row = doc.lineAt(from)
        const text = /^[ \t]+(?=\S)/.exec(doc.sliceString(mark.to, row.to))
        if (text && !touched(state, row.from, row.to)) conceal(mark.from, mark.to + text[0].length, hideStart)
      } else if (WRAPPERS[name]) {
        const marks = ref.node.firstChild && [ref.node.firstChild, ref.node.lastChild!]
        if (name === 'InlineCode' || name === 'Highlight') out.push(Decoration.mark({ class: name === 'InlineCode' ? 'code' : 'marked' }).range(from, to))
        if (marks && !touched(state, from, to)) for (const mark of marks) if (mark.name.endsWith('Mark')) conceal(mark.from, mark.to)
      } else if (name === 'FencedCode' && !isColumn(ref, read) || name === 'FrontMatter') {
        let covered = false
        blocks.between(from, to, (a, b) => { if (a < b) { covered = true; return false } })
        if (covered) return false
        lines(from, to, name === 'FrontMatter' ? 'front' : 'code-line', screen)
      }
      else if (name === 'HorizontalRule') {
        const row = doc.lineAt(from)
        if (!touched(state, row.from, row.to)) { out.push(line('rule').range(row.from)); conceal(from, to) }
      } else if (name === 'Blockquote') {
        const first = doc.lineAt(from)
        const callout = CALLOUT.exec(doc.sliceString(from, first.to))
        const kind = callout?.[1].trim().toLowerCase()
        lines(from, to, kind ? `quote callout ${KINDS[kind] ?? 'note'}` : 'quote', screen)
        if (callout && first.to >= screen.from) {
          out.push(line('callout-title').range(first.from))
          const at = from + callout[0].indexOf('[!')
          const bare = from + callout[0].length >= first.to
          const title = kind![0].toUpperCase() + kind!.slice(1)
          if (!touched(state, first.from, first.to)) conceal(at, from + callout[0].length, bare ? Decoration.replace({ widget: new Words(title) }) : hideStart)
        }
      } else if (name === 'QuoteMark') {
        const row = doc.lineAt(from)
        if (!touched(state, row.from, row.to)) conceal(from, to + Number(doc.sliceString(to, to + 1) === ' '), hideStart)
      } else if (name === 'TaskMarker') {
        const row = doc.lineAt(from)
        const checked = /x/i.test(doc.sliceString(from, to))
        const bullet = /[-*+][ \t]+$/.exec(doc.sliceString(row.from, from))?.[0].length ?? 0
        if (checked) out.push(line('done').range(row.from))
        if (!touched(state, from - bullet, to)) conceal(from - bullet, to + 1, Decoration.replace({ widget: new Checkbox(checked) }))
        return false
      } else if ((name === 'WikiLink' || name === 'Image') && !touched(state, from, to) && embeddedFile(doc, ref)) {
        let covered = false
        blocks.between(from, to, (a, b) => { if (a < b) { covered = true; return false } })
        if (!covered) conceal(from, to, Decoration.replace({ widget: new Attached(embeddedFile(doc, ref)!) }))
        return false
      } else if (name === 'Image') {
        // Loading a picture from the web would tell somebody there who reads this and when.
        const target = imageTarget(doc, ref.node)
        if (target?.url && !touched(state, from, to)) {
          conceal(from, to, Decoration.replace({ widget: new Words(`Bild im Internet: ${imageLabel(doc, ref.node) || target.url}`, linkAttributes(target)) }))
          return false
        }
      } else if (name === 'WikiLink') {
        const source = doc.sliceString(from, to)
        const embed = source[0] === '!'
        const start = from + (embed ? 3 : 2)
        const parts = partsOf(state, ref)
        const open = touched(state, from, to)
        const attributes = linkAttributes(parts)
        // The text of an embed is a width.
        const label = parts.label >= 0 && !embed && start + parts.label < to - 2
        if (!open && !label && (parts.anchor || parts.label >= 0)) {
          conceal(from, to, Decoration.replace({ widget: new Words(linkText(parts.name, parts.anchor), attributes) }))
          return false
        }
        out.push(Decoration.mark({ attributes: { ...attributes, class: attributes.class + (open ? ' open' : '') } }).range(from, to))
        if (!open) { conceal(from, label ? start + parts.label : start); conceal(to - 2, to) }
        return false
      } else if (name === 'Link') {
        const target = targetOfNode(state, ref.node)
        const marks = ref.node.getChildren('LinkMark')
        if (!target || marks.length < 2 || marks[0].to === marks[1].from) return
        const open = touched(state, from, to)
        const attributes = linkAttributes(target)
        out.push(Decoration.mark({ attributes: { ...attributes, class: attributes.class + (open ? ' open' : '') } }).range(from, to))
        if (!open) { conceal(marks[0].from, marks[0].to); conceal(marks[1].from, to) }
      } else if (name === 'Tag') {
        const target = targetOfNode(state, ref.node)
        if (target) out.push(Decoration.mark({ attributes: { ...linkAttributes(target), class: touched(state, from, to) ? 'link tag open' : 'link tag' } }).range(from, to))
      } else if (name === 'URL') {
        const target = targetOfNode(state, ref.node)
        if (target) out.push(Decoration.mark({ attributes: { ...linkAttributes(target), class: touched(state, from, to) ? 'link web open' : 'link web' } }).range(from, to))
      } else if (name === 'Math') {
        const size = doc.sliceString(from, from + 2) === '$$' ? 2 : 1
        if (!touched(state, from, to)) conceal(from, to, Decoration.replace({ widget: new Formula(doc.sliceString(from + size, to - size), size === 2, macrosOf(state, tree)) }))
        return false
      } else if (name === 'Escape') {
        if (!touched(state, from, to)) conceal(from, from + 1)
      } else if (name === 'HTMLTag') {
        const source = doc.sliceString(from, to)
        const tag = PLAIN_TAGS.exec(source)
        const parent = ref.node.parent!.from
        if (BREAK.test(source)) { if (from >= raw && !touched(state, from, to)) conceal(from, to, Decoration.replace({ widget: new Break() })) }
        else if (tag && !tag[1]) tags.push({ name: tag[2].toLowerCase(), from, to, parent })
        else if (tag) {
          const at = tags.findLastIndex(t => t.name === tag[2].toLowerCase() && t.parent === parent)
          if (at < 0) return
          const [begin] = tags.splice(at)
          if (from > begin.to) out.push(Decoration.mark({ tagName: begin.name }).range(begin.to, from))
          if (!touched(state, begin.from, to)) { conceal(begin.from, begin.to); conceal(from, to) }
        }
      }
    }, read)
  }
  return Decoration.set(out, true)
}

const marks = ViewPlugin.fromClass(class {
  decorations: DecorationSet
  tree: Tree
  constructor(view: EditorView) { this.decorations = decorate(view); this.tree = syntaxTree(view.state) }
  /** When a finger was last on the screen. */
  touch = 0
  update(u: ViewUpdate) {
    // A tap moves the cursor without a press of the mouse. What it hit is what was shown until now.
    const { main } = u.state.selection
    if (u.selectionSet && !u.docChanged && main.empty && !u.state.field(shown).held && Date.now() - this.touch < 700) {
      const selection = settled(u.state, this.decorations, main)
      if (selection) queueMicrotask(() => { if (live.has(u.view) && u.view.state.selection.main.eq(main)) u.view.dispatch({ selection }) })
    }
    const tree = syntaxTree(u.state)
    if (!u.docChanged && !u.viewportChanged && tree === this.tree && !rangesChanged(u.startState, u.state)
      && !u.transactions.some(tr => tr.effects.some(e => e.is(renamed)))) return
    this.tree = tree
    this.decorations = decorate(u.view)
  }
}, { decorations: p => p.decorations, eventHandlers: { touchend() { this.touch = Date.now() } } })

/**
 * At the edge of a line one means the edge, not a place between hidden marks: a new line would break the link there.
 * Returns where the selection should be, or nothing if it is right.
 */
function settled(state: EditorState, hidden: DecorationSet, range: SelectionRange, headOnly = false): EditorSelection | undefined {
  const outward = (pos: number, dir: -1 | 1) => {
    const row = state.doc.lineAt(pos)
    let at = pos
    for (let moved = true; moved;) {
      moved = false
      hidden.between(at, at, (from, to, { spec }) => {
        if (spec.widget || spec.class || spec.attributes || spec.tagName || from === to || (dir > 0 ? to <= at || from > at : from >= at || to < at)) return
        if (dir < 0 && spec.start) return
        at = dir > 0 ? to : from
        moved = true
        return false
      })
    }
    // Only if nothing but hidden marks is left up to the edge, or to what begins the line.
    let edge = at === (dir > 0 ? row.to : row.from)
    if (dir < 0 && !edge) hidden.between(at, at, (_, to, { spec }) => { if (to === at && (spec.start || spec.widget instanceof Checkbox)) edge = true })
    if (!edge) at = pos
    // Typing before a box would make it text.
    if (dir < 0) hidden.between(at, at, (from, to, { spec }) => { if (from === at && spec.widget instanceof Checkbox) at = to })
    return at
  }
  let { anchor, head } = range
  if (range.empty) {
    head = outward(head, 1)
    if (head === range.head) head = outward(head, -1)
    anchor = head
  } else {
    head = outward(head, head > anchor ? 1 : -1)
    if (!headOnly) anchor = outward(anchor, head > anchor ? -1 : 1)
  }
  return anchor === range.anchor && head === range.head ? undefined : EditorSelection.single(anchor, head)
}
const toEdge = (run: Command): Command => view => {
  const hidden = view.plugin(marks)?.decorations
  const done = run(view)
  const { main } = view.state.selection
  const selection = hidden && settled(view.state, hidden, main, true)
  if (selection) view.dispatch({ selection, scrollIntoView: true, userEvent: 'select' })
  return done
}
const edges = [['Home', 'Cmd-ArrowLeft', cursorLineBoundaryBackward, selectLineBoundaryBackward], ['End', 'Cmd-ArrowRight', cursorLineBoundaryForward, selectLineBoundaryForward]] as const

/** Text marked in a drawn table is only there to be copied. For the editor its old cursor still counts, somewhere else in the note. */
function markedInBlock(view: EditorView): boolean {
  const { anchorNode } = getSelection()!
  const block = (anchorNode instanceof Element ? anchorNode : anchorNode?.parentElement)?.closest('.table, .formula, .attachment, .properties, .base')
  return block?.closest('.cm-content') === view.contentDOM
}
/** Behind a formula at the end of a line, a phone would put the cursor at its start. */
const clickBehind = EditorView.domEventHandlers({
  click(event, view) {
    const line = event.target
    if (!(line instanceof HTMLElement) || !line.classList.contains('cm-line') || view.state.readOnly || !view.state.selection.main.empty) return false
    const last = [...line.childNodes].findLast(n => !(n instanceof HTMLElement && n.classList.contains('cm-widgetBuffer')))
    if (!(last instanceof HTMLElement) || !last.classList.contains('math')) return false
    const { right, top } = last.getBoundingClientRect()
    if (event.clientX < right || event.clientY < top) return false
    focusAt(view, view.state.doc.lineAt(view.posAtDOM(line)).to)
    return true
  }
})
const CHROME = /Chrome\//.test(navigator.userAgent)
const guardInput = Prec.highest(EditorView.domEventHandlers({
  keydown(event, view) {
    // A key may come before the browser gets around to the end of the click.
    if (!['Control', 'Meta', 'Shift', 'Alt'].includes(event.key)) view.plugin(holdMouse)?.settle()
    return markedInBlock(view) && !((event.ctrlKey || event.metaKey) && event.key.length === 1) && !['Control', 'Meta', 'Shift', 'Alt', 'Escape'].includes(event.key) && !/^F\d/.test(event.key)
  },
  // Who comes with the Tab key has no cursor yet if the note begins with something drawn. The first letters would be lost.
  focus(_, view) {
    if (view.state.field(shown).held || getSelection()!.anchorNode && !markedInBlock(view)) return false
    const at = view.domAtPos(view.state.selection.main.head)
    getSelection()!.collapse(at.node, at.offset)
    return false
  },
  // Composing over several differently formatted pieces doubles the first letter in Chrome. So what is selected goes before it begins.
  compositionstart(_, view) {
    if (CHROME && !view.state.readOnly && !view.state.selection.main.empty && !markedInBlock(view)) view.dispatch(view.state.replaceSelection(''), { userEvent: 'delete.selection' })
    return false
  },
  beforeinput(event, view) {
    if (markedInBlock(view)) return true
    // CodeMirror would read the text back from the page, and there it misses the line break after a drawn block.
    if (event.inputType !== 'insertText' || !event.data || !event.cancelable || view.composing || view.state.readOnly || view.state.selection.main.empty) return false
    view.dispatch(view.state.replaceSelection(event.data), { userEvent: 'input.type', scrollIntoView: true })
    return true
  }
}))

// --- Tables and formulas over several lines: for the whole note, because they change how high it is

const heights = new Map<string, number>()
let names = 0

abstract class Block extends WidgetType {
  readonly source: string
  /** Links in it depend on the names of all notes. */
  readonly names = names
  /** The text and its tree from back then: the block is drawn later, but looks the same as long as its text does. */
  constructor(readonly doc: Text, readonly node: SyntaxNode, readonly from: number, to: number, readonly macros: string) {
    super()
    this.source = doc.sliceString(from, to)
  }
  eq(o: Block) { return o.constructor === this.constructor && o.source === this.source && o.names === this.names && o.macros === this.macros }
  get estimatedHeight() { return heights.get(this.source) ?? this.source.split('\n').length * 36 }
  ignoreEvent() { return true }
  abstract draw(view: EditorView, changed: () => void): HTMLElement
  /** Where the cursor goes, counted from the start of the text. */
  abstract place(event: MouseEvent): number
  toDOM(view: EditorView) {
    const changed = () => { if (dom.offsetHeight) heights.set(this.source, dom.offsetHeight); measure(view) }
    const dom = this.draw(view, changed)
    dom.contentEditable = 'false'
    dom.addEventListener('click', e => {
      if (e.defaultPrevented || view.state.readOnly || getSelection()?.toString()) return
      const at = view.posAtDOM(dom)
      focusAt(view, Math.min(at + this.place(e), view.state.doc.length))
    })
    return dom
  }
}

class TableBlock extends Block {
  draw(view: EditorView, changed: () => void) {
    const dom = document.createElement('div')
    dom.className = `table${/^\s*>/.test(this.source) ? ' quote' : ''}`
    dom.append(renderTable(this.doc, this.node, changed, this.macros))
    dom.addEventListener('mousedown', e => { if (linkIn(e)) e.preventDefault() })
    for (const type of ['click', 'auxclick'] as const) dom.addEventListener(type, e => follow(e, view))
    return dom
  }
  place(e: MouseEvent) { return this.node.from - this.from + Number((e.target as Element).closest<HTMLElement>('[data-at]')?.dataset.at ?? 0) }
}
class FormulaBlock extends Block {
  draw(_: EditorView, changed: () => void) {
    const dom = document.createElement('div')
    dom.className = `formula${/^\s*>/.test(this.source) ? ' quote' : ''}`
    dom.append(formula(texOf(this.doc, this.node).trim(), true, changed, this.macros))
    return dom
  }
  place() { return this.source.indexOf('$$') + 2 }
}

interface Drawn { set: DecorationSet; tree: Tree }
function drawBlocks(state: EditorState, was?: DecorationSet): Drawn {
  const tree = treeOf(state)
  const { doc } = state
  const { from: start, to: stop } = state.field(visibleRange, false) ?? { from: 0, to: doc.length }
  const out: Marked<Decoration>[] = []
  const { base, place } = state.facet(host)
  if (base) return { set: wholeBase(state, base.view, base.self), tree }
  let bases = 0
  walk(tree, start, stop, node => {
    if (node.name === 'FrontMatter') {
      const last = doc.lineAt(node.to)
      const properties = !start && last.to <= stop && !touched(state, 0, last.to) && readProperties(doc.sliceString(0, Math.min(last.to + 1, doc.length)))
      if (properties) out.push(Decoration.replace({ widget: new PanelBlock(properties, doc.sliceString(0, last.to), names), block: true }).range(0, last.to))
      return false
    }
    if (node.name === 'FencedCode') {
      const source = baseSource(doc, node.node)
      const first = doc.lineAt(node.from), last = doc.lineAt(node.to)
      if (source === undefined || first.from < start || last.to > stop || /[^\s>]/.test(doc.sliceString(first.from, node.from))) return false
      const key = `${place}*${bases++}`
      // While somebody is writing in it, what comes of it stands below.
      const open = touched(state, first.from, last.to)
      const widget = new BaseBlock(source, '', key, undefined, open ? -1 : first.to + 1 - first.from, doc.sliceString(first.from, node.from).includes('>'))
      out.push(open ? Decoration.widget({ widget, block: true, side: 1 }).range(last.to) : Decoration.replace({ widget, block: true }).range(first.from, last.to))
      return false
    }
    if (node.name === 'WikiLink' || node.name === 'Image') {
      const what = embeddedFile(doc, node)
      const row = doc.lineAt(node.from)
      const before = doc.sliceString(row.from, node.from)
      if (!what || /[^\s>]/.test(before + doc.sliceString(node.to, row.to)) || row.from < start || row.to > stop) return false
      const widget = new Attached(what, before)
      // While its text is being edited it stays below, so that nothing jumps.
      if (!touched(state, row.from, row.to)) out.push(Decoration.replace({ widget, block: true }).range(row.from, row.to))
      else if (isPicture(what.name)) out.push(Decoration.widget({ widget, block: true, side: 1 }).range(row.to))
      return false
    }
    if (node.name === 'Paragraph') return doc.sliceString(node.from, node.to).includes('![')
    if (node.name !== 'Table' && node.name !== 'BlockMath') return !LEAF.test(node.name)
    const first = doc.lineAt(node.from), last = doc.lineAt(node.to)
    // Beside a bullet or half outside of the section there is only the text.
    if (first.from < start || last.to > stop || /[^\s>]/.test(doc.sliceString(first.from, node.from)) || touched(state, first.from, last.to)) return false
    if (node.name === 'BlockMath' && node.node.getChildren('MathMark').length < 2) return false
    const widget = new (node.name === 'Table' ? TableBlock : FormulaBlock)(doc, node.node, first.from, last.to, macrosOf(state, tree))
    out.push(Decoration.replace({ widget, block: true }).range(first.from, last.to))
    return false
  }, (from, to) => doc.sliceString(from, to))
  let set = Decoration.set(out, true)
  // What the tree does not reach yet stays as it was.
  if (was && tree.length < doc.length) {
    const more: Marked<Decoration>[] = []
    was.between(tree.length, doc.length, (from, to, value) => { if (from > tree.length && !touched(state, from, to)) more.push(value.range(from, to)) })
    set = set.update({ add: more, sort: true })
  }
  return { set, tree }
}
/** A note that is nothing but the definition of a base. Its text is shown to whoever wants to change it. */
function wholeBase(state: EditorState, view: string, self?: Y.Text): DecorationSet {
  const { doc } = state
  const writing = state.field(shown).ranges.length > 0
  const widget = new BaseBlock(doc.toString(), view, state.facet(host).place, self, writing ? -1 : 0, false)
  return Decoration.set(writing || !doc.length ? Decoration.widget({ widget, block: true, side: 1 }).range(doc.length) : Decoration.replace({ widget, block: true }).range(0, doc.length))
}
/** What stands in a ```base block, without the marks of a quote around it. */
function baseSource(doc: Text, fence: SyntaxNode): string | undefined {
  const info = fence.getChild('CodeInfo')
  // Without its end the rest of the note would belong to it.
  if (!info || !/^base(?=\s|$)/.test(doc.sliceString(info.from, info.to)) || fence.getChildren('CodeMark').length < 2) return
  const first = doc.lineAt(fence.from).number + 1, last = doc.lineAt(fence.to).number
  const lines = []
  for (let n = first; n < last; n++) lines.push(doc.line(n).text.replace(/^(?:[ \t]*>[ \t]?)+/, ''))
  const indent = Math.min(...lines.filter(l => l.trim()).map(l => /^ */.exec(l)![0].length))
  return lines.map(l => l.slice(Number.isFinite(indent) ? indent : 0)).join('\n')
}
/** Blocks that hold no others. In a paragraph there may be pictures. */
const LEAF = /^(ATXHeading\d|SetextHeading\d|HTMLBlock|CodeBlock|Task|HorizontalRule)$/

const drawn = StateField.define<Drawn>({
  create: state => drawBlocks(state),
  update(was, tr) {
    if (!tr.docChanged && syntaxTree(tr.state) === syntaxTree(tr.startState) && !rangesChanged(tr.startState, tr.state) && !tr.effects.some(e => e.is(renamed))) return was
    return drawBlocks(tr.state, was.set.map(tr.changes))
  },
  provide: f => EditorView.decorations.from(f, d => d.set)
})

/** Moves the cursor into another editor or a drawn block. Chrome on Android puts it at the start unless it is there before the focus. */
export function focusAt(view: EditorView, pos: number) {
  // The text there is shown at once, without waiting for the focus to arrive.
  view.dispatch({ selection: { anchor: pos }, effects: focused.of(true), scrollIntoView: true })
  const at = view.domAtPos(pos)
  getSelection()?.collapse(at.node, at.offset)
  view.focus()
}

/** Without this the cursor would jump over a table. */
function enterBlock(dir: -1 | 1, sideways: boolean) {
  return (view: EditorView) => {
    const { doc, selection: { main } } = view.state
    if (!main.empty) return false
    const row = doc.lineAt(main.head)
    const edge = dir > 0 ? row.to : row.from
    const block = blockBeside(view.state, edge, dir)
    if (!block) return false
    if (sideways) { if (main.head !== edge) return false } else {
      // Inside a wrapped line there may still be a row to move to.
      const { head } = view.moveVertically(main, dir > 0)
      if (head !== main.head && head > row.from && head < row.to) return false
    }
    // The fields of the properties, not their text.
    if (dir < 0 && !block.from && enterPanel(view)) return true
    const at = dir > 0 ? block.from : sideways ? block.to : doc.lineAt(block.to).from
    view.dispatch({ selection: { anchor: at }, scrollIntoView: true, userEvent: 'select' })
    return true
  }
}
function blockBeside(state: EditorState, edge: number, dir: -1 | 1) {
  const beside = edge + dir
  let found: { from: number; to: number } | undefined
  if (beside >= 0 && beside <= state.doc.length) {
    state.field(drawn).set.between(beside, beside, (from, to) => { if (from < to && (dir > 0 ? from : to) === beside) found = { from, to } })
  }
  return found
}

/** The cell of a drawn table that shows this place of the note, or its row in the properties. */
export function cellAt(view: EditorView, pos: number): HTMLElement | undefined {
  let found: HTMLElement | undefined
  view.state.field(drawn).set.between(pos, pos, (from, _, { spec: { widget } }) => {
    if (!(widget instanceof TableBlock || widget instanceof PanelBlock)) return
    const dom = [...view.contentDOM.querySelectorAll<HTMLElement>('.table, .properties')].find(d => d.closest('.cm-content') === view.contentDOM && view.posAtDOM(d) === from)
    const at = widget instanceof TableBlock ? pos - from - (widget.node.from - widget.from) : pos
    const cells = [...dom?.querySelectorAll<HTMLElement>('[data-at]') ?? []]
    found = dom?.classList.contains('closed') ? dom : cells.findLast(cell => Number(cell.dataset.at) <= at)
  })
  return found
}

/** Tells all editors that notes have come, gone or been renamed. */
export function refreshLinks() {
  names++
  for (const [view] of live) view.dispatch({ effects: renamed.of(null) })
}

export const preview = (base: boolean): Extension => [
  // The definition of a base is no Markdown.
  base ? [] : obsidianMarkdown,
  shown,
  drawn,
  followLinks,
  holdMouse,
  marks,
  guardInput,
  clickBehind,
  EditorView.focusChangeEffect.of((_, on) => focused.of(on)),
  // Who presses a button in a drawn block that leads back into the text is faster than CodeMirror, which then says that the focus has gone.
  EditorView.updateListener.of(({ view, focusChanged }) => {
    if (focusChanged && view.hasFocus !== view.state.field(shown).focused) queueMicrotask(() => {
      if (live.has(view) && view.hasFocus !== view.state.field(shown).focused) view.dispatch({ effects: focused.of(view.hasFocus) })
    })
  }),
  keymap.of([
    ...edges.flatMap(([key, mac, run, shift]) => [{ key, run: toEdge(run), shift: toEdge(shift) }, { mac, run: toEdge(run), shift: toEdge(shift) }]),
    { key: 'ArrowDown', run: enterBlock(1, false) }, { key: 'ArrowUp', run: enterBlock(-1, false) },
    { key: 'ArrowRight', run: enterBlock(1, true) }, { key: 'ArrowLeft', run: enterBlock(-1, true) },
    { key: 'Alt-Enter', run: followAtCursor }
  ])
]
