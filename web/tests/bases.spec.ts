import { readBase, runView } from '../src/base'
import { calculate, DateValue, FileLike, fromProperty, property, readExpression, toText, Value, Wrong } from '../src/expression'
import { expect, test } from './fixture'

// What a base understands. Without a page, so once is enough.
test.skip(({ isMobile }) => isMobile)

/** A note that has only what is asked for here. */
function note(path: string, properties: Record<string, unknown> = {}, tags: string[] = [], links: string[] = []): FileLike {
  const own = () => Object.fromEntries(Object.entries(properties).map(([k, v]) => [k, fromProperty(v, find)]))
  const self: FileLike = {
    path, properties: own,
    field: name => new Map(Object.entries({ name: path.split('/').pop()!, basename: path.split('/').pop()!.replace(/\.\w+$/, ''), folder: path.split('/').slice(0, -1).join('/'), ext: 'md', tags, mtime: new DateValue(1000, true) } as Record<string, Value>)).get(name),
    property: name => property(own(), name),
    hasTag: wanted => wanted.some(w => tags.includes(w)),
    hasLink: to => links.some(l => find(l) === to)
  }
  return self
}
const notes = [
  note('Tee.md', { Art: 'Getränk', Note: 2, Am: '2024-05-06', Thema: ['[[Pause]]', 'x'], Leer: null }, ['heiß'], ['Pause']),
  note('Küche/Kaffee.md', { Art: 'Getränk', Note: 10, Am: '2024-05-04', Thema: ['[[Pause|Ruhe]]'], 'Mit Leerzeichen': 'ja' }, ['heiß']),
  note('Küche/Alt/Brot.md', { Art: 'Essen', Wert: 1.5 }),
  note('Pause.md')
]
const find = (target: string) => notes.find(n => n.path === `${target}.md` || n.path.endsWith(`/${target}.md`))
const world = { file: notes[0], self: notes[3], formula: () => null, find }
const run = (source: string) => { const v = calculate(readExpression(source), world); return v instanceof DateValue || typeof v === 'object' && v !== null && !Array.isArray(v) ? toText(v) : Array.isArray(v) ? v.map(toText) : v }

test('calculates', () => {
  const all: [string, unknown][] = [
    ['1 + 2 * 3 - 4 / 2', 5], ['(1 + 2) * 3 % 5', 4], ['-Note + 3', 1], ['"a" + 1', 'a1'], ['1 / 0', null], ['Leer + 1', null],
    ['Note > 1 && Art == "Getränk"', true], ['!(Note >= 2) || false', false], ['Art != \'Essen\'', true], ['note["Art"].lower()', 'getränk'], ['art', 'Getränk'],
    ['Leer.isEmpty()', true], ['Leer == ""', true], ['GibtEsNicht.contains("x")', false], ['Note.toFixed(2)', '2.00'], ['(2.345).round(1)', 2.3], ['"abc".length', 3], ['[1, 2, 3][1]', 2],
    ['if(Note > 5, "gut", "naja")', 'naja'], ['if(Leer, 1)', null], ['min(3, 1, 2) + max([4, 5])', 6],
    ['Am < date("2024-06-01")', true], ['Am == "2024-05-06"', true], ['Am + "1M"', '2024-06-06'], ['date("2024-01-31") + "1 month"', '2024-02-29'], ['Am - date("2024-05-01")', 5 * 864e5], ['(Am - date("2024-05-01")).days', 5],
    ['Am - date("2024-05-01") > "4d"', true], ['Am.year', 2024], ['Am.format("DD.MM.YYYY")', '06.05.2024'], ['today() <= now()', true], ['date("quatsch")', null],
    ['Thema.contains(link("Pause"))', true], ['Thema.contains("[[Pause]]")', true], ['Thema.contains(this)', true], ['Thema[0].asFile() == this.file', true], ['Thema.length', 2],
    ['[3, 1, 2].sort().map(value * 2).filter(value > 2).join("-")', '4-6'], ['[1, 2, 3].reduce(acc + value, 0)', 6], ['[1, 1, 2].unique().length', 2],
    ['"a,b".split(",")', ['a', 'b']], ['/^T/.matches(file.name)', true], ['"a/b".replace(/\\//, "-")', 'a-b'], ['6 / 2 / 3', 1],
    ['file.name', 'Tee.md'], ['file.hasTag("kalt", "heiß")', true], ['file.hasLink(this.file)', true], ['file.hasLink(this)', true], ['file.inFolder("Küche")', false], ['file.hasProperty("art")', true],
    ['this.file.name', 'Pause.md'], ['this.Art', null], ['Note.isType("number")', true], ['"Zwei\\nZeilen"', 'Zwei\nZeilen'], ['Mitternacht', null]
  ]
  for (const [source, value] of all) expect(run(source), source).toEqual(value)
})

