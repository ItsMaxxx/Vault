import { formatDate } from './fill'

// The small language in which a base says which notes it shows and what stands in its columns. The same as in Obsidian as far as it is
// known here. What is not known is said by name, before anything is calculated. Nothing here needs a browser.

/** A note or an attachment. What it consists of is looked up only when asked for. */
export interface FileLike {
  path: string
  /** Fields such as `name`, `mtime`, `tags`. Nothing if there is no such field. */
  field: (name: string) => Value | undefined
  property: (name: string) => Value
  hasTag: (tags: string[]) => boolean
  hasLink: (to: Value) => boolean
  properties: () => Record<string, Value>
}
export class DateValue { constructor(readonly ms: number, readonly time: boolean) {} }
export class Duration { constructor(readonly months: number, readonly ms: number) {} }
/** `[[target|label]]`. `file` is where it leads. */
export class LinkValue { constructor(readonly target: string, readonly label: string | undefined, readonly file: FileLike | undefined) {} }
export class ImageValue { constructor(readonly source: Value) {} }
export class ObjectValue { constructor(readonly fields: Record<string, Value>) {} }
export type Value = null | boolean | number | string | DateValue | Duration | LinkValue | ImageValue | ObjectValue | RegExp | FileLike | Value[]
export const isFileLike = (v: Value): v is FileLike => typeof v === 'object' && v !== null && 'hasTag' in v

/** What an expression may ask for. */
export interface World {
  /** The note of this row. */
  file: FileLike
  /** The note the table stands in. */
  self: FileLike | undefined
  formula: (name: string) => Value
  /** Finds the note or file with this name. */
  find: (target: string) => FileLike | undefined
}
type Scope = World & { names?: Record<string, Value> }
export type Expression = (world: Scope) => Value

/** Something this language does not know, or that makes no sense. The text is for whoever wrote it. */
export class Wrong extends Error {}

// --- Values

const DATE = /^(\d{4})-(\d\d)-(\d\d)(?:[T ](\d\d):(\d\d)(?::(\d\d)(?:\.\d+)?)?(Z|[+-]\d\d:?\d\d)?)?$/
export function toDate(value: Value): DateValue | undefined {
  if (value instanceof DateValue) return value
  if (typeof value === 'number') return new DateValue(value, true)
  const m = typeof value === 'string' && DATE.exec(value.trim())
  if (!m) return
  const ms = m[7] ? Date.parse(value.trim().replace(' ', 'T')) : new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0)).getTime()
  return Number.isNaN(ms) ? undefined : new DateValue(ms, m[4] !== undefined)
}
const LINK = /^\[\[([^[\]\n]+?)(?:\\?\|([^[\]\n]*))?\]\]$/
/** The value of a property as this language sees it: a text that is nothing but a link is that link, a date is a date. */
export function fromProperty(value: unknown, find: World['find']): Value {
  if (Array.isArray(value)) return value.map(v => fromProperty(v, find))
  if (typeof value !== 'string') return value as Value
  const link = LINK.exec(value.trim())
  if (link) return linkTo(link[1], link[2], find)
  return toDate(value) ?? value
}
const linkTo = (target: string, label: string | undefined, find: World['find']) => new LinkValue(target.trim(), label || undefined, find(target.split('#')[0].trim()))

export const isEmpty = (v: Value | undefined): boolean => v === null || v === undefined || v === '' || Array.isArray(v) && !v.length || v instanceof ObjectValue && !Object.keys(v.fields).length
const truthy = (v: Value) => !isEmpty(v) && v !== false && v !== 0 && !Number.isNaN(v)
/** As a text in a calculation. How it looks in a table is up to the table. */
export function toText(v: Value): string {
  if (v === null) return ''
  if (v instanceof DateValue) { const d = new Date(v.ms); return formatDate(d, v.time ? 'YYYY-MM-DDTHH:mm:ss' : 'YYYY-MM-DD') }
  if (v instanceof Duration) return `${v.months ? `${v.months} Monate ` : ''}${v.ms / 864e5} Tage`
  if (v instanceof LinkValue) return v.label ?? v.target
  if (v instanceof ImageValue) return toText(v.source)
  if (v instanceof RegExp) return String(v)
  if (Array.isArray(v)) return v.map(toText).join(', ')
  if (v instanceof ObjectValue) return Object.keys(v.fields).join(', ')
  if (isFileLike(v)) return v.path
  return String(v)
}
export const kindOf = (v: Value) => v === null ? 'null' : Array.isArray(v) ? 'list' : v instanceof DateValue ? 'date' : v instanceof Duration ? 'duration' : v instanceof LinkValue ? 'link'
  : v instanceof RegExp ? 'regexp' : v instanceof ImageValue ? 'image' : v instanceof ObjectValue ? 'object' : isFileLike(v) ? 'file' : typeof v

