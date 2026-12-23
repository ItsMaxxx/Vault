import { Text } from '@codemirror/state'
import { SyntaxNode } from '@lezer/common'
import { fileName, findFile, listed } from './files'
import { noteTarget, wikiParts } from './links'
import { formula } from './math'
import { findNote } from './notes'
import { isPicture, picture, pictureSize } from './pictures'
import { tagName } from './tags'
import { Target } from './views'

// Draws Markdown as elements. Everything goes through `createElement` and text, never as HTML, so a note cannot bring its own.

/** Other files than notes. Of these endings also one that does not exist, so that nobody takes it for a missing note. */
const FILE = /\.(png|jpe?g|gif|webp|svg|bmp|avif|heic|pdf|mp[34]|m4a|wav|ogg|webm|mov|canvas|docx?|xlsx?|pptx?|zip|txt|csv)$/i
export const isFile = (name: string) => !findNote(name) && (FILE.test(name) || findFile(name) !== undefined)

/** Only addresses that open a page or a program for writing, never `javascript:`. */
export function webAddress(url: string): string | null {
  if (/^(https?|mailto|tel|obsidian):/i.test(url)) return url
  return /^www\./i.test(url) ? `https://${url}` : /^[^\s@/:]+@[^\s@/:]+$/.test(url) ? `mailto:${url}` : null
}

/** What a link element needs so that a click on it finds its way, see `linkAt`. Null if it leads nowhere. */
export function linkAttributes({ name, anchor, url, tag }: Target): Record<string, string> {
  if (tag) return { class: 'link tag', role: 'link', 'data-tag': tag }
  if (url) return { class: 'link web', role: 'link', 'data-url': url, title: url }
  const missing = name && !findNote(name) && !(isFile(name) && (!listed || findFile(name)))
  return { class: missing ? 'link missing' : 'link', role: 'link', 'data-name': name, 'data-anchor': anchor }
}
export function targetOf(element: HTMLElement): Target {
  const { name = '', anchor = '', url, tag } = element.dataset
  return { name, anchor, url, tag }
}

/** Where `[text](target)` leads. */
export function markdownTarget(target: string): Target | null {
  const inner = target.replace(/^<|>$/g, '')
  const url = webAddress(inner)
  return url ? { name: '', anchor: '', url } : noteTarget(inner)
}

/** The address of `[text](address)`. The text may be an address, too, but it leads nowhere by itself then. */
export function linkUrl(link: SyntaxNode): SyntaxNode | undefined {
  const end = link.getChildren('LinkMark')[1]
  return end && link.getChildren('URL').find(url => url.from >= end.to)
}
export function insideLink(node: SyntaxNode): boolean {
  for (let up = node.parent; up; up = up.parent) if ((up.name === 'Link' || up.name === 'Image') && linkUrl(up)) return true
  return false
}

/** A file that a note shows in its text: `![[picture.png|200]]` or `![text|200](picture.png)`. */
export interface Embedded { name: string; anchor: string; label: string }
export function embeddedFile(doc: Text, node: { name: string; from: number; to: number; node: SyntaxNode }): Embedded | null {
  const source = doc.sliceString(node.from, node.to)
  if (source[0] !== '!') return null
  if (node.name === 'WikiLink') {
    const inner = source.slice(3, -2)
    const { name, anchor, label } = wikiParts(inner)
    return isFile(name) ? { name, anchor, label: label < 0 ? '' : inner.slice(label) } : null
  }
  const target = imageTarget(doc, node.node)
  if (!target || target.url || !isFile(target.name)) return null
  return { ...target, label: imageLabel(doc, node.node) }
}
/** Where `![text](target)` leads. */
export function imageTarget(doc: Text, node: SyntaxNode): Target | null {
  const url = linkUrl(node)
  return url ? markdownTarget(doc.sliceString(url.from, url.to)) : null
}
export function imageLabel(doc: Text, node: SyntaxNode): string {
  const [open, close] = node.getChildren('LinkMark')
  return doc.sliceString(open.to, close.from)
}
/** Draws it: a picture as it is, anything else as a button that opens it. */
export function renderFile({ name, anchor, label }: Embedded, changed: () => void, edit?: () => void): HTMLElement {
  if (isPicture(name)) return picture(name, pictureSize(label), changed, edit)
  const words = label && !pictureSize(label) ? label : [fileName(name), anchor.replace(/^page=/, 'Seite ')].filter(Boolean).join(' › ')
  const attributes = linkAttributes({ name, anchor })
  return element('span', { ...attributes, class: `${attributes.class} file` }, words)
}

