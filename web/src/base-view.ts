import { EditorView, WidgetType } from '@codemirror/view'
import type * as Y from 'yjs'
import { Base, Column, Group, readBase, Row, runView, View } from './base'
import { DateValue, FileLike, ImageValue, isFileLike, LinkValue, toText, Value, Wrong } from './expression'
import { onFiles } from './files'
import { allRead, onIndex } from './index'
import { library } from './library'
import { baseName } from './notes'
import { isPicture, picture } from './pictures'
import { focusAt, follow, linkIn } from './preview'
import { shownNumber } from './properties'
import { element, linkAttributes, linkText, renderWords } from './render'
import { noteOf } from './sync'
import { button, count, date, el } from './ui'
import { host, live, measure, settings } from './views'

// Shows a base: a table or cards made of notes. It follows every change of the notes, but is only drawn again if it looks different.

/** So many rows are drawn at once. */
const MOST = 100
/** What a base looks like that somebody has just made. */
export const NEW_BASE = 'views:\n  - type: table\n    name: Tabelle\n    order:\n      - file.name\n      - file.mtime\n    sort:\n      - property: file.mtime\n        direction: DESC\n'

const heights = new Map<string, number>()
/** Which view was chosen, and whether all rows are shown, as long as the page is open. */
const chosen = new Map<string, string>()
const whole = new Set<string>()
const views = new WeakMap<HTMLElement, BaseView>()

export class BaseBlock extends WidgetType {
  /** `editAt` is where the cursor goes to change it, counted from its start, or -1. `key` stays the same as long as the page is built the same way. */
  constructor(readonly source: string, readonly wanted: string, readonly key: string, readonly self: Y.Text | undefined, readonly editAt: number, readonly quoted: boolean) { super() }
  eq(o: BaseBlock) { return o.source === this.source && o.wanted === this.wanted && o.key === this.key && o.self === this.self && o.editAt === this.editAt && o.quoted === this.quoted }
  get estimatedHeight() { return heights.get(this.key) ?? 200 }
  ignoreEvent() { return true }
  toDOM(view: EditorView) { return new BaseView(view, this).dom }
  updateDOM(dom: HTMLElement, view: EditorView) {
    const shown = views.get(dom)
    if (shown?.view !== view) return false
    shown.show(this)
    return true
  }
  destroy(dom: HTMLElement) { views.get(dom)?.close() }
}

class BaseView {
  readonly dom = el('div', 'base')
  private body = el('div', 'base-body')
  private head = el('div', 'base-head')
  private notice = el('p', 'base-notice')
  /** The last definition that could be read. */
  private base: Base | undefined
  private wrong = ''
  private read: string | undefined
  /** What is on the screen now. */
  private drawn = ''
  private timer = 0
  private resized = new ResizeObserver(() => { if (this.dom.offsetHeight) heights.set(this.widget.key, this.dom.offsetHeight); measure(this.view) })
  constructor(readonly view: EditorView, private widget: BaseBlock) {
    views.set(this.dom, this)
    this.dom.contentEditable = 'false'
    this.notice.role = 'status'
    this.dom.append(this.notice, this.head, this.body)
    this.dom.addEventListener('mousedown', e => { if (linkIn(e)) e.preventDefault() })
    for (const type of ['click', 'auxclick'] as const) this.dom.addEventListener(type, e => this.click(e))
    onIndex.add(this.later)
    onFiles.add(this.later)
    this.resized.observe(this.dom)
    this.show(widget)
  }
  close() {
    onIndex.delete(this.later)
    onFiles.delete(this.later)
    clearTimeout(this.timer)
    this.resized.disconnect()
  }
  private later = () => { this.timer ||= window.setTimeout(() => { this.timer = 0; this.draw() }, 50) }

  show(widget: BaseBlock) {
    this.widget = widget
    this.dom.classList.toggle('quote', widget.quoted)
    if (widget.source !== this.read) {
      this.read = widget.source
      this.wrong = ''
      try { this.base = readBase(widget.source) } catch (error) {
        if (!(error instanceof Wrong)) throw error
        this.wrong = error.message
      }
    }
    this.draw()
  }

  private click(e: MouseEvent) {
    if (follow(e, this.view)) return
    const card = (e.target as Element).closest<HTMLElement>('.card')
    if (!card || (e.target as Element).closest('button, a') || getSelection()?.toString()) return
    e.stopPropagation()
    settings.openLink({ name: card.dataset.open!, anchor: '' }, this.view, e.ctrlKey || e.metaKey || e.button === 1)
  }
  private wantedView(base: Base): View {
    const { wanted, key } = this.widget
    const named = (name: string | undefined) => name === undefined ? undefined : base.views.find(v => v.name.toLowerCase() === name.toLowerCase())
    return named(chosen.get(key)) ?? named(wanted || undefined) ?? base.views[0]
  }