export function equal(a: Value, b: Value): boolean {
  if (isEmpty(a) || isEmpty(b)) return isEmpty(a) && isEmpty(b)
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => equal(v, b[i]))
  // A link is the same as what it leads to, however it is written.
  if (a instanceof LinkValue || b instanceof LinkValue) {
    const [x, y] = [a, b].map(v => v instanceof LinkValue ? v.file ?? v.target.toLowerCase() : typeof v === 'string' ? (LINK.exec(v)?.[1] ?? v).toLowerCase() : v)
    if (x === y) return true
    const names = [a, b].map(v => v instanceof LinkValue ? v.target.toLowerCase() : typeof v === 'string' ? (LINK.exec(v)?.[1] ?? v).toLowerCase() : undefined)
    return names[0] !== undefined && names[0] === names[1] || a instanceof LinkValue && a.label !== undefined && a.label === b || b instanceof LinkValue && b.label !== undefined && b.label === a
  }
  if (isFileLike(a) || isFileLike(b)) return a === b || isFileLike(a) && isFileLike(b) && a.path === b.path
  if (a instanceof DateValue || b instanceof DateValue) {
    const [x, y] = [toDate(a), toDate(b)]
    return x !== undefined && y !== undefined && x.ms === y.ms
  }
  return a === b
}
/** Which one is smaller, or nothing if they cannot be compared. */
export function compare(a: Value, b: Value): number | undefined {
  if (a === null || b === null) return
  if (a instanceof DateValue || b instanceof DateValue) {
    const [x, y] = [toDate(a), toDate(b)]
    return x && y && x.ms - y.ms
  }
  if (typeof a === 'number' && typeof b === 'number') return a - b
  // The time between two dates is a number, but may be compared with `"7d"`.
  if (typeof a === 'number' && toDuration(b)) return a - length(toDuration(b)!)
  if (typeof b === 'number' && toDuration(a)) return length(toDuration(a)!) - b
  if (typeof a === 'boolean' && typeof b === 'boolean') return Number(a) - Number(b)
  if (a instanceof Duration && b instanceof Duration) return length(a) - length(b)
  if (kindOf(a) !== kindOf(b) || typeof a !== 'string') return
  return a < b ? -1 : Number(a > b)
}
const length = (d: Duration) => d.ms + d.months * 30.4375 * 864e5

const UNITS: Record<string, [months: number, ms: number]> = {
  y: [12, 0], year: [12, 0], M: [1, 0], month: [1, 0], w: [0, 7 * 864e5], week: [0, 7 * 864e5], d: [0, 864e5], day: [0, 864e5],
  h: [0, 36e5], hour: [0, 36e5], m: [0, 6e4], minute: [0, 6e4], s: [0, 1000], second: [0, 1000]
}
function toDuration(v: Value): Duration | undefined {
  if (v instanceof Duration) return v
  if (typeof v !== 'string') return
  let months = 0, ms = 0, rest = v.trim()
  while (rest) {
    const m = /^([+-]?\d+(?:\.\d+)?)\s*([a-zA-Z]+)[\s,]*/.exec(rest)
    const unit = m && (UNITS[m[2]] ?? UNITS[m[2].toLowerCase().replace(/s$/, '')])
    if (!unit) return
    months += Number(m[1]) * unit[0]
    ms += Number(m[1]) * unit[1]
    rest = rest.slice(m[0].length)
  }
  return v.trim() ? new Duration(months, ms) : undefined
}
function shift(date: DateValue, { months, ms }: Duration, way: 1 | -1): DateValue {
  const d = new Date(date.ms)
  const whole = Math.trunc(months)
  const day = d.getDate()
  d.setDate(1)
  d.setMonth(d.getMonth() + way * whole)
  // One month after January 31st is the last day of February.
  d.setDate(Math.min(day, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()))
  // Whole days stay at the same hour, also when the clocks change.
  const days = Math.trunc(ms / 864e5)
  d.setDate(d.getDate() + way * days)
  return new DateValue(d.getTime() + way * (ms - days * 864e5 + (months - whole) * 30.4375 * 864e5), date.time || ms % 864e5 !== 0)
}

