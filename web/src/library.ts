import { DateValue, FileLike, fromProperty, LinkValue, ObjectValue, property, Value } from './expression'
import { FileInfo, files, findFile } from './files'
import { Content, known, linkingTo } from './index'
import { findNote, nameKey, stem } from './notes'
import { valuesOf, isListKey, Property } from './properties'
import { Note } from './sync'

// All notes and attachments as a base sees them.

const parts = (path: string) => {
  const name = path.split('/').pop()!
  const dot = name.lastIndexOf('.')
  return { name, folder: path.slice(0, -name.length - 1), basename: dot > 0 ? name.slice(0, dot) : name, ext: dot > 0 ? name.slice(dot + 1) : '' }
}
const time = (ms: number) => ms ? new DateValue(ms, true) : null
const valueIn = (p: Property) => p.kind === 'raw' ? '…' : isListKey(p.key) ? valuesOf(p) : p.value

export interface Library { all: FileLike[]; find: (target: string) => FileLike | undefined; of: (note: Note | undefined) => FileLike | undefined }
/** As everything is at this moment. */
export function library(): Library {
  const byNote = new Map<Note, FileLike>(), byFile = new Map<FileInfo, FileLike>()
  const find = (target: string): FileLike | undefined => {
    const note = findNote(target)
    if (note) return byNote.get(note)
    const file = findFile(target)
    return file && byFile.get(file)
  }
  const link = (target: string) => new LinkValue(target, undefined, find(target.split('#')[0]))
  const backlinks = (to: FileLike) => linkingTo(to.path, name => find(name) === to).filter(({ from }) => byNote.get(from) !== to).map(({ from }) => link(stem(from.path)))

  const ofNote = (note: Note, content: Content): FileLike => {
    let read: Record<string, Value> | undefined
    const properties = () => read ??= Object.fromEntries(content.properties.map(p => [p.key, fromProperty(valueIn(p), find)]))
    let tags: string[] | undefined
    const links = (embed: boolean) => content.links.filter(l => l.name && l.embed === embed).map(l => link(l.name + (l.anchor && `#${l.anchor}`)))
    const self: FileLike = {
      path: note.path,
      field(name) {
        switch (name) {
          case 'name': case 'folder': case 'basename': case 'ext': return parts(note.path)[name]
          case 'path': return note.path
          case 'size': return new Blob([content.text]).size
          case 'ctime': return time(note.created)
          case 'mtime': return time(note.edited)
          case 'tags': return [...new Map(content.tags.map(t => [nameKey(t.name), `#${t.name}`])).values()]
          case 'links': return links(false)
          case 'embeds': return links(true)
          case 'backlinks': return backlinks(self)
          case 'properties': return new ObjectValue(properties())
        }
      },
      properties,
      property: name => property(properties(), name),
      hasTag: wanted => (tags ??= content.tags.map(t => nameKey(t.name))).length > 0 && wanted.some(w => { const key = nameKey(w.replace(/^#/, '')); return tags!.some(t => t === key || t.startsWith(`${key}/`)) }),
      hasLink(to) {
        const target = to instanceof LinkValue ? to.file ?? to.target : typeof to === 'string' ? find(to.replace(/^\[\[|\]\]$/g, '').split(/[#|]/)[0]) ?? to : to
        return typeof target === 'string' ? content.links.some(l => nameKey(l.name) === nameKey(target)) : target !== null && content.links.some(l => l.name && find(l.name) === target)
      }
    }
    return self
  }
  const ofFile = (file: FileInfo): FileLike => {
    const self: FileLike = {
      path: file.path,
      field(name) {
        switch (name) {
          case 'name': case 'folder': case 'basename': case 'ext': return parts(file.path)[name]
          case 'path': return file.path
          case 'size': return file.size
          // Nobody knows when it was made.
          case 'ctime': return null
          case 'mtime': { const [, at] = /^[\da-f]+-([\da-f]+)$/.exec(file.v) ?? []; return at ? time(Number(BigInt(`0x${at}`) / 1_000_000n)) : null }
          case 'tags': case 'links': case 'embeds': return []
          case 'backlinks': return backlinks(self)
          case 'properties': return new ObjectValue({})
        }
      },
      properties: () => ({}), property: () => null, hasTag: () => false, hasLink: () => false
    }
    return self
  }
  for (const [note, content] of known) byNote.set(note, ofNote(note, content))
  for (const file of files.values()) byFile.set(file, ofFile(file))
  return { all: [...byNote.values(), ...byFile.values()], find, of: note => note && byNote.get(note) }
}