test('says what is wrong with an expression', () => {
  for (const [source, part] of [['taggedWith(file, "x")', '„taggedWith“ kennt Vault noch nicht'], ['Art.zaubern()', '„zaubern“ kennt'], ['Art == "x', 'Anführungszeichen'], ['(Art', 'fehlt „)“'], ['Art ==', 'Am Ende fehlt'], ['Art Note', '„Note“ gehört hier nicht hin'], ['§', '„§“'], ['a.', 'fehlt ein Name'], ['(((('.repeat(100), 'verschachtelt'], ['', 'nichts']]) {
    let message = ''
    try { readExpression(source) } catch (error) { expect(error).toBeInstanceOf(Wrong); message = (error as Error).message }
    expect(message, source).toContain(part)
  }
  // What comes from every object has no meaning here.
  for (const source of ['constructor', 'Art.constructor', 'note["__proto__"]', 'file.constructor']) expect(run(source), source).toBeNull()
  for (const source of ['constructor("x")', 'Art.constructor()']) expect(() => readExpression(source), source).toThrow(Wrong)
})

const show = (yaml: string, view = 0) => {
  const base = readBase(yaml)
  return runView(base, base.views[view], notes, notes[3], find).map(g => [g.value === undefined ? '' : g.value === null ? 'ohne' : toText(g.value), ...g.rows.map(r => r.file.path.split('/').pop()!.replace('.md', ''))])
}
test('filters, sorts and groups', () => {
  expect(show('')).toEqual([['', 'Brot', 'Kaffee', 'Pause', 'Tee']])
  expect(show('filters: Art == "Getränk"\nviews:\n  - type: table\n    sort:\n      - property: Note\n        direction: DESC')).toEqual([['', 'Kaffee', 'Tee']])
  expect(show('filters:\n  and:\n    - file.inFolder("Küche")\n    - or:\n        - Art == "Essen"\n        - not:\n            - file.hasTag("heiß")')).toEqual([['', 'Brot']])
  expect(show('filters:\n  or: []\nviews:\n  - type: table\n    filters:\n      not:\n        - file.inFolder("Küche")\n        - file.name == "Pause.md"')).toEqual([['', 'Tee']])
  // Empty values last, in both directions.
  expect(show('views:\n  - type: table\n    sort:\n      - property: note.Note\n        direction: ASC')).toEqual([['', 'Tee', 'Kaffee', 'Brot', 'Pause']])
  expect(show('views:\n  - type: table\n    sort:\n      - property: Note\n        direction: DESC\n    limit: 3')).toEqual([['', 'Kaffee', 'Tee', 'Brot']])
  expect(show('views:\n  - type: table\n  - type: table\n    groupBy:\n      property: Art\n      direction: DESC', 1)).toEqual([['Getränk', 'Kaffee', 'Tee'], ['Essen', 'Brot'], ['ohne', 'Pause']])
  expect(show('filters: file.hasLink(this.file)')).toEqual([['', 'Tee']])
})

test('reads views, columns and formulas, also with things nobody needs', () => {
  const base = readBase(`Entries: "x"
formulas:
  Doppelt: Note * 2
  Kreis: formula.Kreis + 1
  Kaputt: Note *
properties:
  note.Note:
    displayName: Bewertung
  file.name:
    displayName: Getränk
views:
  - type: cards
    name: Bilder
    image: note.Bild
    cardSize: 120
    order: [file.name, Note, formula.Doppelt, formula.Kreis, file.mtime]
    columnSize:
      note.Note: 90
      formula.Entries: 100
    sort: []
  - type: map
    order: [formula.Fehlt, file.quatsch, Mit Leerzeichen]
    summaries:
      Note: Sum
`)
  const [cards, map] = base.views
  expect(cards.columns.map(c => [c.id, c.label])).toEqual([['file.name', 'Getränk'], ['note.Note', 'Bewertung'], ['formula.Doppelt', 'Doppelt'], ['formula.Kreis', 'Kreis'], ['file.mtime', 'Geändert']])
  expect([cards.name, cards.cards, cards.cardSize, cards.widths.get('note.Note')]).toEqual(['Bilder', true, 120, 90])
  expect(cards.hints).toEqual(['Formel „Kaputt“: Am Ende fehlt etwas.'])
  const tea = runView(base, cards, notes, undefined, find)[0].rows.find(r => r.file.path === 'Tee.md')!
  expect(tea.values.slice(0, 4).map(toText)).toEqual(['Tee.md', '2', '4', ''])
  expect(map.columns.map(c => c.label)).toEqual(['Mit Leerzeichen'])
  expect(map.hints.join(' ')).toMatch(/„map“ kennt Vault noch nicht.*Zusammenfassungen.*„Fehlt“ gibt es nicht.*„file.quatsch“ kennt/)
})

test('shows nothing rather than too much when a filter is not understood', () => {
  const [view] = readBase('filters: file.zaubern()\nviews:\n  - type: table').views
  expect(view.wrong).toBe('Filter „file.zaubern()“: Die Funktion „zaubern“ kennt Vault noch nicht.')
  expect(readBase('filters:\n  xor:\n    - a').views[0].wrong).toContain('„xor“')
  for (const source of ['nur Text', '- a', 'a: "x', 'views:\n  - type: table\n   name: x']) expect(() => readBase(source), source).toThrow(Wrong)
  expect(() => readBase('views: []\na: b: c')).toThrow(/^Zeile 2 /)
})
