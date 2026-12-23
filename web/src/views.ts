import { Facet } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import * as Y from 'yjs'

// What the editor and everything drawn inside of it share.

export type Mode = 'inline' | 'sheet'
/** Where a link leads: to a note, to a heading in it, into the web, or to all notes with a tag. */
export interface Target { name: string; anchor: string; url?: string; tag?: string }
/** A place in a note that was searched for. */
export interface Hit { from: number; to: number }
export const settings = {
  mode: 'inline' as Mode,
  openSheet: (_target: string) => {},
  /** `view` is the editor the link is in, `aside` asks for another tab. */
  openLink: (_target: Target, _view: EditorView, _aside: boolean) => {},
  /** Opens a note, at a heading or a place in it. What was found there is marked for a moment. */
  openNote: async (_id: string, _to?: string | number, _hits?: Hit[]) => {},
  /** Makes a note, or opens the one that has this name already. */
  addNote: async (_name: string) => {},
  /** Shows an attachment. `edit` leads to the place in the note where it is embedded. */
  openFile: (_target: Target, _edit?: () => void) => {},
  tooLarge: () => {}
}

/** What an editor shows and where it stands. */
export interface Host {
  text?: Y.Text
  /** The same as long as the page is built the same way. */
  place: string
  embed: boolean
  /** It shows a base: which of its views, and the note it is embedded in. */
  base?: { view: string; self?: Y.Text }
}
export const host = Facet.define<Host, Host>({ combine: all => all[0] ?? { place: '', embed: false } })

/** All open editors with the text they show, so the page can check that they agree. */
export const live = new Map<EditorView, Y.Text>()

/**
 * The editors around this one look first how high it is now. Otherwise they would move the page once more.
 * Being asked to measure something also makes CodeMirror correct the place after it has drawn more lines, which it forgets otherwise.
 */
export const measure = (view: EditorView) => view.requestMeasure({
  key: measure,
  read() { for (const [outer] of live) if (outer !== view && outer.dom.contains(view.dom)) (outer as unknown as { measure: () => void }).measure() }
})
