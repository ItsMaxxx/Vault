// What a tag is, in the text and in the YAML block. The same rules as in Obsidian. Nothing here needs a browser.

/** The joiner of emoji is allowed, Obsidian breaks them there. */
const SIGNS = /[^\s\u2000-\u200c\u200e-\u206f\u2e00-\u2e7f'!"#$%&()*+,.:;<=>?@^`{|}~[\]\\]+/y

/** The tag that begins at the `#` at this place, or nothing. The caller looks at what is before it. */
export function tagAt(text: string, at: number): string | undefined {
  SIGNS.lastIndex = at + 1
  const signs = SIGNS.exec(text)?.[0]
  // `#1` is a number.
  return signs && /[^\d/]/.test(signs) ? `#${signs}` : undefined
}
/** `#Tee//Grün/` and `Tee/Grün` are the same. */
export const tagName = (source: string) => source.replace(/^#/, '').split('/').filter(Boolean).join('/')

export interface Item { from: number; to: number; text: string }

/** Reads one value of a list. `to` is without quotes, `next` behind everything that belongs to it. */
function value(text: string, at: number, flow: boolean): Item & { next: number } {
  while (/[^\S\n]/.test(text[at] ?? '')) at++
  const quote = text[at]
  if (quote === '"' || quote === "'") {
    let out = '', to = at + 1
    for (; to < text.length && text[to] !== '\n'; to++) {
      if (text[to] === quote) {
        if (quote === '"' || text[to + 1] !== quote) break
        to++
      } else if (text[to] === '\\' && quote === '"') to++
      out += text[to] ?? ''
    }
    return { from: at + 1, to, text: out, next: to + 1 }
  }
  let to = at
  while (to < text.length && text[to] !== '\n' && !(flow && (text[to] === ',' || text[to] === ']')) && !(text[to] === '#' && (to === at || /\s/.test(text[to - 1])))) to++
  const source = text.slice(at, to).trimEnd()
  return { from: at, to: at + source.length, text: source, next: to }
}

/** The values of a property that may have several: `[a, b]`, a list below it, or one line in which `between` separates them. */
export function property(yaml: string, names: RegExp, between: RegExp): Item[] {
  const out: Item[] = []
  const add = ({ from, to, text }: Item) => { if (text) out.push({ from, to, text }) }
  for (const line of yaml.matchAll(/^([^\s:#][^:\n]*?)[^\S\n]*:(?=\s|$)[^\S\n]*/gm)) {
    if (!names.test(line[1])) continue
    let at = line.index + line[0].length
    if (yaml[at] === '[') {
      for (at++; at < yaml.length && yaml[at] !== ']';) {
        if (/[\s,]/.test(yaml[at])) { at++; continue }
        if (yaml[at] === '#') { while (at < yaml.length && yaml[at] !== '\n') at++; continue }
        const item = value(yaml, at, true)
        add(item)
        at = Math.max(item.next, at + 1)
      }
      continue
    }
    const one = value(yaml, at, false)
    if (one.text) {
      let from = one.from
      for (const part of yaml.slice(one.from, one.to).split(between)) {
        const text = part.trim()
        const start = yaml.indexOf(text, from)
        add({ from: start, to: start + text.length, text })
        from = start + text.length
      }
      continue
    }
    for (let next = yaml.indexOf('\n', one.next) + 1; next > 0 && next < yaml.length; next = yaml.indexOf('\n', next) + 1) {
      const row = /[^\n]*/y
      row.lastIndex = next
      const text = row.exec(yaml)![0]
      const mark = /^[^\S\n]*-(?=\s|$)/.exec(text)?.[0]
      if (mark) add(value(yaml, next + mark.length, false))
      else if (/^\s*[^\s#]/.test(text)) break
    }
  }
  return out
}

/** The tags in a YAML block, with or without `#`. */
export const propertyTags = (yaml: string): Item[] => property(yaml, /^tags?$/i, /[\s,]+/)
  .filter(({ text }) => { const bare = text.replace(/^#/, ''); return !/^null$/i.test(text) && tagAt(`#${bare}`, 0) === `#${bare}` })
export const propertyAliases = (yaml: string): string[] => property(yaml, /^alias(es)?$/i, /,/).map(({ text }) => text)
  // Nothing, and the start of a text over several lines.
  .filter(text => !/^(null|~|[|>][+-]?)$/i.test(text))
