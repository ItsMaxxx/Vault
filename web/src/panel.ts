import { EditorView, WidgetType } from '@codemirror/view'
import { allProperties } from './index'
import { frontMatter } from './links'
import { fittingNotes } from './names'
import { baseName, folderOf, linkToNote } from './notes'
import { Anchor, askWord, Choice, closePopup, offer, popup, popupIn } from './popup'
import { focusAt, follow } from './preview'
import { addProperty, asTags, Change, convert, isListKey, isTagKey, Kind, Property, readProperties, removeProperty, renameProperty, setKind, setList, setValue, shownNumber, shownValue, Simple, toNumber, valuesOf, wrongName } from './properties'
import { element, hasLinks, linkAttributes, renderWords } from './render'
import { fitsName } from './search'
import { visibleRange } from './section'
import { ownSetting, setOwn } from './own'
import { onVault } from './sync'
import { button, count, el, storage, toast } from './ui'
import { host, measure } from './views'

// The properties of a note as fields instead of YAML. The text of the note stays what counts: every change is written there at once,
// and what somebody else writes shows up here.

const NAMES: Record<Kind, string> = { text: 'Text', list: 'Liste', number: 'Zahl', checkbox: 'Häkchen', date: 'Datum', datetime: 'Datum mit Uhrzeit', raw: 'Anderes' }
const SIGNS: Record<Kind, string> = { text: '≡', list: '•', number: '#', checkbox: '✓', date: '▦', datetime: '◷', raw: '…' }

/** What was chosen for an empty property. Its text cannot say it. */
const chosen: Record<string, Kind> = {}
onVault.add(() => { try { Object.assign(chosen, JSON.parse(ownSetting('kinds') ?? '{}')) } catch {} })
function kindOf(p: Property): Kind {
  if (p.kind !== 'raw' && isListKey(p.key)) return 'list'
  const key = p.key.toLowerCase()
  return p.kind ?? (Object.hasOwn(chosen, key) ? chosen[key] : undefined) ?? allProperties().get(key)?.kind ?? 'text'
}

/** On the page they are open until somebody closes them, in an embed the other way round. */
const opened = new Map<string, boolean>()
const isOpen = (place: string, embed: boolean) => opened.get(place) ?? (!embed && storage(() => localStorage.getItem('properties')) !== 'closed')

const heights = new Map<string, number>()
const panels = new WeakMap<HTMLElement, Panel>()

/** Stands in the text instead of the YAML block. */
export class PanelBlock extends WidgetType {
  /** `version` changes when links may lead somewhere else. */
  constructor(readonly properties: Property[], readonly source: string, readonly version: number) { super() }
  eq(o: PanelBlock) { return o.source === this.source && o.version === this.version }
  get estimatedHeight() { return heights.get(this.source) ?? 60 + this.properties.length * 40 }
  ignoreEvent() { return true }
  toDOM(view: EditorView) { return new Panel(view, this).dom }
  updateDOM(dom: HTMLElement, view: EditorView) {
    const panel = panels.get(dom)
    if (panel?.view !== view) return false
    panel.show(this)
    return true
  }
  destroy(dom: HTMLElement) { panels.get(dom)?.close() }
}

/** One property on the screen. */
interface Row {
  key: string
  kind: Kind
  /** Looks the same as long as this is the same. */
  sign: string
  p: Property
  dom: HTMLElement
  /** The value has changed while somebody is in it. */
  refresh: () => void
  focus: () => void
}

