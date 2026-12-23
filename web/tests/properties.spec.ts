import { parse } from 'yaml'
import { addProperty, Change, convert, Entry, Kind, Property, readProperties, removeProperty, renameProperty, setKind, setList, setValue, Simple } from '../src/properties'
import { expect, test } from './fixture'

// How properties are read and changed. Without a page, so once is enough.
test.skip(({ isMobile }) => isMobile)

const apply = (text: string, changes: Change[]) => changes.reduce((t, c) => t.slice(0, c.from) + c.insert + t.slice(c.to), text)
const note = (yaml: string) => `---\n${yaml}\n---\nText\n`
const get = (text: string, key: string) => readProperties(text)!.find(p => p.key === key)!
/** Changes one property and returns the block without its marks. */
function after(yaml: string, key: string, run: (text: string, p: Property) => Change[]) {
  const text = note(yaml)
  const now = apply(text, run(text, get(text, key)))
  return now.slice(4, now.lastIndexOf('\n---\nText'))
}

test('reads what is in the block, and what each value is', () => {
  const found = readProperties(note('Titel: Tee trinken\nJahr: 2024\nGut: true\nAm: 2024-05-06\nUm: 2024-05-06T07:08\nText: "2024-05-06"\nLeer:\nNoch: [a, "b"]\nThema: [[Tee]]\nOben:\n  - "[[A]]"\n  - [[B]]\n  # dazwischen\n  - 3\nLang: |\n  eins\n  zwei\nTief:\n  a: 1\n"In Klammern": x # Rest'))!
  expect(found.map(p => [p.key, p.kind, p.value])).toEqual([
    ['Titel', 'text', 'Tee trinken'], ['Jahr', 'number', 2024], ['Gut', 'checkbox', true], ['Am', 'date', '2024-05-06'], ['Um', 'datetime', '2024-05-06T07:08'],
    ['Text', 'text', '2024-05-06'], ['Leer', undefined, null], ['Noch', 'list', ['a', 'b']], ['Thema', 'text', '[[Tee]]'], ['Oben', 'list', ['[[A]]', '[[B]]', 3]],
    ['Lang', 'text', 'eins\nzwei\n'], ['Tief', 'raw', null], ['In Klammern', 'text', 'x']
  ])
  expect(readProperties('Text\n---\nx: 1\n---\n')).toBeUndefined()
  expect(readProperties('---\n---\nText')).toEqual([])
  for (const wrong of ['a: [[A]], [[B]]', 'nur Text', '- a', 'a: "x', 'a: @x', '? a\n: b']) expect(readProperties(note(wrong)), wrong).toBeUndefined()
})

test('changes only what has changed', () => {
  const text = (value: string, kind: Kind = 'text') => (t: string, p: Property) => setValue(t, p, value, kind)
  expect(after('a: x # bleibt\nb: 1', 'a', text('y'))).toBe('a: y # bleibt\nb: 1')
  expect(after('a: x # bleibt', 'a', text(''))).toBe('a: # bleibt')
  expect(after('a: # bleibt', 'a', text('neu'))).toBe('a: neu # bleibt')
  expect(after('a:\nb: 1', 'a', text('neu'))).toBe('a: neu\nb: 1')
  expect(after('a:   x', 'a', text('xy'))).toBe('a:   xy')
  expect(after("a: 'x'", 'a', text("it's"))).toBe("a: 'it''s'")
  expect(after('a: x', 'a', text('[[Tee]]'))).toBe('a: "[[Tee]]"')
  expect(after('a: [[Tee]]', 'a', text('[[Kaffee]]'))).toBe('a: "[[Kaffee]]"')
  expect(after('a: x', 'a', text('12'))).toBe('a: "12"')
  expect(after('a: "12"', 'a', text('12 Uhr'))).toBe('a: 12 Uhr')
  expect(after('a: "x"', 'a', text('y'))).toBe('a: "y"')
  expect(after('a: x', 'a', text('2024-05-06'))).toBe('a: "2024-05-06"')
  expect(after('a: 2024-05-06', 'a', text('2024-05-07', 'date'))).toBe('a: 2024-05-07')
  expect(after('a: x', 'a', text('eins\nzwei'))).toBe('a: |-\n  eins\n  zwei')
  expect(after('a: |\n  eins\n  zwei\nb: 1', 'a', text('eins\nzwei drei'))).toBe('a: |\n  eins\n  zwei drei\nb: 1')
  const place = note('a: Kaffee am Morgen')
  expect(setValue(place, get(place, 'a'), 'Kaffee am frühen Morgen', 'text')).toEqual([{ from: 17, to: 17, insert: 'frühen ' }])
  const list = (...entries: Entry[]) => (t: string, p: Property) => setList(t, p, entries)
  const v = (value: Simple) => ({ value })
  expect(after('a:\n  - x # hier\n  # davor\n  - y\nb: 1', 'a', list(0, 1, v('z')))).toBe('a:\n  - x # hier\n  # davor\n  - y\n  - z\nb: 1')
  expect(after('a:\n- x\n- y', 'a', list(1))).toBe('a:\n- y')
  expect(after('a:\n- x\nb: 1', 'a', list(0, v('[[B]]')))).toBe('a:\n- x\n- "[[B]]"\nb: 1')
  expect(after('a:\n  - x\nb: 1', 'a', list())).toBe('a: []\nb: 1')
  expect(after('a: []\nb: 1', 'a', list(v('x')))).toBe('a:\n  - x\nb: 1')
  expect(after('a:\nb: 1', 'a', list(v('x')))).toBe('a:\n  - x\nb: 1')
  expect(after("a: ['x', y] # da", 'a', list(0, 1, v('u, v')))).toBe("a: ['x', y, \"u, v\"] # da")
  expect(after('tags: a, b', 'tags', list(0, 1, v('c')))).toBe('tags:\n  - a\n  - b\n  - c')
  expect(after('a: 1\nb: 2', 'a', (t, p) => renameProperty(t, p, 'Zahl'))).toBe('Zahl: 1\nb: 2')
  expect(after('a:\n  - 1\nb: 2', 'a', (t, p) => removeProperty(t, p, readProperties(t)!))).toBe('b: 2')
  const single = note('a: 1')
  expect(apply(single, removeProperty(single, get(single, 'a'), readProperties(single)!))).toBe('Text\n')
  expect(apply('Text', addProperty('Text', 'neu'))).toBe('---\nneu:\n---\nText')
  expect(apply(single, addProperty(single, 'neu', 'checkbox'))).toBe(note('a: 1\nneu: false'))
})