// --- Functions. `undefined` means that this kind of value has none of this name.

type Call = (args: (Value | Expression)[], scope: Scope) => Value
const text = (v: Value | Expression | undefined) => typeof v === 'function' || v === undefined ? '' : toText(v)
const number = (v: Value | Expression | undefined, otherwise = 0) => typeof v === 'number' ? v : typeof v === 'string' && v.trim() && !Number.isNaN(Number(v)) ? Number(v) : otherwise
const values = (args: (Value | Expression)[]) => args as Value[]
const bare = (v: Value) => toText(v)
const midnight = (ms: number) => { const d = new Date(ms); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() }

const GLOBAL: Record<string, Call> = {
  now: () => new DateValue(Date.now(), true),
  today: () => new DateValue(midnight(Date.now()), false),
  date: ([v]) => toDate(v as Value) ?? null,
  duration: ([v]) => toDuration(v as Value) ?? null,
  number: ([v]) => { const x = v as Value; const n = x instanceof DateValue ? x.ms : typeof x === 'boolean' ? Number(x) : number(x, NaN); return Number.isNaN(n) ? null : n },
  list: ([v]) => Array.isArray(v) ? v : v === undefined || v === null ? [] : [v as Value],
  link: ([v, label], { find }) => { const x = v as Value; const name = x instanceof LinkValue ? x.target : isFileLike(x) ? x.path.replace(/\.md$/, '') : LINK.exec(text(x))?.[1] ?? text(x); return name ? linkTo(name, label === undefined ? undefined : text(label), find) : null },
  file: ([v], { find }) => { const x = v as Value; return isFileLike(x) ? x : x instanceof LinkValue ? x.file ?? null : find(text(x)) ?? null },
  image: ([v]) => new ImageValue(v as Value),
  min: args => extreme(values(args), -1),
  max: args => extreme(values(args), 1)
}
function extreme(list: Value[], way: 1 | -1): Value {
  let best: Value = null
  for (const v of list.flat() as Value[]) if (v !== null && (best === null || (compare(v, best) ?? 0) * way > 0)) best = v
  return best
}