const WORDS = /\[\[([^[\]\n]+)\]\]|https?:\/\/[^\s<>"]+/g
/** A text outside of a note, like the value of a property, with its links. */
export function renderWords(text: string): (string | Node)[] {
  const out: (string | Node)[] = []
  let at = 0
  for (const found of text.matchAll(WORDS)) {
    if (found.index > at) out.push(text.slice(at, found.index))
    at = found.index + found[0].length
    if (!found[1]) { out.push(element('span', linkAttributes({ name: '', anchor: '', url: found[0] }), found[0])); continue }
    const { name, anchor, label } = wikiParts(found[1])
    out.push(element('span', linkAttributes({ name, anchor }), label >= 0 ? found[1].slice(label) : linkText(name, anchor)))
  }
  if (at < text.length) out.push(text.slice(at))
  return out
}
export const hasLinks = (text: string) => text.search(WORDS) >= 0

/** What a link without a text of its own shows: `Tee > Sorten`. */
export const linkText = (name: string, anchor: string) => [name, ...anchor.split('#')].filter(Boolean).join(' › ')

export const WRAPPERS: Record<string, string> = { Emphasis: 'em', StrongEmphasis: 'strong', Strikethrough: 's', Highlight: 'mark', InlineCode: 'code' }
/** Tags that only change how a text looks. */
export const PLAIN_TAGS = /^<(\/?)(u|ins|b|strong|i|em|s|del|sub|sup|mark|small|kbd)\s*>$/i
export const BREAK = /^<br\s*\/?>$/i

export function element(tag: string, attributes: Record<string, string> = {}, text = '') {
  const e = document.createElement(tag)
  e.textContent = text
  for (const [name, value] of Object.entries(attributes)) e.setAttribute(name, value)
  return e
}

/** Draws what is inside of `node` between two places. */
export function renderInline(parent: HTMLElement, doc: Text, node: SyntaxNode, from: number, to: number, changed: () => void, macros: string) {
  let out = parent
  let pos = from
  const text = (end: number) => { if (end > pos) out.append(doc.sliceString(pos, end)); pos = Math.max(pos, end) }
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.to <= from || child.from >= to) continue
    text(child.from)
    const source = doc.sliceString(child.from, child.to)
    const { name } = child.type
    pos = child.to
    if (WRAPPERS[name]) {
      const e = element(WRAPPERS[name])
      renderInline(e, doc, child, child.from, child.to, changed, macros)
      out.append(e)
    } else if (name.endsWith('Mark') && name !== 'QuoteMark') continue
    else if ((name === 'WikiLink' || name === 'Image') && embeddedFile(doc, child)) out.append(renderFile(embeddedFile(doc, child)!, changed))
    else if (name === 'WikiLink') {
      const inner = source.replace(/^!?\[\[|\]\]$/g, '')
      const { name, anchor, label } = wikiParts(inner)
      const e = element('span', linkAttributes({ name, anchor }))
      e.textContent = label >= 0 && source[0] !== '!' ? inner.slice(label) : linkText(name, anchor)
      out.append(e)
    } else if (name === 'Link' && linkUrl(child)) {
      const target = markdownTarget(doc.sliceString(linkUrl(child)!.from, linkUrl(child)!.to))
      const e = element('span', target ? linkAttributes(target) : {})
      const marks = child.getChildren('LinkMark')
      renderInline(e, doc, child, marks[0].to, marks[1].from, changed, macros)
      out.append(e)
    } else if (name === 'URL' || name === 'Autolink') {
      const address = source.replace(/^<|>$/g, '')
      const url = insideLink(child) ? null : webAddress(address)
      const e = element('span', url ? linkAttributes({ name: '', anchor: '', url }) : {})
      e.textContent = address
      out.append(e)
    } else if (name === 'Tag' && !insideLink(child)) out.append(element('span', linkAttributes({ name: '', anchor: '', tag: tagName(source) }), source))
    else if (name === 'Math') {
      const size = source.startsWith('$$') ? 2 : 1
      out.append(formula(source.slice(size, -size), size === 2, changed, macros))
    } else if (name === 'Escape') out.append(source.slice(1))
    else if (BREAK.test(source)) out.append(element('br'))
    else if (PLAIN_TAGS.test(source)) {
      const [, closing, tag] = PLAIN_TAGS.exec(source)!
      if (!closing) { const e = element(tag.toLowerCase()); out.append(e); out = e }
      else if (out !== parent && out.localName === tag.toLowerCase()) out = out.parentElement!
      else out.append(source)
    } else out.append(source)
  }
  text(to)
}

/** Draws a table. Every cell knows in `data-at` where its text begins, counted from the start of the table. */
export function renderTable(doc: Text, table: SyntaxNode, changed: () => void, macros: string): HTMLElement {
  const align = doc.sliceString(table.getChild('TableDelimiter')!.from, table.getChild('TableDelimiter')!.to)
    .replace(/^[\s>]*\|?|\|\s*$/g, '').split('|').map(cell => /^\s*:.*:\s*$/.test(cell) ? 'center' : /:\s*$/.test(cell) ? 'right' : '')
  const dom = element('table')
  for (let row = table.firstChild; row; row = row.nextSibling) {
    if (row.name !== 'TableHeader' && row.name !== 'TableRow') continue
    const tr = element('tr')
    // An empty cell is only the space between two marks.
    const cells: { node?: SyntaxNode; at: number }[] = []
    let at = row.from
    let node: SyntaxNode | undefined
    let first = true
    for (let child = row.firstChild; child; child = child.nextSibling) {
      if (child.name === 'TableCell') node = child
      if (child.name !== 'TableDelimiter') continue
      if (!first || node) cells.push({ node, at: node?.from ?? Math.min(at + 1, child.from) })
      first = false
      at = child.to
      node = undefined
    }
    if (node) cells.push({ node, at: node.from })
    // Markdown leaves out what is beyond the last column. A note is no place for text that nobody sees.
    for (let i = 0; i < Math.max(align.length, cells.length); i++) {
      const cell = cells[i]
      const td = element(row.name === 'TableHeader' ? 'th' : 'td')
      td.dataset.at = String((cell?.at ?? row.to) - table.from)
      if (align[i]) td.style.textAlign = align[i]
      if (cell?.node) renderInline(td, doc, cell.node, cell.node.from, cell.node.to, changed, macros)
      tr.append(td)
    }
    dom.append(tr)
  }
  return dom
}
