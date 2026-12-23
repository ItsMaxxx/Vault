import { frontMatter } from './links'

// What becomes of a template when it is put into a note. Nothing here needs a browser.

const two = (n: number) => String(n).padStart(2, '0')
/** The week with the first Thursday of a year is its first one. */
function week(d: Date): { year: number; week: number } {
  const thursday = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 3 - (d.getDay() + 6) % 7)
  const first = new Date(thursday.getFullYear(), 0, 4)
  return { year: thursday.getFullYear(), week: 1 + Math.round(((thursday.getTime() - first.getTime()) / 864e5 - 3 + (first.getDay() + 6) % 7) / 7) }
}
const words = (options: Intl.DateTimeFormatOptions) => (d: Date) => d.toLocaleDateString('de', options)
/** The signs Obsidian knows from Moment.js, with German names. */
const SIGNS: Record<string, (d: Date) => string | number> = {
  YYYY: d => d.getFullYear(), YY: d => two(d.getFullYear() % 100),
  MMMM: words({ month: 'long' }), MMM: words({ month: 'short' }), MM: d => two(d.getMonth() + 1), M: d => d.getMonth() + 1,
  DD: d => two(d.getDate()), Do: d => `${d.getDate()}.`, D: d => d.getDate(),
  dddd: words({ weekday: 'long' }), ddd: d => `${words({ weekday: 'short' })(d)}.`, dd: words({ weekday: 'short' }),
  GGGG: d => week(d).year, WW: d => two(week(d).week), W: d => week(d).week, Q: d => Math.floor(d.getMonth() / 3) + 1,
  HH: d => two(d.getHours()), H: d => d.getHours(), hh: d => two(d.getHours() % 12 || 12), h: d => d.getHours() % 12 || 12,
  mm: d => two(d.getMinutes()), m: d => d.getMinutes(), ss: d => two(d.getSeconds()), s: d => d.getSeconds(),
  A: d => d.getHours() < 12 ? 'AM' : 'PM', a: d => d.getHours() < 12 ? 'am' : 'pm'
}
const SIGN = new RegExp(`\\[([^\\]]*)\\]|${Object.keys(SIGNS).join('|')}`, 'g')
export const formatDate = (d: Date, format: string) => format.replace(SIGN, (sign, literal?: string) => literal ?? String(SIGNS[sign](d)))

/** Fills in `{{title}}`, `{{date}}`, `{{time}}` and `{{date:FORMAT}}`. Everything else stays as it is. */
export const fillIn = (text: string, title: string, now: Date) => text.replace(/\{\{\s*(title|date|time)\s*(?::([^{}]*))?\}\}/gi, (_, what: string, format?: string) =>
  what.toLowerCase() === 'title' ? title : formatDate(now, format?.trim() || (what.toLowerCase() === 'date' ? 'DD.MM.YYYY' : 'HH:mm')))

/** The properties in a YAML block without its marks, each with the lines below that belong to it. */
function propertiesOf(yaml: string): { key: string; text: string }[] {
  const out: { key: string; text: string }[] = []
  for (const line of yaml.split('\n')) {
    const key = /^([^\s#:-][^:]*?)\s*:(?=\s|$)/.exec(line)?.[1]
    if (key) out.push({ key: key.replace(/^(["'])(.*)\1$/, '$2').toLowerCase(), text: line })
    else if (out.length) out.at(-1)!.text += `\n${line}`
  }
  return out
}
/** What has to be written where, so that the note has these properties as well. Those it has already stay as they are. */
export function addProperties(doc: string, yaml: string): { from: number; insert: string } | undefined {
  const end = frontMatter(doc)
  const added = propertiesOf(yaml)
  if (!end) return added.length ? { from: 0, insert: `---\n${added.map(p => p.text).join('\n')}\n---\n` } : undefined
  const from = doc.lastIndexOf('\n---', end - 4) + 1
  const has = new Set(propertiesOf(doc.slice(doc.indexOf('\n') + 1, from)).map(p => p.key))
  const missing = added.filter(p => !has.has(p.key))
  return missing.length ? { from, insert: missing.map(p => `${p.text}\n`).join('') } : undefined
}
