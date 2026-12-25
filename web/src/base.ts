import { LineCounter, parseDocument } from 'yaml'
import { calculate, compare, Expression, FileLike, holds, isEmpty, readExpression, toText, Value, World, Wrong } from './expression'
import { isTagKey } from './properties'

// Reads the definition of a base and finds out what it shows. The same keys as in Obsidian; what Vault does not know yet is said and
// never taken for something else. Nothing here needs a browser.

export interface Column { id: string; label: string; value: Expression; /** Its values are tags. */ tags: boolean }
interface Order { value: Expression; down: boolean }
export interface View {
  name: string
  cards: boolean
  filter: Expression[]
  columns: Column[]
  sort: Order[]
  group?: Order
  limit: number
  /** Width of columns in pixels. */
  widths: Map<string, number>
  image?: Expression
  cardSize: number
  /** Height of the picture of a card, as a part of its width. */
  shape: number
  whole: boolean
  /** What this view asks for and does not get. */
  hints: string[]
  /** Why nothing can be shown. Too many notes would be worse than none. */
  wrong?: string
}
export interface Base { views: View[]; formulas: Map<string, Expression> }

const FIELDS: Record<string, string> = {
  name: 'Name', basename: 'Name', path: 'Pfad', folder: 'Ordner', ext: 'Endung', size: 'Größe', ctime: 'Erstellt', mtime: 'Geändert',
  tags: 'Tags', links: 'Links', embeds: 'Eingebettet', backlinks: 'Verlinkt von', properties: 'Eigenschaften', file: 'Datei'
}
type Fields = Record<string, unknown>
const isFields = (v: unknown): v is Fields => typeof v === 'object' && v !== null && !Array.isArray(v)
const listOf = (v: unknown): unknown[] => Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]
const positive = (v: unknown, otherwise: number) => typeof v === 'number' && v > 0 ? v : otherwise

/** `note.Status` and `Status` are the same. */
function idOf(name: string): { from: 'file' | 'note' | 'formula'; name: string } {
  const [, from, rest] = /^(file|note|formula)\.(.+)$/s.exec(name) ?? []
  return from ? { from: from as 'file', name: rest } : { from: 'note', name }
}
/** What stands in a column, given its name. */
function valueOf(name: string, formulas: Base['formulas']): Expression {
  const id = idOf(name)
  if (id.from === 'file') {
    if (!Object.hasOwn(FIELDS, id.name)) throw new Wrong(`„file.${id.name}“ kennt Vault noch nicht.`)
    return s => id.name === 'file' ? s.file : s.file.field(id.name) ?? null
  }
  if (id.from === 'formula') {
    if (!formulas.has(id.name)) throw new Wrong(`Die Formel „${id.name}“ gibt es nicht.`)
    return s => s.formula(id.name)
  }
  return s => s.file.property(id.name)
}

/** `and`, `or`, `not` around expressions. */
function readFilter(source: unknown): Expression | undefined {
  if (source === undefined || source === null || source === '') return
  if (typeof source === 'string') {
    try { return readExpression(source) } catch (error) { throw error instanceof Wrong ? new Wrong(`Filter „${source}“: ${error.message}`) : error }
  }
  if (typeof source === 'boolean') return () => source
  if (!isFields(source)) throw new Wrong('Ein Filter ist nicht richtig geschrieben.')
  const parts: Expression[] = []
  for (const [key, value] of Object.entries(source)) {
    const inner = listOf(value).map(readFilter).filter(f => f !== undefined)
    if (key === 'and') parts.push(...inner)
    else if (key === 'or') { if (inner.length) parts.push(s => inner.some(f => holds(f, s))) }
    else if (key === 'not') parts.push(s => !inner.some(f => holds(f, s)))
    else throw new Wrong(`In einem Filter steht „${key}“. Möglich sind and, or und not.`)
  }
  return s => parts.every(f => holds(f, s))
}