test('turns a value into another kind only if that makes sense', () => {
  const to = (yaml: string, kind: Kind) => after(yaml, 'a', (t, p) => { const value = convert(p, kind); return value === undefined ? [{ from: 4, to: 4, insert: 'geht nicht: ' }] : setKind(t, p, kind, value) })
  expect(to('a: 3', 'text')).toBe('a: "3"')
  expect(to('a: "3,5"', 'number')).toBe('a: 3.5')
  expect(to('a: Tee', 'number')).toBe('geht nicht: a: Tee')
  expect(to('a: "[[Tee]]"', 'list')).toBe('a:\n  - "[[Tee]]"')
  expect(to('a:\n  - x\n  - y', 'text')).toBe('a: x, y')
  expect(to('a: 6.5.2024', 'date')).toBe('a: 2024-05-06')
  expect(to('a: 2024-05-06', 'text')).toBe('a: "2024-05-06"')
  expect(to('a: 2024-05-06', 'datetime')).toBe('a: 2024-05-06T00:00')
  expect(to('a: ja', 'checkbox')).toBe('a: true')
  expect(to('a:', 'list')).toBe('a: []')
})

test('whatever is written is read again, and nothing else changes', () => {
  let seed = 7
  const random = (n: number) => { seed = Math.imul(seed ^ seed >>> 15, seed | 1) + 0x6d2b79f5 | 0; return (seed >>> 8) % n }
  const pieces = ['a', 'Ä', ' ', ':', ': ', '#', ' #', '"', "'", '[', ']', '[[', ']]', ',', '-', '- ', '1', '.', 'true', 'null', '~', '\\', '{', '}', '😀', '&', '*', '!', '|', '>', '%', '@', '`', '?', '---', '2024-05-06', '\u00a0']
  const word = () => Array.from({ length: random(6) }, () => pieces[random(pieces.length)]).join('')
  let text = note('erste: x\nzweite:\n  - a # Hinweis\n  - b\ndritte: [a, b]\nvierte:')
  for (let i = 0; i < 2500; i++) {
    const all = readProperties(text)!
    const p = all[random(all.length)]
    const listed = ['zweite', 'dritte'].includes(p.key)
    const now: Simple | Simple[] = listed ? Array.from({ length: random(4) }, () => word() || 'leer') : random(9) ? word() + (random(5) ? '' : `\n${word()}`) : random(100) - 50
    const changed = apply(text, listed ? setList(text, p, (now as Simple[]).map(value => ({ value }))) : setValue(text, p, now as Simple, typeof now === 'number' ? 'number' : 'text'))
    const yaml = parse(changed.slice(4, changed.lastIndexOf('\n---\nText') + 1))
    const before = parse(text.slice(4, text.lastIndexOf('\n---\nText') + 1))
    expect(yaml, changed).toEqual({ ...before, [p.key]: now === '' ? null : typeof now === 'string' && yaml[p.key] === `${now}\n` ? `${now}\n` : now })
    const found = get(changed, p.key)
    expect(found.value, changed).toEqual(yaml[p.key])
    if (typeof now === 'string' && now) expect(found.kind, changed).toBe('text')
    text = changed
  }
})