  private draw() {
    const { base, view, widget } = this
    const text = widget.self ?? view.state.facet(host).text
    const { all, find, of } = library()
    const shown = base && this.wantedView(base)
    const self = noteOf(text)
    const groups = shown && !shown.wrong ? runView(base, shown, all, of(self), find) : []
    const total = groups.reduce((sum, g) => sum + g.rows.length, 0)
    const { wanted, key } = widget
    const problems = [
      this.wrong && `${this.wrong}${base ? ' Darunter steht noch, was vorher galt.' : ''}`,
      wanted && base && !base.views.some(v => v.name.toLowerCase() === wanted.toLowerCase()) ? `Die Ansicht „${wanted}“ gibt es in dieser Base nicht.` : '',
      shown?.wrong ?? '', ...shown?.hints ?? [], allRead() ? '' : 'Es sind noch nicht alle Notizen geladen.'
    ].filter(Boolean)
    const most = whole.has(key) ? Infinity : MOST

    // The definition, and everything that comes from the notes, as far as it is drawn.
    const now = JSON.stringify([this.read, widget.editAt, view.state.readOnly, problems, shown?.name, total, most,
      [...rowsOf(groups, most)].map(({ group: g, rows }) => [g.value === undefined ? 0 : signOf(g.value), g.rows.length, rows.map(r => [r.file.path, signOf(r.image), r.values.map(signOf)])])])
    if (now === this.drawn) return
    this.drawn = now
    this.notice.textContent = problems.join(' ')
    this.notice.hidden = !problems.length
    this.notice.classList.toggle('error', Boolean(this.wrong || shown?.wrong))
    const { scrollLeft } = this.body.firstElementChild ?? { scrollLeft: 0 }
    this.head.replaceChildren(...this.headOf(base, shown, total))
    this.body.replaceChildren(...shown && !shown.wrong ? total ? shown.cards ? cards(shown, groups, most, () => measure(view)) : [table(shown, groups, most)] : [el('p', 'muted', 'Keine Notiz passt.')] : [])
    if (total > most) this.body.append(button(`Alle ${total} anzeigen`, () => { whole.add(key); this.draw() }))
    if (this.body.firstElementChild) this.body.firstElementChild.scrollLeft = scrollLeft
  }
  private headOf(base: Base | undefined, shown: View | undefined, total: number): Node[] {
    const { widget, view } = this
    const names = base?.views ?? []
    const tabs = el('span', 'base-views', ...names.length > 1 ? names.map(v => {
      const b = button(v.name, () => { chosen.set(widget.key, v.name); this.draw() })
      b.onmousedown = e => e.preventDefault()
      b.ariaPressed = String(v === shown)
      // An embed on a phone opens its sheet on every other tap.
      b.addEventListener('click', e => e.stopPropagation())
      return b
    }) : [names[0]?.name ?? ''])
    const edit = button('Bearbeiten', () => focusAt(view, view.posAtDOM(this.dom) + widget.editAt))
    edit.className = 'plain'
    return [tabs, el('span', 'muted', shown && !shown.wrong ? count(total, 'Eintrag', 'Einträge') : ''), ...widget.editAt < 0 || view.state.readOnly ? [] : [edit]]
  }
}

const nameOf = (file: FileLike) => file.path.replace(/\.md$/i, '')
/** Two values with the same sign look the same. A link looks different once its note is there. */
function signOf(v: Value): unknown {
  if (Array.isArray(v)) return v.map(signOf)
  if (v instanceof LinkValue) return [v.target, v.label, linkAttributes(place(v.target)).class]
  if (v instanceof DateValue) return [v.ms, v.time]
  if (typeof v === 'string' && v.includes('[[')) return renderWords(v).map(part => typeof part === 'string' ? part : (part as HTMLElement).outerHTML)
  return typeof v === 'object' && v !== null ? toText(v) : v
}
const place = (target: string) => { const [name, ...rest] = target.split('#'); return { name: name.trim(), anchor: rest.join('#') } }
const noteLink = (name: string, text: string) => element('span', linkAttributes({ name, anchor: '' }), text)

