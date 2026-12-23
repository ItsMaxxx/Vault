import { EditorView } from '@codemirror/view'
import * as Y from 'yjs'

// What the editor and everything drawn inside of it share.

export type Mode = 'inline' | 'sheet'
/** Where a link leads: to a note, to a heading in it, or into the web. */
export interface Target { name: string; anchor: string; url?: string }
export const settings = {
  mode: 'inline' as Mode,
  openSheet: (_target: string) => {},
  /** `view` is the editor the link is in, `aside` asks for another tab. */
  openLink: (_target: Target, _view: EditorView, _aside: boolean) => {},
  /** Shows an attachment. `edit` leads to the place in the note where it is embedded. */
  openFile: (_target: Target, _edit?: () => void) => {},
  tooLarge: () => {}
}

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
