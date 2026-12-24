import { diff, presentableDiff } from '@codemirror/merge'

// What is different between two texts: whole lines first, then the words in them.

/** `from` is where it begins in its text. `marks` are the parts of it that are different. Without them all of it is. */
export interface Line { text: string; from: number; marks?: [from: number, to: number][] }
/** Lines that are the same in both, or that stand in the place of each other. */
export interface Part { same: boolean; old: Line[]; new: Line[] }

/** Nobody waits longer for the smallest difference. What is found then is still right, only not as short as possible. */
const PATIENCE = 400

function linesOf(text: string): Line[] {
  let from = 0
  return text ? text.split('\n').map(text => { const line = { text, from }; from += text.length + 1; return line }) : []
}

/**
 * The lines that stay, as pairs of their numbers. Those that only one text has cannot be among them. Every other line gets a letter of its
 * own, so that lines can be compared like the letters of a word.
 */
function staying(a: Line[], b: Line[]): [number, number][] {
  const inA = new Set(a.map(l => l.text))
  const letters = new Map<string, string>()
  for (const { text } of b) if (inA.has(text) && !letters.has(text)) letters.set(text, String.fromCharCode(letters.size + 1))
  // From 0xd800 on they are only halves.
  if (letters.size >= 0xd7ff) return []
  const word = (lines: Line[]) => {
    const at = lines.flatMap((l, i) => letters.has(l.text) ? [i] : [])
    return { at, text: at.map(i => letters.get(lines[i].text)).join('') }
  }
  const [wa, wb] = [word(a), word(b)]
  const pairs: [number, number][] = []
  let i = 0, j = 0
  for (const c of [...diff(wa.text, wb.text, { timeout: PATIENCE }), { fromA: wa.at.length, toA: 0, toB: 0 }]) {
    while (i < c.fromA) pairs.push([wa.at[i++], wb.at[j++]])
    ;[i, j] = [c.toA, c.toB]
  }
  return pairs
}

/** The words that are different. Nothing if there is so little in common that marking it would only confuse. */
function words(a: string, b: string, timeout: number): readonly { fromA: number; toA: number; fromB: number; toB: number }[] | undefined {
  const changes = presentableDiff(a, b, { scanLimit: 500, timeout })
  const same = a.length - changes.reduce((sum, c) => sum + c.toA - c.fromA, 0)
  return same * 3 > Math.max(a.length, b.length) ? changes : undefined
}

function inside(line: Line, start: number, ranges: [number, number][]): Line {
  const marks = ranges.map(([from, to]) => [Math.max(0, from + start - line.from), Math.min(line.text.length, to + start - line.from)] as [number, number])
  const whole = line.text && marks.some(([from, to]) => from === 0 && to === line.text.length)
  return { ...line, marks: whole ? undefined : marks.filter(([from, to]) => from < to) }
}

export function compareTexts(a: string, b: string): Part[] {
  const [old, now] = [linesOf(a), linesOf(b)]
  const end = performance.now() + 2 * PATIENCE
  let first = 0, last = 0
  while (first < old.length && first < now.length && old[first].text === now[first].text) first++
  while (last < old.length - first && last < now.length - first && old.at(-1 - last)!.text === now.at(-1 - last)!.text) last++

  const parts: Part[] = []
  let atA = 0, atB = 0
  /** Everything from the last place on until `toA` and `toB`, where it is the same again for some lines. */
  const add = (toA: number, toB: number, lines: number) => {
    if (atA < toA || atB < toB) parts.push(changed(old.slice(atA, toA), now.slice(atB, toB)))
    ;[atA, atB] = [toA + lines, toB + lines]
    const before = parts.at(-1)
    if (before?.same) { before.old.push(...old.slice(toA, atA)); before.new.push(...now.slice(toB, atB)) }
    else if (lines) parts.push({ same: true, old: old.slice(toA, atA), new: now.slice(toB, atB) })
  }
  const changed = (before: Line[], after: Line[]): Part => {
    const left = end - performance.now()
    const text = (all: string, lines: Line[]) => all.slice(lines[0].from, lines.at(-1)!.from + lines.at(-1)!.text.length)
    const found = before.length && after.length && left >= 1 ? words(text(a, before), text(b, after), left) : undefined
    return {
      same: false,
      old: found ? before.map(l => inside(l, before[0].from, found.map(c => [c.fromA, c.toA]))) : before,
      new: found ? after.map(l => inside(l, after[0].from, found.map(c => [c.fromB, c.toB]))) : after
    }
  }
  if (first) add(0, 0, first)
  for (const [i, j] of staying(old.slice(first, old.length - last), now.slice(first, now.length - last))) add(i + first, j + first, 1)
  add(old.length - last, now.length - last, last)
  return parts
}