function draw(v: Value, tags = false): (string | Node)[] {
  if (v === null) return []
  if (Array.isArray(v)) return v.filter(x => x !== null && x !== '').flatMap((x, i) => [...i ? [tags ? ' ' : ', '] : [], ...draw(x, tags)])
  if (typeof v === 'boolean') {
    const box = el('input', 'task')
    box.type = 'checkbox'
    box.checked = v
    box.disabled = true
    return [box]
  }
  if (typeof v === 'number') return [shownNumber(v)]
  if (v instanceof DateValue) return [v.time ? date(v.ms) : new Date(v.ms).toLocaleDateString('de', { dateStyle: 'medium' })]
  if (v instanceof LinkValue) { const to = place(v.target); return [element('span', linkAttributes(to), v.label ?? linkText(baseName(to.name), to.anchor))] }
  if (v instanceof ImageValue) return [pictureOf(v, () => {}) ?? toText(v)]
  if (isFileLike(v)) return [noteLink(nameOf(v), baseName(v.path))]
  if (tags && typeof v === 'string') return [element('span', linkAttributes({ name: '', anchor: '', tag: v.replace(/^#/, '') }), v)]
  return typeof v === 'string' ? renderWords(v) : [toText(v)]
}
/** The name of a note leads to it, and shows no ending. */
const cell = ({ id, tags }: Column, value: Value, file: FileLike) =>
  id === 'file.name' || id === 'file.basename' ? [noteLink(nameOf(file), id === 'file.name' ? baseName(file.path) : toText(value))] : draw(value, tags)

/** The first rows of all groups. */
function* rowsOf(groups: Group[], most: number): Generator<{ group: Group; rows: Row[] }> {
  for (const group of groups) {
    if (most <= 0) return
    yield { group, rows: group.rows.slice(0, most) }
    most -= group.rows.length
  }
}
const title = (group: Group) => group.value === null ? ['Ohne Wert'] : draw(group.value!)

function table({ columns, widths }: View, groups: Group[], most: number): HTMLElement {
  const dom = el('table', '')
  const head = el('tr', '', ...columns.map(c => {
    const th = el('th', '', c.label)
    const width = widths.get(c.id)
    if (width) th.style.minWidth = th.style.width = `${Math.min(width, 800)}px`
    return th
  }))
  dom.append(el('thead', '', head))
  for (const { group, rows } of rowsOf(groups, most)) {
    const body = el('tbody', '')
    if (group.value !== undefined) {
      const th = el('th', '', ...title(group), ' ', el('span', 'muted', String(group.rows.length)))
      th.colSpan = columns.length
      body.append(el('tr', 'base-group', th))
    }
    for (const row of rows) body.append(el('tr', '', ...columns.map((c, i) => el('td', typeof row.values[i] === 'number' ? 'number' : '', ...cell(c, row.values[i], row.file)))))
    dom.append(body)
  }
  return el('div', 'table', dom)
}

/** The picture of a card. One from the web would tell somebody there who reads this and when. */
function pictureOf(value: Value, changed: () => void): HTMLElement | undefined {
  const v = Array.isArray(value) ? value[0] ?? null : value
  if (v instanceof ImageValue) return pictureOf(v.source, changed)
  const name = v instanceof LinkValue ? v.target : v !== null && isFileLike(v) ? v.path : typeof v === 'string' ? v : ''
  if (/^https?:/i.test(name)) return element('span', linkAttributes({ name: '', anchor: '', url: name }), 'Bild im Internet')
  return isPicture(name) ? picture(name, undefined, changed) : undefined
}
function cards(view: View, groups: Group[], most: number, changed: () => void): HTMLElement[] {
  const { columns, image, shape, cardSize } = view
  return [...rowsOf(groups, most)].flatMap(({ group, rows }) => {
    const grid = el('div', 'cards', ...rows.map(row => {
      const card = el('div', 'card')
      card.dataset.open = nameOf(row.file)
      if (image) {
        const frame = el('div', `card-picture${view.whole ? ' whole' : ''}`, pictureOf(row.image, changed) ?? '')
        frame.style.aspectRatio = `1 / ${Math.min(shape, 5)}`
        card.append(frame)
      }
      columns.forEach((c, i) => {
        const inside = cell(c, row.values[i], row.file)
        if (!inside.length) return
        const name = c.id === 'file.name' || c.id === 'file.basename'
        card.append(el('div', name ? 'card-title' : 'card-line', ...name ? [] : [el('span', 'muted', c.label), ' '], ...inside))
      })
      return card
    }))
    grid.style.setProperty('--card', `${Math.max(80, Math.min(cardSize, 800))}px`)
    return group.value === undefined ? [grid] : [el('h4', '', ...title(group), ' ', el('span', 'muted', String(group.rows.length))), grid]
  })
}

/** Whether this editor shows a base instead of a note. */
export const showsBase = (view: EditorView) => live.has(view) && view.state.facet(host).base !== undefined