const ANY: Record<string, (v: Value, args: Value[]) => Value> = {
  isEmpty: v => isEmpty(v),
  isTruthy: v => truthy(v),
  isType: (v, [name]) => kindOf(v) === text(name).toLowerCase(),
  toString: (v: Value) => toText(v)
}
const TEXT: Record<string, (v: string, args: Value[]) => Value> = {
  contains: (v, [part]) => v.includes(text(part)),
  containsAll: (v, parts) => parts.flat().every(p => v.includes(text(p as Value))),
  containsAny: (v, parts) => parts.flat().some(p => v.includes(text(p as Value))),
  startsWith: (v, [part]) => v.startsWith(text(part)),
  endsWith: (v, [part]) => v.endsWith(text(part)),
  lower: v => v.toLowerCase(),
  upper: v => v.toUpperCase(),
  title: v => v.replace(/(^|\s)(\S)/g, (_, space, letter) => space + letter.toUpperCase()),
  trim: v => v.trim(),
  reverse: v => [...v].reverse().join(''),
  repeat: (v, [n]) => v.repeat(Math.max(0, Math.min(1000, number(n)))),
  slice: (v, [from, to]) => v.slice(number(from), to === undefined ? undefined : number(to)),
  split: (v, [by, most]) => { const parts = v.split(by instanceof RegExp ? by : text(by)); return most === undefined ? parts : parts.slice(0, number(most)) },
  replace: (v, [what, by]) => what instanceof RegExp ? v.replace(what, text(by)) : v.replaceAll(text(what), () => text(by))
}
const NUMBER: Record<string, (v: number, args: Value[]) => Value> = {
  abs: v => Math.abs(v), ceil: v => Math.ceil(v), floor: v => Math.floor(v),
  round: (v, [digits]) => { const by = 10 ** Math.min(15, Math.max(0, number(digits))); return Math.round((v + Number.EPSILON) * by) / by },
  toFixed: (v, [digits]) => v.toFixed(Math.min(20, Math.max(0, number(digits))))
}
const DATES: Record<string, (v: DateValue, args: Value[]) => Value> = {
  format: (v, [format]) => formatDate(new Date(v.ms), text(format) || 'YYYY-MM-DD'),
  date: v => new DateValue(midnight(v.ms), false),
  time: v => formatDate(new Date(v.ms), 'HH:mm:ss'),
  relative: v => relative(v.ms)
}
const DATE_FIELDS: Record<string, (d: Date) => number> = {
  year: d => d.getFullYear(), month: d => d.getMonth() + 1, day: d => d.getDate(),
  hour: d => d.getHours(), minute: d => d.getMinutes(), second: d => d.getSeconds(), millisecond: d => d.getMilliseconds()
}
/** What the time between two dates can be asked for. */
const SPANS: Record<string, number> = { weeks: 7 * 864e5, days: 864e5, hours: 36e5, minutes: 6e4, seconds: 1000, milliseconds: 1 }
function relative(ms: number): string {
  const format = new Intl.RelativeTimeFormat('de', { numeric: 'auto' })
  const away = (ms - Date.now()) / 1000
  for (const [unit, size] of [['year', 31557600], ['month', 2629800], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60]] as const) {
    if (Math.abs(away) >= size) return format.format(Math.round(away / size), unit)
  }
  return 'gerade eben'
}
const LIST: Record<string, (v: Value[], args: Value[]) => Value> = {
  contains: (v, [one]) => v.some(x => equal(x, one ?? null)),
  containsAll: (v, all) => (all.flat() as Value[]).every(one => v.some(x => equal(x, one))),
  containsAny: (v, all) => (all.flat() as Value[]).some(one => v.some(x => equal(x, one))),
  join: (v, [by]) => v.map(bare).join(by === undefined ? ', ' : text(by)),
  flat: v => v.flat() as Value[],
  reverse: v => v.toReversed(),
  slice: (v, [from, to]) => v.slice(number(from), to === undefined ? undefined : number(to)),
  sort: v => v.toSorted((a, b) => compare(a, b) ?? toText(a).localeCompare(toText(b), 'de')),
  unique: v => v.filter((x, i) => v.findIndex(y => equal(x, y)) === i)
}
/** Those take an expression that is calculated for every value. */
const EACH: Record<string, (v: Value[], run: (value: Value, index: number, acc?: Value) => Value, start: Value) => Value> = {
  filter: (v, run) => v.filter((x, i) => truthy(run(x, i))),
  map: (v, run) => v.map((x, i) => run(x, i)),
  reduce: (v, run, start) => v.reduce((acc, x, i) => run(x, i, acc), start)
}
const FILE: Record<string, (v: FileLike, args: Value[], scope: Scope) => Value> = {
  hasTag: (v, tags) => v.hasTag((tags.flat() as Value[]).map(toText)),
  hasLink: (v, [to]) => v.hasLink(to ?? null),
  hasProperty: (v, [name]) => { const key = text(name).toLowerCase(); return Object.keys(v.properties()).some(k => k.toLowerCase() === key) },
  inFolder: (v, [folder]) => {
    const wanted = text(folder).normalize('NFC').toLowerCase().replace(/^\/+|\/+$/g, '')
    return !wanted || v.path.normalize('NFC').toLowerCase().startsWith(`${wanted}/`)
  },
  asLink: (v, [label], { find }) => linkTo(v.path.replace(/\.md$/, ''), label === undefined ? undefined : text(label), find)
}
const LINKS: Record<string, (v: LinkValue, args: Value[]) => Value> = {
  asFile: v => v.file ?? null,
  linksTo: (v, [to]) => { const file = to instanceof LinkValue ? to.file : to; return v.file !== undefined && file !== undefined && isFileLike(file) && file.path === v.file.path }
}
const OBJECT: Record<string, (v: ObjectValue, args: Value[]) => Value> = { keys: v => Object.keys(v.fields), values: v => Object.values(v.fields) }
const PATTERN: Record<string, (v: RegExp, args: Value[]) => Value> = { matches: (v, [s]) => { v.lastIndex = 0; return v.test(text(s)) } }