/** Throws `Wrong` if there is nothing that could be shown. */
export function readBase(source: string): Base {
  const lines = new LineCounter()
  const doc = parseDocument(source, { uniqueKeys: false, logLevel: 'silent', lineCounter: lines })
  if (doc.errors.length) throw new Wrong(`Zeile ${lines.linePos(doc.errors[0].pos[0]).line} ist nicht richtig geschrieben. Oft fehlt ein Leerzeichen, ein Anführungszeichen oder die Einrückung stimmt nicht.`)
  let all: unknown
  try { all = doc.toJS() } catch { throw new Wrong('Das lässt sich nicht lesen.') }
  if (all === null || all === undefined) all = {}
  if (!isFields(all)) throw new Wrong('Hier wird beschrieben, welche Notizen die Tabelle zeigt. Dieser Text ist keine solche Beschreibung.')

  const formulas: Base['formulas'] = new Map()
  const broken: string[] = []
  for (const [name, formula] of Object.entries(isFields(all.formulas) ? all.formulas : {})) {
    try { formulas.set(name, readExpression(String(formula ?? ''))) } catch (error) {
      if (!(error instanceof Wrong)) throw error
      broken.push(`Formel „${name}“: ${error.message}`)
      formulas.set(name, () => null)
    }
  }
  const names = isFields(all.properties) ? all.properties : {}
  const labelOf = (name: string) => {
    const id = idOf(name)
    const settings = names[`${id.from}.${id.name}`] ?? (id.from === 'note' ? names[id.name] : undefined)
    return isFields(settings) && typeof settings.displayName === 'string' && settings.displayName || (id.from === 'file' ? FIELDS[id.name] ?? id.name : id.name)
  }

  const view = (source: Fields, i: number): View => {
    const hints = [...broken]
    const type = String(source.type ?? 'table')
    if (type !== 'table' && type !== 'cards') hints.push(`Die Ansicht „${type}“ kennt Vault noch nicht. Darum steht hier eine Tabelle.`)
    if (isFields(source.summaries) && Object.keys(source.summaries).length) hints.push('Zusammenfassungen unter den Spalten zeigt Vault noch nicht an.')
    const known = (name: unknown): Expression | undefined => {
      try { return typeof name === 'string' ? valueOf(name, formulas) : undefined } catch (error) {
        if (!(error instanceof Wrong)) throw error
        if (!hints.includes(error.message)) hints.push(error.message)
      }
    }
    const order = [...new Set(listOf(source.order).filter(c => typeof c === 'string'))]
    const columns = (order.length ? order : ['file.name']).flatMap(name => {
      const id = idOf(name), value = known(name)
      return value ? [{ id: `${id.from}.${id.name}`, label: labelOf(name), value, tags: id.from === 'file' ? id.name === 'tags' : id.from === 'note' && isTagKey(id.name) }] : []
    })
    const sorted = (rule: unknown): Order[] => {
      const { property, column, direction } = isFields(rule) ? rule : { property: rule, column: undefined, direction: undefined }
      const value = known(property ?? column)
      return value ? [{ value, down: /^desc/i.test(String(direction ?? '')) }] : []
    }
    const out: View = {
      name: typeof source.name === 'string' && source.name || (type === 'cards' ? 'Karten' : 'Tabelle') + (i ? ` ${i + 1}` : ''), cards: type === 'cards', filter: [], columns,
      sort: listOf(source.sort).flatMap(sorted), group: listOf(source.groupBy).flatMap(sorted)[0], limit: positive(source.limit, Infinity),
      widths: new Map(Object.entries(isFields(source.columnSize) ? source.columnSize : {}).flatMap(([name, size]) => {
        const id = idOf(name)
        return typeof size === 'number' && size > 0 ? [[`${id.from}.${id.name}`, size] as const] : []
      })),
      image: known(source.image), cardSize: positive(source.cardSize, 200), shape: positive(source.imageAspectRatio, 1), whole: source.imageFit === 'contain', hints
    }
    try { out.filter = [readFilter((all as Fields).filters), readFilter(source.filters)].filter(f => f !== undefined) } catch (error) {
      if (!(error instanceof Wrong)) throw error
      out.wrong = error.message
    }
    return out
  }
  const views = listOf(all.views).filter(isFields)
  return { views: (views.length ? views : [{}]).map(view), formulas }
}

/** What stands in its columns is calculated when somebody asks: usually only the first rows are drawn. */
export interface Row { file: FileLike; readonly values: Value[]; readonly image: Value }
export interface Group { /** Nothing if the view has no groups. */ value: Value | undefined; rows: Row[] }

const alphabet = new Intl.Collator('de', { numeric: true })
/** Numbers before dates before words, so that a mixed column has an order as well. */
const RANKS = [(v: Value) => typeof v === 'number', (v: Value) => typeof v === 'boolean', (v: Value) => typeof v !== 'string' && compare(v, v) !== undefined]
const rank = (v: Value) => { const i = RANKS.findIndex(fits => fits(v)); return i < 0 ? RANKS.length : i }
function order(a: Value, b: Value): number {
  const by = rank(a) - rank(b)
  return by || (rank(a) < RANKS.length ? compare(a, b) : undefined) || alphabet.compare(toText(a), toText(b))
}
/** What is empty comes last, whichever way it is sorted. */
const ordered = (a: Value, b: Value, down: boolean) => Number(isEmpty(a)) - Number(isEmpty(b)) || (isEmpty(a) ? 0 : order(a, b) * (down ? -1 : 1))

/** All notes this view shows, in groups. */
export function runView(base: Base, view: View, files: Iterable<FileLike>, self: FileLike | undefined, find: World['find']): Group[] {
  const rows: (Row & { keys: Value[]; group: Value })[] = []
  for (const file of files) {
    const done = new Map<string, Value>()
    const world: World = {
      file, self, find,
      formula(name) {
        const key = base.formulas.has(name) ? name : [...base.formulas.keys()].find(k => k.toLowerCase() === name.toLowerCase())
        if (key === undefined) return null
        const before = done.get(key)
        if (before !== undefined) return before
        // A formula that needs itself has no value.
        done.set(key, null)
        const value = calculate(base.formulas.get(key)!, world)
        done.set(key, value)
        return value
      }
    }
    if (!view.filter.every(f => holds(f, world))) continue
    const get = (e: Expression | undefined) => e ? calculate(e, world) : null
    let values: Value[] | undefined
    rows.push({ file, get values() { return values ??= view.columns.map(c => get(c.value)) }, get image() { return get(view.image) }, keys: view.sort.map(s => get(s.value)), group: get(view.group?.value) })
  }
  rows.sort((a, b) => {
    for (const [i, { down }] of view.sort.entries()) { const by = ordered(a.keys[i], b.keys[i], down); if (by) return by }
    return alphabet.compare(a.file.path.split('/').pop()!, b.file.path.split('/').pop()!) || alphabet.compare(a.file.path, b.file.path)
  })
  if (rows.length > view.limit) rows.length = view.limit
  if (!view.group) return [{ value: undefined, rows }]
  const groups = [...Map.groupBy(rows, r => isEmpty(r.group) ? '' : toText(r.group).toLowerCase()).values()].map(rows => ({ value: isEmpty(rows[0].group) ? null : rows[0].group, rows }))
  return groups.sort((a, b) => ordered(a.value, b.value, view.group!.down))
}
