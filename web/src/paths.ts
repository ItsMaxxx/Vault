// What the path of a note says about it. Nothing here needs a browser.

/** Names are equal if they differ only in case or in how accents are composed. */
export const nameKey = (s: string) => s.normalize('NFC').toLowerCase()
export const stem = (path: string) => path.replace(/\.md$/i, '')
/** A table made of notes, as Obsidian calls it. It is kept like a note, but its name always shows what it is. */
export const isBase = (path: string) => /\.base$/i.test(path)
/** The path that belongs to the name somebody has typed. */
export const pathOf = (name: string) => isBase(name) ? name.replace(/\.base$/i, '.base') : `${stem(name)}.md`
export const baseName = (path: string) => stem(path).split('/').pop()!
export const folderOf = (path: string) => path.split('/').slice(0, -1).join(' / ')