const METHODS = new Set([ANY, TEXT, NUMBER, DATES, LIST, EACH, FILE, LINKS, OBJECT, PATTERN].flatMap(o => Object.keys(o)))

function method(v: Value, name: string, args: (Value | Expression)[], scope: Scope): Value {
  if (name in EACH) {
    if (!Array.isArray(v)) return isEmpty(v) ? [] : null
    const [run, start] = args as [Expression, Value]
    return EACH[name](v, (value, index, acc) => run({ ...scope, names: { ...scope.names, value, index, ...acc === undefined ? {} : { acc } } }), start ?? null)
  }
  const plain = args as Value[]
  const own = <T>(functions: Record<string, (v: T, args: Value[], scope: Scope) => Value>, v: T) => Object.hasOwn(functions, name) ? functions[name](v, plain, scope) : undefined
  const found = Array.isArray(v) ? own(LIST, v) : typeof v === 'string' ? own(TEXT, v) : typeof v === 'number' ? own(NUMBER, v)
    : v instanceof DateValue ? own(DATES, v) : v instanceof RegExp ? own(PATTERN, v) : v instanceof ObjectValue ? own(OBJECT, v)
    : v instanceof LinkValue ? own(LINKS, v) ?? (v.file && own(FILE, v.file)) ?? own(TEXT, toText(v)) : v !== null && isFileLike(v) ? own(FILE, v) : undefined
  if (found !== undefined) return found
  if (Object.hasOwn(ANY, name)) return ANY[name](v, plain)
  // Nothing contains nothing.
  if (isEmpty(v) && /^(contains|startsWith|endsWith|hasTag|hasLink|inFolder|matches|hasProperty)/.test(name)) return false
  // A single value where a list was expected.
  return v !== null && Object.hasOwn(LIST, name) ? LIST[name]([v], plain) : null
}
function member(v: Value, name: string): Value {
  if (v === null) return null
  if (v instanceof DateValue) return Object.hasOwn(DATE_FIELDS, name) ? DATE_FIELDS[name](new Date(v.ms)) : null
  if (typeof v === 'number') return Object.hasOwn(SPANS, name) ? v / SPANS[name] : null
  if (v instanceof Duration) return Object.hasOwn(SPANS, name) ? length(v) / SPANS[name] : null
  if (typeof v === 'string' || Array.isArray(v)) return name === 'length' ? v.length : null
  if (v instanceof ObjectValue) return property(v.fields, name)
  if (v instanceof LinkValue) return v.file ? member(v.file, name) : null
  if (isFileLike(v)) return name === 'file' ? v : v.field(name) ?? v.property(name)
  return null
}
export function property(fields: Record<string, Value>, name: string): Value {
  if (Object.hasOwn(fields, name)) return fields[name]
  const key = Object.keys(fields).find(k => k.toLowerCase() === name.toLowerCase())
  return key === undefined ? null : fields[key]
}

// --- Operators

function add(a: Value, b: Value): Value {
  const date = a instanceof DateValue ? toDuration(b) && shift(a, toDuration(b)!, 1) : b instanceof DateValue ? toDuration(a) && shift(b, toDuration(a)!, 1) : undefined
  if (date) return date
  if (a instanceof Duration && b instanceof Duration) return new Duration(a.months + b.months, a.ms + b.ms)
  if (typeof a === 'number' && typeof b === 'number') return a + b
  if (a === null && typeof b === 'number' || b === null && typeof a === 'number') return null
  return Array.isArray(a) && Array.isArray(b) ? [...a, ...b] : toText(a) + toText(b)
}
function subtract(a: Value, b: Value): Value {
  if (a instanceof DateValue) {
    const by = toDuration(b)
    if (by) return shift(a, by, -1)
    const other = toDate(b)
    return other ? a.ms - other.ms : null
  }
  return arithmetic(a, b, (x, y) => x - y)
}
function arithmetic(a: Value, b: Value, run: (a: number, b: number) => number): Value {
  if (typeof a !== 'number' || typeof b !== 'number') return null
  const n = run(a, b)
  return Number.isFinite(n) ? n : null
}
const OPERATORS: Record<string, { level: number; run: (a: Value, b: () => Value) => Value }> = {
  '||': { level: 1, run: (a, b) => truthy(a) || truthy(b()) },
  '&&': { level: 2, run: (a, b) => truthy(a) && truthy(b()) },
  '==': { level: 3, run: (a, b) => equal(a, b()) },
  '!=': { level: 3, run: (a, b) => !equal(a, b()) },
  '>': { level: 4, run: (a, b) => (compare(a, b()) ?? -1) > 0 },
  '<': { level: 4, run: (a, b) => (compare(a, b()) ?? 1) < 0 },
  '>=': { level: 4, run: (a, b) => (compare(a, b()) ?? -1) >= 0 },
  '<=': { level: 4, run: (a, b) => (compare(a, b()) ?? 1) <= 0 },
  '+': { level: 5, run: (a, b) => add(a, b()) },
  '-': { level: 5, run: (a, b) => subtract(a, b()) },
  '*': { level: 6, run: (a, b) => arithmetic(a, b(), (x, y) => x * y) },
  '/': { level: 6, run: (a, b) => arithmetic(a, b(), (x, y) => x / y) },
  '%': { level: 6, run: (a, b) => arithmetic(a, b(), (x, y) => x % y) }
}