class Panel {
  readonly dom = el('div', 'properties')
  private rows: Row[] = []
  private list = el('div', 'property-list')
  private head = button('', () => this.toggle())
  private source = ''
  private version = 0
  private resized = new ResizeObserver(() => { if (this.dom.offsetHeight) heights.set(this.source, this.dom.offsetHeight); measure(this.view) })
  constructor(readonly view: EditorView, widget: PanelBlock) {
    panels.set(this.dom, this)
    this.dom.contentEditable = 'false'
    this.head.className = 'property-head'
    const add = button('+ Eigenschaft', () => askProperty(add, view))
    add.className = 'property-add'
    this.dom.append(this.head, this.list, ...view.state.readOnly ? [] : [add])
    this.dom.addEventListener('mousedown', e => { if ((e.target as Element).closest('.link')) e.preventDefault() })
    for (const type of ['click', 'auxclick'] as const) this.dom.addEventListener(type, e => { follow(e, view) })
    this.dom.addEventListener('keydown', e => this.key(e))
    this.resized.observe(this.dom)
    this.show(widget)
  }
  close() {
    if (popupIn(this.dom)) closePopup()
    this.resized.disconnect()
  }
  private get where() { return this.view.state.facet(host) }
  private toggle() {
    const { place, embed } = this.where
    const open = !isOpen(place, embed)
    if (embed) opened.set(place, open)
    else storage(() => localStorage.setItem('properties', open ? 'open' : 'closed'))
    this.fold()
  }
  private fold() {
    const { place, embed } = this.where
    const open = isOpen(place, embed)
    this.dom.classList.toggle('closed', !open)
    this.head.ariaExpanded = String(open)
    this.head.replaceChildren(el('span', 'property-arrow', open ? '▾' : '▸'), ` ${open ? 'Eigenschaften' : count(this.rows.length, 'Eigenschaft', 'Eigenschaften')}`)
  }

  show({ properties, source, version }: PanelBlock) {
    this.source = source
    this.version = version
    const seen = new Map<string, number>()
    const rows = properties.map((p): Row => {
      const n = seen.get(p.key) ?? 0
      seen.set(p.key, n + 1)
      const key = `${p.key}\n${n}`
      const old = this.rows.find(r => r.key === key)
      // Whoever empties a field goes on writing in it.
      const kind = old && p.value === null && p.kind !== 'raw' && old.dom.contains(document.activeElement) ? old.kind : kindOf(p)
      const sign = JSON.stringify([kind, p.value, version, kind === 'raw' && this.view.state.sliceDoc(p.at, p.end)])
      if (old && (old.sign === sign || old.kind === kind && old.dom.contains(document.activeElement))) {
        const same = old.sign === sign
        old.p = p
        old.sign = sign
        if (!same) old.refresh()
        return old
      }
      return this.build(key, kind, sign, p)
    })
    for (const old of this.rows) if (!rows.includes(old)) old.dom.remove()
    this.rows = rows
    // Whoever is writing would lose the field if it were taken out for a moment.
    rows.forEach((row, i) => {
      row.dom.dataset.at = String(row.p.from)
      if (this.list.children[i] !== row.dom) this.list.insertBefore(row.dom, this.list.children[i] ?? null)
    })
    this.fold()
  }

