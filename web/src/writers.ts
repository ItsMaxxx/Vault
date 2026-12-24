import * as Y from 'yjs'
import { get } from './server'
import { Note, textOf } from './sync'

// Who wrote what. The server knows it by the numbers Yjs gives to letters, only this device knows where in the text they are.

export interface By { source: string; device?: string | null; offline?: boolean }
interface Author extends By { client: number; start: number; until: number; at: number }
/** Part of a text that somebody wrote in one go. */
export interface Written { from: number; to: number; who: string; at: number }

/** Without a login there are no names, and then nothing is said that everybody knows. */
export function writer({ source, device, offline }: By, unnamed = ''): string {
  const name = source === 'folder' ? 'im Ordner, außerhalb von Vault' : device === null ? 'ein früheres Gerät' : device ?? unnamed
  return [name, offline ? 'ohne Verbindung' : ''].filter(Boolean).join(', ')
}

/** The text of a note now, and who wrote its parts, in their order. What the server does not know is missing. */
export function textAndWriters(note: Note): { text: string; writers: () => Promise<Written[] | undefined> } {
  const text = textOf(note)
  const spans: { client: number; clock: number; from: number; length: number }[] = []
  let from = 0
  for (let item = text._start; item; item = item.right) {
    if (item.deleted || !(item.content instanceof Y.ContentString)) continue
    spans.push({ client: item.id.client, clock: item.id.clock, from, length: item.length })
    from += item.length
  }
  return {
    text: text.toString(),
    async writers() {
      const authors: Author[] | undefined = await (await get(`docs/${note.id}/authors`))?.json()
      if (!authors) return
      const byClient = Map.groupBy(authors, a => a.client)
      return spans.flatMap(({ client, clock, from, length }) => (byClient.get(client) ?? [])
        .filter(a => a.until > clock && a.start < clock + length)
        .map(a => ({
          from: from + Math.max(a.start - clock, 0), to: from + Math.min(a.until - clock, length), at: a.at,
          who: a.source === 'server' ? `${writer(a, 'Vault')} (automatisch)` : writer(a, 'in Vault')
        })))
    }
  }
}