// --- Reading

interface Token { kind: 'name' | 'number' | 'text' | 'sign' | 'pattern'; text: string; flags?: string; at: number }
const TOKEN = /\s+|([\p{L}_$][\p{L}\p{N}_$]*)|(\d+(?:\.\d+)?|\.\d+)|"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|(\|\||&&|[=!<>]=|[-+*/%!<>()[\],.])/uy
const ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r' }
function tokens(source: string): Token[] {
  const out: Token[] = []
  for (let at = 0; at < source.length;) {
    const last = out.at(-1)
    // Where a value has to follow, a slash begins a pattern.
    if (source[at] === '/' && (!last || last.kind === 'sign' && !/^[)\]]$/.test(last.text))) {
      const pattern = /^\/((?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\[])+)\/([a-z]*)/.exec(source.slice(at))
      if (!pattern) throw new Wrong('Nach / fehlt der Rest des Musters.')
      out.push({ kind: 'pattern', text: pattern[1], flags: pattern[2], at })
      at += pattern[0].length
      continue
    }
    TOKEN.lastIndex = at
    const m = TOKEN.exec(source)
    if (!m) throw new Wrong(/["']/.test(source[at]) ? 'Ein Anführungszeichen wird nicht geschlossen.' : `Das Zeichen „${source[at]}“ gehört hier nicht hin.`)
    const quoted = m[3] ?? m[4]
    if (m[1] !== undefined) out.push({ kind: 'name', text: m[1], at })
    else if (m[2] !== undefined) out.push({ kind: 'number', text: m[2], at })
    else if (quoted !== undefined) out.push({ kind: 'text', text: quoted.replace(/\\(.)/gs, (_, c: string) => ESCAPES[c] ?? c), at })
    else if (m[5] !== undefined) out.push({ kind: 'sign', text: m[5], at })
    at = TOKEN.lastIndex
  }
  return out
}