  /** Goes to a property, or to the first or last one. */
  focus(key?: string | 'last') {
    if (this.dom.classList.contains('closed')) { if (key && key !== 'last') this.toggle(); else return this.head.focus() }
    const row = key === 'last' ? this.rows.at(-1) : key ? this.rows.findLast(r => r.p.key === key) : this.rows[0]
    if (row) row.focus()
    else this.head.focus()
  }
  /** From one property to the next, and from the last one into the text. */
  private move(row: Row | undefined, dir: -1 | 1) {
    const next = row && this.rows[this.rows.indexOf(row) + dir]
    if (next) next.focus()
    else if (dir > 0) focusText(this.view, false)
    else this.head.focus()
  }
  private key(e: KeyboardEvent) {
    const { target } = e
    if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return
    const row = this.rows.find(r => r.dom.contains(target as Node))
    if (e.key === 'Escape') { if (!this.view.dom.closest('dialog')) { e.preventDefault(); focusText(this.view, false) } return }
    if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) return
    if (e.key === 'Enter' && target.type !== 'checkbox') { e.preventDefault(); this.move(row, 1); return }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' || /^(date|datetime-local)$/.test(target.type)) return
    // Between the lines of a longer text.
    if (target instanceof HTMLTextAreaElement && target.clientHeight > 2 * parseFloat(getComputedStyle(target).lineHeight)) return
    e.preventDefault()
    this.move(row, e.key === 'ArrowDown' ? 1 : -1)
  }

  private get text() { return this.view.state.doc.toString() }
  private write(changes: Change[]) {
    if (changes.length && !this.view.state.readOnly) this.view.dispatch({ changes, userEvent: 'input.property' })
  }

  private build(key: string, kind: Kind, sign: string, p: Property): Row {
    const name = button('', () => this.menu(row, name))
    name.className = 'property-name'
    name.title = `${NAMES[kind]}: umbenennen, ändern, löschen`
    name.ariaHasPopup = 'dialog'
    name.append(el('span', 'property-sign', SIGNS[kind]), el('span', '', p.key))
    name.disabled = this.view.state.readOnly
    const row: Row = { key, kind, sign, p, dom: el('div', 'property'), refresh() {}, focus() {} }
    row.dom.dataset.key = p.key
    const make: Record<Kind, (row: Row) => HTMLElement> = { text: this.textField, list: this.listField, number: this.numberField, checkbox: this.checkField, date: this.dateField, datetime: this.dateField, raw: this.rawField }
    row.dom.append(name, make[kind].call(this, row))
    if (this.view.state.readOnly) for (const field of row.dom.querySelectorAll<HTMLInputElement>('input, textarea')) field.disabled = true
    return row
  }

  /** What other notes have there, and notes after `[[`. */
  private suggestions(row: Row, typed: string, taken: Simple[] = []): { options: Choice[]; first?: boolean } {
    const link = /(?:^|[\s,])!?\[\[([^[\]|#]*)$/.exec(typed)
    if (link) {
      const found = fittingNotes(link[1]).sort((a, b) => b.score - a.score).slice(0, 8)
      return { first: true, options: found.map(({ note, alias }) => ({ label: alias || baseName(note.path), detail: [alias && baseName(note.path), folderOf(note.path)].filter(Boolean).join(' · '), value: `${typed.slice(0, typed.lastIndexOf('[[') + 2)}${linkToNote(note)}]]` })) }
    }
    const wanted = typed.trim()
    const known = [...allProperties().get(row.p.key.toLowerCase())?.values.values() ?? []].filter(v => typeof v.value === 'string' && !taken.includes(v.value) && v.value !== wanted)
    const plain = (text: string) => text.replace(/^\[\[|\]\]$/g, '').replaceAll('/', ' ')
    return {
      options: known.map(v => ({ v, score: wanted ? fitsName(wanted, plain(v.value as string)).score : 1 })).filter(o => o.score)
        .sort((a, b) => b.score - a.score || b.v.count - a.v.count).slice(0, 8).map(({ v }) => ({ label: plainLinks(v.value as string), detail: v.count > 1 ? String(v.count) : '', value: v.value as string }))
    }
  }

  private textField(row: Row) {
    const wrap = el('div', 'property-value property-text')
    const field = el('textarea', '')
    const words = el('div', 'property-words')
    field.rows = 1
    field.ariaLabel = row.p.key
    field.placeholder = 'Leer'
    field.enterKeyHint = 'next'
    words.tabIndex = 0
    const editable = !this.view.state.readOnly
    const text = () => row.p.value === null ? '' : shownValue(row.p.value as Simple).replace(/\n$/, '')
    const draw = () => {
      if (field.value !== text()) {
        const { selectionStart: from, selectionEnd: to } = field
        field.value = text()
        if (document.activeElement === field) field.setSelectionRange(from, to)
      }
      // The field grows with an invisible copy of its text.
      wrap.dataset.text = `${field.value}\u200b`
      const linked = document.activeElement !== field && hasLinks(field.value)
      wrap.classList.toggle('linked', linked)
      words.replaceChildren(...linked ? renderWords(field.value) : [])
    }
    const edit = () => { if (editable) { wrap.classList.remove('linked'); field.focus() } }
    const write = () => { wrap.dataset.text = `${field.value}\u200b`; this.write(setValue(this.text, row.p, field.value, 'text')) }
    words.onfocus = () => { if (words.matches(':focus-visible')) edit() }
    words.onclick = e => { if (!(e.target as Element).closest('.link')) edit() }
    offer(field, row.p.key, typed => this.suggestions(row, typed), choice => { field.value = choice.value; write() })
    field.addEventListener('input', write)
    field.addEventListener('keydown', e => { if (e.key === 'Enter' && e.shiftKey) e.stopPropagation() })
    field.addEventListener('blur', () => setTimeout(draw))
    field.addEventListener('focus', () => wrap.classList.remove('linked'))
    row.refresh = draw
    row.focus = () => { edit(); field.setSelectionRange(field.value.length, field.value.length) }
    draw()
    wrap.append(field, words)
    return wrap
  }

  private listField(row: Row) {
    const wrap = el('div', 'property-value property-chips')
    const field = el('input', '')
    field.ariaLabel = `${row.p.key}: neuer Wert`
    field.autocomplete = 'off'
    field.enterKeyHint = 'done'
    field.autocapitalize = isTagKey(row.p.key) ? 'none' : 'sentences'
    const editable = !this.view.state.readOnly
    const tags = isTagKey(row.p.key)
    /** The value that is being changed in the field. */
    let editing: { index: number; value: Simple } | undefined
    const put = (entries: (number | { value: Simple })[]) => this.write(setList(this.text, row.p, entries))
    const all = () => valuesOf(row.p).map((_, i) => i)
    const commit = () => {
      const typed = field.value.trim()
      const was = editing
      editing = undefined
      field.value = ''
      const values = valuesOf(row.p)
      // Somebody else may have changed the list in the meantime.
      const at = was && values[was.index] === was.value ? was.index : -1
      const now = (tags ? asTags(typed) : typed ? [typed] : []).filter((v, i, list) => list.indexOf(v) === i && !values.some((old, j) => old === v && j !== at))
      if (at < 0 && !now.length || at >= 0 && now.length === 1 && now[0] === values[at]) return draw()
      const entries: (number | { value: Simple })[] = all()
      entries.splice(at < 0 ? entries.length : at, at < 0 ? 0 : 1, ...now.map(value => ({ value })))
      put(entries)
      draw()
    }
    const edit = (index: number) => {
      const value = valuesOf(row.p)[index]
      if (value === undefined) return
      if (field.value.trim()) commit()
      editing = { index, value }
      field.value = shownValue(value)
      draw()
      field.focus()
      field.setSelectionRange(field.value.length, field.value.length)
    }
    const draw = () => {
      const chips = valuesOf(row.p).map((value, i) => {
        const text = shownValue(value)
        const inside = tags && text ? [element('span', linkAttributes({ name: '', anchor: '', tag: text.replace(/^#/, '') }), text)] : renderWords(text)
        const chip = el('span', 'chip', el('span', 'chip-text', ...text ? inside : ['leer']))
        chip.hidden = editing?.index === i && editing.value === value
        if (!editable) return chip
        chip.onclick = e => { if (!(e.target as Element).closest('.link, button')) edit(i) }
        const away = button('×', () => { put(all().filter(j => j !== i)); if (matchMedia('(pointer: fine)').matches) field.focus() })
        away.ariaLabel = `${plainLinks(text)} entfernen`
        away.onmousedown = e => e.preventDefault()
        chip.append(away)
        return chip
      })
      for (const old of wrap.querySelectorAll('.chip')) old.remove()
      wrap.prepend(...chips)
      field.placeholder = chips.length || !editable ? '' : 'Leer'
    }
    offer(field, row.p.key, typed => this.suggestions(row, typed, valuesOf(row.p)), choice => { field.value = choice.value; commit() })
    field.addEventListener('keydown', e => {
      if (e.isComposing) return
      if (e.key === 'Enter' && field.value.trim() || e.key === ',' && tags) { e.preventDefault(); e.stopPropagation(); commit() }
      else if (e.key === 'Escape' && editing) { e.preventDefault(); e.stopPropagation(); editing = undefined; field.value = ''; draw() }
      else if (e.key === 'Backspace' && !field.value && !editing && valuesOf(row.p).length) { e.preventDefault(); edit(valuesOf(row.p).length - 1) }
    })
    field.addEventListener('blur', () => { if (field.value.trim() || editing) commit() })
    wrap.addEventListener('click', e => { if (e.target === wrap && editable) field.focus() })
    row.refresh = draw
    row.focus = () => field.focus()
    if (editable) wrap.append(field)
    draw()
    return wrap
  }

  private numberField(row: Row) {
    const field = el('input', 'property-value')
    field.inputMode = 'decimal'
    field.autocomplete = 'off'
    field.placeholder = 'Leer'
    field.ariaLabel = row.p.key
    field.enterKeyHint = 'next'
    const draw = () => { if (typeof row.p.value !== 'number' ? field.value : toNumber(field.value) !== row.p.value) field.value = typeof row.p.value === 'number' ? shownNumber(row.p.value) : '' }
    field.oninput = () => {
      const n = toNumber(field.value), empty = !field.value.trim()
      field.ariaInvalid = String(n === undefined && !empty)
      if (n !== undefined || empty) this.write(setValue(this.text, row.p, n ?? null, 'number'))
    }
    field.onblur = () => {
      if (field.ariaInvalid === 'true') toast(`„${field.value}“ ist keine Zahl und wurde nicht übernommen. Ein Tipp auf „${row.p.key}“ macht daraus einen Text.`)
      field.ariaInvalid = 'false'
      draw()
    }
    row.refresh = draw
    row.focus = () => { field.focus(); field.select() }
    draw()
    return field
  }
  private checkField(row: Row) {
    const box = el('input', 'task')
    box.type = 'checkbox'
    box.ariaLabel = row.p.key
    row.refresh = () => { box.checked = row.p.value === true }
    row.focus = () => box.focus()
    box.onchange = () => this.write(setValue(this.text, row.p, box.checked, 'checkbox'))
    row.refresh()
    return el('div', 'property-value', box)
  }
  private dateField(row: Row) {
    const field = el('input', 'property-value')
    const time = row.kind === 'datetime'
    field.type = time ? 'datetime-local' : 'date'
    field.ariaLabel = row.p.key
    const now = () => typeof row.p.value === 'string' ? row.p.value.replace(' ', 'T').replace(/(T\d\d:\d\d)(:00(\.0+)?)?$/, '$1') : ''
    const draw = () => { if (field.value !== now()) field.value = now() }
    // While somebody is typing the year, the field already has one: 0002.
    const write = () => {
      if (field.validity.badInput || field.value && Number(field.value.slice(0, 4)) < 1000 || field.value === now()) return
      this.write(setValue(this.text, row.p, field.value || null, row.kind))
    }
    field.oninput = write
    field.onblur = () => { write(); draw() }
    row.refresh = () => { if (document.activeElement !== field) draw() }
    row.focus = () => field.focus()
    draw()
    return field
  }
  private rawField(row: Row) {
    const dom = el('pre', 'property-value property-raw', this.view.state.sliceDoc(row.p.at, row.p.end))
    dom.title = 'Das lässt sich nur als Text bearbeiten'
    dom.onclick = () => { if (!this.view.state.readOnly) focusAt(this.view, row.p.at) }
    row.focus = () => { if (!this.view.state.readOnly) focusAt(this.view, row.p.at) }
    return dom
  }
  private menu(row: Row, anchor: HTMLElement) {
    const { p } = row
    const others = () => readProperties(this.text)?.filter(o => o.key !== p.key) ?? []
    const field = el('input', '')
    field.value = p.key
    field.autocomplete = 'off'
    field.enterKeyHint = 'done'
    const problem = el('p', 'error')
    problem.role = 'alert'
    problem.hidden = true
    const rename = () => {
      const name = field.value.trim()
      const why = !name || name === row.p.key ? undefined : wrongName(name, others())
      problem.textContent = why ?? ''
      problem.hidden = !why
      if (why) return false
      if (name && name !== row.p.key) this.write(renameProperty(this.text, row.p, name))
      return true
    }
    field.onkeydown = e => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); if (rename()) closePopup() } }
    field.onchange = () => { rename() }
    const kinds = isListKey(p.key) ? [] : (['text', 'list', 'number', 'checkbox', 'date', 'datetime'] as const).map(kind => {
      const b = button(NAMES[kind], () => { closePopup(); this.change(row, kind) })
      b.prepend(el('span', 'property-sign', SIGNS[kind]))
      b.ariaPressed = String(row.kind === kind)
      return b
    })
    popup(anchor, el('div', 'property-menu', el('label', '', 'Name', field), problem, ...kinds.length ? [el('div', 'property-kinds', ...kinds)] : [],
      button('Alles als Text bearbeiten', () => { closePopup(); focusAt(this.view, row.p.at) }),
      button('Löschen', () => { closePopup(); this.write(removeProperty(this.text, row.p, readProperties(this.text) ?? [])) })))
  }
  private change(row: Row, kind: Kind) {
    if (kind === row.kind) return
    const value = row.kind === 'raw' ? undefined : convert(row.p, kind)
    if (value === undefined) return toast(`Aus „${valuesOf(row.p).map(shownValue).join(', ') || '…'}“ lässt sich nicht ${kind === 'number' ? 'eine Zahl' : kind === 'checkbox' ? 'ein Häkchen' : 'ein Datum'} machen.`)
    if (value === null || Array.isArray(value) && !value.length) {
      chosen[row.p.key.toLowerCase()] = kind
      setOwn('kinds', JSON.stringify(chosen))
    }
    const changes = setKind(this.text, row.p, kind, value)
    this.write(changes)
    // The text is the same as before.
    if (!changes.length) { const p = readProperties(this.text); if (p) this.show(new PanelBlock(p, this.source, this.version)) }
    this.focus(row.p.key)
  }
}
const plainLinks = (text: string) => text.replace(/\[\[([^[\]]*)\]\]/g, (_, inner: string) => inner.split('|').pop()!)

const panelIn = (view: EditorView) => {
  for (const dom of view.contentDOM.querySelectorAll<HTMLElement>('.properties')) if (panels.get(dom)?.view === view) return panels.get(dom)
}
/** Coming from the text below. */
export function enterPanel(view: EditorView): boolean {
  const panel = panelIn(view)
  panel?.focus('last')
  return panel !== undefined
}

/** Asks which property the note gets, and goes there. */
export function askProperty(anchor: Anchor, view: EditorView) {
  if (view.state.readOnly) return
  if (view.state.field(visibleRange, false)) return toast('Hier ist nur ein Abschnitt der Notiz zu sehen. Eigenschaften gehören zur ganzen Notiz: Öffne sie dafür.')
  const text = () => view.state.doc.toString()
  if (frontMatter(text()) && !readProperties(text())) return toast('Der Block oben in der Notiz lässt sich nicht lesen. Ändere ihn als Text.')
  const own = () => new Set((readProperties(text()) ?? []).map(p => p.key.toLowerCase()))
  const find = (typed: string): Choice[] => {
    const has = own()
    const known = [...allProperties()].filter(([key]) => !has.has(key)).map(([, p]) => ({ p, score: typed ? fitsName(typed, p.name.replaceAll('/', ' ')).score : 1 })).filter(o => o.score)
      .sort((a, b) => b.score - a.score || b.p.count - a.p.count || a.p.name.localeCompare(b.p.name, 'de')).slice(0, 30)
      .map(({ p }) => ({ label: p.name, detail: NAMES[p.kind ?? 'text'], value: p.name }))
    if (typed && !allProperties().has(typed.toLowerCase()) && !has.has(typed.toLowerCase())) known.push({ label: `„${typed}“ neu anlegen`, detail: '', value: typed })
    return known
  }
  askWord(anchor, 'Name der Eigenschaft', find, name => wrongName(name, readProperties(text()) ?? []), async word => {
    const before = allProperties().get(word.toLowerCase())
    const name = before?.name ?? word
    const doc = text(), changes = addProperty(doc, name, before?.kind)
    const { head } = view.state.selection.main
    // The cursor stays in the text, or the new block would be shown as text.
    view.dispatch({ changes, ...!frontMatter(doc) && { selection: { anchor: head + changes[0].insert.length } }, userEvent: 'input.property', effects: EditorView.scrollIntoView(0, { y: 'nearest' }) })
    for (let i = 0; i < 20; i++) {
      const panel = panelIn(view)
      if (panel) return panel.focus(name)
      await new Promise(requestAnimationFrame)
    }
  })
}

/** Moves the cursor into the text, never into the properties above it. */
export function focusText(view: EditorView, atEnd: boolean) {
  const text = view.state.doc.toString()
  const top = frontMatter(text)
  // There is no line below the block yet.
  if (top && top === text.length && !text.endsWith('\n') && !view.state.readOnly) view.dispatch({ changes: { from: top, insert: '\n' }, userEvent: 'input' })
  focusAt(view, atEnd ? view.state.doc.length : Math.min(top, view.state.doc.length))
}
