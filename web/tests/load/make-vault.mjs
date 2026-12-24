// Makes a vault of invented German notes for the load test: node make-vault.mjs <folder> <number of notes> [seed]
// The same arguments always give the same files.
import { existsSync, readdirSync } from 'node:fs'
import { mkdir, utimes, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const words = text => text.trim().split(/\s+/)
const FIRST = words(`Garten Tee Küchen Wander Lese Musik Winter Sommer Herbst Frühlings Reise Arbeits Haus Dach Keller Wasser Wind Sonnen Regen Nebel Wald Wiesen
  Fluss Hafen Insel Berg Tal Brücken Straßen Bahn Rad Schiffs Zug Karten Stadt Dorf Markt Brot Käse Apfel Birnen Kirsch Nuss Honig Kräuter Gewürz Suppen Kuchen
  Holz Stein Metall Glas Papier Farb Leder Woll Faden Knopf Werkzeug Schrauben Lampen Fenster Tür Möbel Regal Bücher Wörter Sprach Schreib Zeichen Bilder Foto
  Film Theater Bühnen Tanz Spiel Übungs Lern Schul Prüfungs Forschungs Labor Messungs Zahlen Daten Netz Speicher Geräte Strom Energie Wärme Kälte Licht Schatten
  Klang Ton Stimm Chor Orgel Geigen Trommel Vogel Bienen Fisch Pferde Katzen Hunde Schnecken Käfer Pilz Moos Farn Blüten Samen Wurzel Ernte Vorrats Vertrags
  Rechnungs Steuer Versand Kunden Team Projekt Ziel Zeit Wochen Monats Jahres Abend Morgen Nacht`)
const LAST = words(`die:planung der:plan die:liste das:buch die:karte der:kalender die:sammlung das:projekt die:idee der:bericht die:übersicht das:protokoll die:anleitung
  der:versuch die:beobachtung das:verzeichnis die:werkstatt der:kurs das:gespräch die:regel der:vorschlag das:modell die:methode der:ablauf das:lager die:prüfung
  der:entwurf das:muster die:ordnung der:beitrag das:rezept die:geschichte der:weg das:fest die:pflege der:bedarf das:gerät die:lösung der:fehler das:ergebnis
  die:frage der:grund das:beispiel die:grenze der:vergleich das:archiv die:gruppe der:raum das:werkzeug die:führung der:wechsel das:gefühl die:größe der:schlüssel`)
  .map(w => w.split(':'))
const ADJECTIVES = words(`kleine große neue alte schnelle ruhige einfache genaue offene geschützte günstige dünne kräftige süße bittere helle dunkle glatte raue frühe späte
  wichtige schöne häufige seltene vollständige übrige müßige gründliche natürliche künstliche nördliche südliche`)
const VERBS = words(`zeigt beschreibt verändert ergänzt erklärt verlangt öffnet schließt verbindet trennt prüft ordnet sammelt begleitet ersetzt verkürzt verlängert
  berührt unterstützt verhindert überrascht gehört genügt fehlt wächst entsteht verschwindet bleibt gelingt`)
const ADVERBS = words(`heute morgen gestern oft selten manchmal zuerst danach später bald gründlich langsam plötzlich natürlich vielleicht sicher außerdem trotzdem dafür
  draußen drinnen überall gemeinsam allein zunächst schließlich ungefähr genau übrigens`)
const TAGS = words(`idee offen wichtig später lesen Projekt/Garten Projekt/Umbau Projekt/Reise Projekt/Verein Thema/Küche Thema/Natur Thema/Technik Thema/Musik
  Thema/Sprache Thema/Geschichte Quelle/Buch Quelle/Vortrag Quelle/Gespräch Ort/Küste Ort/Gebirge Ort/Süden Status/Entwurf Status/fertig frühling herbst müßig`)
const HEADINGS = ['Kurz', 'Überblick', 'Ablauf', 'Hintergrund', 'Beispiele', 'Offene Fragen', 'Nächste Schritte', 'Material', 'Quellen', 'Erfahrungen', 'Zahlen', 'Grenzen']
const AREAS = ['Projekte', 'Wissen', 'Wissen', 'Wissen', 'Bereiche', 'Bücher', 'Rezepte', 'Reisen', 'Archiv', 'Archiv']
const STATES = ['offen', 'läuft', 'wartet', 'fertig']

/** Numbers that only look random (mulberry32). */
function random(seed) {
  let a = seed >>> 0
  const next = () => {
    a = a + 0x6d2b79f5 | 0
    let t = Math.imul(a ^ a >>> 15, 1 | a)
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t
    return ((t ^ t >>> 14) >>> 0) / 2 ** 32
  }
  return {
    next,
    below: n => Math.floor(next() * n),
    chance: p => next() < p,
    of: list => list[Math.floor(next() * list.length)],
    /** Most texts are short, a few are long. */
    size: () => Math.exp(Math.sqrt(-2 * Math.log(1 - next())) * Math.cos(2 * Math.PI * next()) * .85) * 2700
  }
}
const key = path => path.normalize('NFC').toLowerCase()
const DAY = 86_400_000

/** Notes that `measure.mjs` looks for. Nothing links to the second one, and about 200 notes to the hub, however many there are. */
export const MARKS = {
  small: 'Messung/Kleine Notiz.md', alone: 'Messung/Ohne Verweise.md', large: 'Messung/Große Notiz.md', page: 'Messung/Seite mit Einbettungen.md',
  hub: 'Messung/Viel verlinkt.md', base: 'Messung/Offene Projekte.base'
}
/** Words that no other word contains, and how many of 100,000 notes have them. */
const PLANTED = [['Quittenbrot', 20], ['Zimtstern', 500], ['Lavendelöl', 5000]]

export function plan(count, seed = 1) {
  const r = random(seed)
  const taken = new Set(), notes = []
  const compound = () => { const [, last] = r.of(LAST); return r.of(FIRST) + last }
  const add = note => {
    if (taken.has(key(note.path))) return false
    taken.add(key(note.path))
    const name = note.path.replace(/^.*\//, '').replace(/\.md$/, '')
    notes.push({ headings: HEADINGS.filter((_, i) => r.chance(i ? .3 : .5)), at: Date.UTC(2023, 0, 1) + r.below(1300 * DAY), size: r.size(), ...note, name })
    return true
  }
  add({ path: MARKS.small, size: 4000 })
  add({ path: MARKS.alone, size: 3000 })
  add({ path: MARKS.large, size: 150_000 })
  add({ path: MARKS.page, size: 3000, embeds: 25 })
  add({ path: MARKS.hub, size: 3000, headings: ['Kurz', 'Überblick'] })
  add({ path: MARKS.base, base: 'offen' })
  const folders = []
  for (let i = 0; i < Math.max(6, count / 45); i++) {
    // Every third one lies in another one.
    folders.push(folders.length > 9 && r.chance(.33) ? `${r.of(folders)}/${compound()}` : `${r.of(AREAS)}/${compound()}`)
  }
  for (const folder of folders) if (notes.length < count / 4 && r.chance(.5)) add({ path: `${folder}/Übersicht.md`, overview: true })
  for (let day = 0; day < count / 20 && day < 1200; day++) {
    const date = new Date(Date.UTC(2023, 0, 1) + day * DAY).toISOString().slice(0, 10)
    add({ path: `Tagebuch/${date.slice(0, 4)}/${date}.md`, at: Date.parse(date), daily: true })
  }
  for (let i = 1; i <= Math.min(20, 3 + count / 2500); i++) add({ path: `Tabellen/${compound()} ${i}.base`, base: i % 3 ? 'Ordner' : 'Tag', folder: r.of(folders) })
  while (notes.length < count) {
    // A few large folders and many small ones.
    const folder = folders[Math.floor(r.next() ** 1.6 * folders.length)]
    const [name, more] = [compound(), r.next()]
    const title = more < .25 ? name : more < .55 ? `${name} ${r.of(['im Süden', 'für Anfänger', 'am Abend', 'zu Hause', 'im Frühling', 'ohne Strom', 'mit Übung', 'auf Vorrat'])}`
      : more < .75 ? `${name} und ${compound()}` : more < .9 ? `${name} ${2 + r.below(60)}` : `Besprechung ${new Date(Date.UTC(2023, 0, 1) + r.below(1300 * DAY)).toISOString().slice(0, 10)} ${name}`
    add({ path: `${folder}/${title}.md`, size: r.chance(.0015) ? 100_000 + r.below(250_000) : r.size() })
  }
  return notes
}

/** The text of note number `i`. It does not depend on the order in which the notes are written. */
export function content(notes, names, i, seed = 1) {
  const note = notes[i], r = random(Math.imul(seed + 7, 0x9e3779b1) + Math.imul(i + 1, 0x85ebca6b))
  if (note.base) return base(note)
  const texts = notes.length - 1
  /** Some notes are linked from everywhere, most from their neighbours. */
  const other = () => {
    for (;;) {
      const how = r.next()
      const at = how < .55 ? i - 20 + r.below(41) : how < .8 ? 6 + Math.floor(r.next() ** 2.5 * (texts - 6)) : r.below(texts)
      const to = notes[Math.max(0, Math.min(texts, at))]
      if (to !== note && !to.base && to.path !== MARKS.alone) return to
    }
  }
  const target = to => names.get(key(to.name)) === 1 ? to.name : to.path.replace(/\.md$/, '')
  const link = () => {
    if (r.chance(.04)) return `[[${r.of(FIRST)}${r.of(LAST)[1]} fehlt noch]]`
    const to = r.chance(27 / notes.length) ? notes[4] : other(), how = r.next()
    return how < .6 ? `[[${target(to)}]]` : how < .85 || !to.headings.length ? `[[${target(to)}|${r.of(ADJECTIVES)} ${to.name.split(' ')[0]}]]` : `[[${target(to)}#${r.of(to.headings)}]]`
  }
  const noun = () => { const [article, last] = r.of(LAST); return `${article} ${r.chance(.7) ? r.of(FIRST) + last : last[0].toUpperCase() + last.slice(1)}` }
  const described = () => { const [article, name] = noun().split(' '); return `${article} ${r.of(ADJECTIVES)} ${name}` }
  const upper = text => text[0].toUpperCase() + text.slice(1)
  const sentence = () => {
    const how = r.next()
    const linked = r.chance(.11) ? `, siehe ${link()}` : r.chance(.03) ? ` #${r.of(TAGS)}` : ''
    if (how < .3) return `${upper(described())} ${r.of(VERBS)} ${r.of(ADVERBS)}${linked}.`
    if (how < .55) return `${upper(r.of(ADVERBS))} ${r.of(VERBS)} ${noun()}, und ${noun()} ${r.of(VERBS)} ${r.of(ADVERBS)}${linked}.`
    if (how < .75) return `Wenn ${described()} ${r.of(ADVERBS)} ${r.of(VERBS)}, dann ${r.of(VERBS)} **${noun().split(' ')[1]}** ${r.of(ADVERBS)}${linked}.`
    if (how < .9) return `Für ${1 + r.below(300)} von ${300 + r.below(900)} gilt: ${noun()} ${r.of(VERBS)} ${r.of(ADVERBS)}${linked}.`
    return `Warum ${r.of(VERBS)} ${described()} ${r.of(ADVERBS)}${linked}?`
  }
  const several = (n, make) => Array.from({ length: n }, make)
  const block = () => {
    const how = r.next()
    if (how < .6) return several(2 + r.below(5), sentence).join(' ')
    if (how < .8) return several(3 + r.below(6), () => `- ${r.chance(.25) ? `[${r.chance(.5) ? 'x' : ' '}] ` : ''}${sentence()}`).join('\n')
    if (how < .87) return several(2 + r.below(4), (_, n) => `${n + 1}. ${sentence()}`).join('\n')
    if (how < .93) return ['| Was | Wert | Anmerkung |', '| --- | --: | --- |', ...several(3 + r.below(6), () => `| ${noun().split(' ')[1]} | ${r.below(1000)} | ${r.of(ADJECTIVES)} |`)].join('\n')
    if (how < .97) return `> [!note] ${upper(r.of(ADVERBS))}\n> ${sentence()}\n> ${sentence()}`
    if (how < .99) return `\`\`\`\n${several(4, () => `${key(r.of(FIRST))} = ${r.below(500)}`).join('\n')}\n\`\`\``
    return `$$\n${'abc'[r.below(3)]}^2 + ${r.below(9)}x = ${r.below(99)}\n$$`
  }

  const out = []
  if (note.daily || r.chance(.6)) {
    const top = []
    if (r.chance(.7)) top.push(`tags: [${several(1 + r.below(3), () => r.of(TAGS)).join(', ')}]`)
    if (r.chance(.6)) top.push(`Status: ${r.of(STATES)}`)
    if (r.chance(.5)) top.push(`Datum: ${new Date(note.at).toISOString().slice(0, 10)}`)
    if (r.chance(.3)) top.push(`Wertung: ${1 + r.below(5)}`)
    if (r.chance(.15)) top.push('aliases:', `  - ${upper(r.of(ADJECTIVES))} ${r.of(FIRST)}${r.of(LAST)[1]}`)
    if (r.chance(.25)) top.push(`Gehört zu: "[[${target(other())}]]"`)
    if (r.chance(.2)) top.push(`Erledigt: ${r.chance(.5)}`)
    if (top.length) out.push(`---\n${top.join('\n')}\n---`)
  }
  if (r.chance(.4)) out.push(`# ${note.name}`)
  let length = out.join('').length
  const add = text => { out.push(text); length += text.length + 2 }
  if (note.overview) add(several(20 + r.below(40), () => `- ${link()}`).join('\n'))
  const embeds = note.embeds ?? (r.chance(.12) ? 1 + r.below(3) : r.chance(.004) ? 10 + r.below(30) : 0)
  for (let n = 0; n < embeds; n++) {
    const to = other()
    add(`### Baustein ${n + 1}\n![[${target(to)}${to.headings.length && r.chance(.5) ? `#${r.of(to.headings)}` : ''}]]`)
  }
  for (const [word, often] of PLANTED) if (r.chance(often / 100_000)) add(`Dazu passt ${word} besonders gut.`)
  // Large notes repeat the headings with a number.
  for (let round = 0, at = 0; length < note.size || at < note.headings.length; at++) {
    if (at < note.headings.length || length > note.size * (.3 + round * .1)) add(`## ${note.headings[at] ?? `Abschnitt ${++round}`}`)
    do add(block()); while (length < note.size * (at + 1) / (note.headings.length + 1))
  }
  return `${out.join('\n\n')}\n`
}

function base({ base, folder }) {
  const filters = base === 'offen' ? 'filters:\n  and:\n    - Status == "offen"\n    - file.hasTag("Projekt")'
    : base === 'Tag' ? 'filters: file.hasTag("Thema/Küche")' : `filters: file.inFolder("${folder}")`
  return `${filters}
views:
  - type: table
    name: Alle
    order:
      - file.name
      - Status
      - Wertung
      - Datum
      - file.folder
    sort:
      - property: Wertung
        direction: DESC
  - type: cards
    name: Karten
    order:
      - file.name
      - Status
`
}

export async function makeVault(folder, count, seed = 1) {
  if (existsSync(folder) && readdirSync(folder).length) throw new Error(`Not empty: ${folder}`)
  const notes = plan(count, seed)
  const names = new Map()
  for (const { name } of notes) names.set(key(name), (names.get(key(name)) ?? 0) + 1)
  for (const dir of new Set(notes.map(n => dirname(n.path)))) await mkdir(join(folder, dir), { recursive: true })
  let next = 0, bytes = 0
  await Promise.all(Array.from({ length: 16 }, async () => {
    while (next < notes.length) {
      const i = next++, text = content(notes, names, i, seed), file = join(folder, notes[i].path)
      bytes += Buffer.byteLength(text)
      await writeFile(file, text)
      await utimes(file, notes[i].at / 1000, notes[i].at / 1000)
    }
  }))
  return { notes: notes.length, bytes }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [folder, count, seed] = process.argv.slice(2)
  if (!folder || !(count >= 20)) throw new Error('node make-vault.mjs <folder> <number of notes, at least 20> [seed]')
  console.log(await makeVault(folder, Number(count), Number(seed ?? 1)))
}