/** Reads an expression once, so that it can be calculated for many notes. Throws `Wrong` with what is wrong with it. */
export function readExpression(source: string): Expression {
  const list = tokens(source)
  if (!list.length) throw new Wrong('Hier steht nichts.')
  let at = 0, depth = 0
  const next = (sign?: string) => { const t = list[at]; if (!t || sign !== undefined && !(t.kind === 'sign' && t.text === sign)) return; at++; return t }
  const expect = (sign: string) => { if (!next(sign)) throw new Wrong(list[at] ? `Vor „${list[at].text}“ fehlt „${sign}“.` : `Am Ende fehlt „${sign}“.`) }

  const binary = (level: number): Expression => {
    let left = unary()
    while (list[at]?.kind === 'sign') {
      const operator = OPERATORS[list[at].text]
      if (!operator || operator.level < level) break
      at++
      const [a, b] = [left, binary(operator.level + 1)]
      left = s => operator.run(a(s), () => b(s))
    }
    return left
  }
  const unary = (): Expression => {
    if (++depth > 200) throw new Wrong('Das ist zu tief verschachtelt.')
    try {
      if (next('!')) { const v = unary(); return s => !truthy(v(s)) }
      if (next('-')) { const v = unary(); return s => { const n = v(s); return typeof n === 'number' ? -n : null } }
      return behind(primary())
    } finally { depth-- }
  }
  const args = (): Expression[] => {
    const out: Expression[] = []
    if (next(')')) return out
    do out.push(binary(0)); while (next(','))
    expect(')')
    return out
  }
  const behind = (v: Expression): Expression => {
    while (true) {
      const before = v
      if (next('.')) {
        const name = next()
        if (name?.kind !== 'name') throw new Wrong('Nach einem Punkt fehlt ein Name.')
        if (!next('(')) { v = s => member(before(s), name.text); continue }
        if (!METHODS.has(name.text)) throw new Wrong(`Die Funktion „${name.text}“ kennt Vault noch nicht.`)
        const given = args()
        if (name.text in EACH) {
          if (!given.length) throw new Wrong(`„${name.text}“ braucht etwas in der Klammer.`)
          v = s => method(before(s), name.text, [given[0], given[1]?.(s) ?? null], s)
        } else v = s => method(before(s), name.text, given.map(g => g(s)), s)
      } else if (next('[')) {
        const key = binary(0)
        expect(']')
        v = s => {
          const [of, k] = [before(s), key(s)]
          return Array.isArray(of) || typeof of === 'string' ? (of as Value[]).at(number(k)) ?? null : member(of, toText(k))
        }
      } else return v
    }
  }
  /** `note`, `file` and the like, or else a property of the note. */
  const name = ({ text: word }: Token): Expression => {
    if (next('(')) {
      const given = args()
      if (word === 'if') {
        if (given.length < 2) throw new Wrong('„if“ braucht eine Bedingung und einen Wert.')
        return s => truthy(given[0](s)) ? given[1](s) : given[2]?.(s) ?? null
      }
      if (!Object.hasOwn(GLOBAL, word)) throw new Wrong(`Die Funktion „${word}“ kennt Vault noch nicht.`)
      return s => GLOBAL[word](given.map(g => g(s)), s)
    }
    if (word === 'true' || word === 'false') return () => word === 'true'
    if (word === 'null') return () => null
    if (word === 'file') return s => s.file
    if (word === 'this') {
      // `this.file` is the note itself, `this.Status` one of its properties.
      const [dot, key, call] = list.slice(at)
      if (dot?.text !== '.' || key?.kind !== 'name' || call?.text === '(') return s => s.self ?? null
      at += 2
      return s => key.text === 'file' ? s.self ?? null : s.self?.property(key.text) ?? null
    }
    if (word === 'note' || word === 'formula') {
      const key = next('.') ? (t => t?.kind === 'name' ? () => t.text : undefined)(next()) : next('[') ? (v => { expect(']'); return (s: Scope) => toText(v(s)) })(binary(0)) : null
      if (key === null) return s => new ObjectValue(word === 'note' ? s.file.properties() : {})
      if (!key) throw new Wrong('Nach einem Punkt fehlt ein Name.')
      return word === 'note' ? s => s.file.property(key(s)) : s => s.formula(key(s))
    }
    return s => s.names && Object.hasOwn(s.names, word) ? s.names[word] : s.file.property(word)
  }
  const primary = (): Expression => {
    const t = next()
    if (!t) throw new Wrong('Am Ende fehlt etwas.')
    if (t.kind === 'name') return name(t)
    if (t.kind === 'number') return () => Number(t.text)
    if (t.kind === 'text') return () => t.text
    if (t.kind === 'pattern') {
      try { const pattern = new RegExp(t.text, t.flags); return () => pattern } catch { throw new Wrong(`Das Muster „/${t.text}/“ ist nicht richtig geschrieben.`) }
    }
    if (t.text === '(') { const v = binary(0); expect(')'); return v }
    if (t.text === '[') {
      const items: Expression[] = []
      if (!next(']')) { do items.push(binary(0)); while (next(',')); expect(']') }
      return s => items.map(i => i(s))
    }
    throw new Wrong(`„${t.text}“ gehört hier nicht hin.`)
  }
  const whole = binary(0)
  if (list[at]) throw new Wrong(`„${list[at].text}“ gehört hier nicht hin.`)
  return whole
}
export const holds = (expression: Expression, world: World): boolean => { try { return truthy(expression(world)) } catch { return false } }
export const calculate = (expression: Expression, world: World): Value => { try { return expression(world) } catch { return null } }
