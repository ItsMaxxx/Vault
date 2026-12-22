import * as Y from 'yjs'

/** Every note is one Y.Doc; all editors showing a note share its text. */
const files = import.meta.glob('../demo/*.md', { query: '?raw', import: 'default', eager: true }) as Record<string, string>
const texts = new Map<string, Y.Text>()

function add(name: string, content: string) {
  const text = new Y.Doc().getText('content')
  text.insert(0, content.replace(/\r\n/g, '\n'))
  texts.set(name.toLowerCase(), text)
  names.push(name)
}

export const names: string[] = []
for (const [path, content] of Object.entries(files)) add(path.split('/').pop()!.replace(/\.md$/, ''), content)

// The largest real page has 78 embeds of 70 notes, so the speed test has the same shape.
for (let i = 1; i <= 70; i++) {
  add(`Baustein ${i}`, `## Kurz\nBaustein ${i} in einem Satz.\n\n## Erklärung\n${'Ein Absatz mit etwas Text zum Messen. '.repeat(12)}\n\n- Punkt eins\n- Punkt zwei\n`)
}
add('Großtest (78 Embeds)', Array.from({ length: 78 }, (_, i) => `# Abschnitt ${i + 1}\n![[Baustein ${(i % 70) + 1}]]\n`).join('\n'))

export const pages = names.filter(n => !n.startsWith('Baustein '))
export const getNote = (name: string) => texts.get(name.trim().toLowerCase())
