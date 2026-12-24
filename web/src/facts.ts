import { PartialParse, Tree } from '@lezer/common'
import { findLinks, frontMatter, Link } from './links'
import { insideLink, startTags, walk } from './markdown'
import { Property, readProperties } from './properties'
import { propertyAliases, tagName } from './tags'
import { Hit } from './views'

// What the text of a note says about it. The server runs the same code (server-facts.ts), so nothing here needs a browser.

export interface Place extends Link {
  /** The line around it, without marks. */
  line: string
}
export interface Tag extends Hit { name: string }
export interface Facts {
  links: Place[]
  tags: Tag[]
  aliases: string[]
  properties: Property[]
}

/** Looking for tags takes longest, so it can be done in pieces. Nothing if there is nothing to look for. */
export function startRead(text: string, base: boolean): PartialParse | undefined {
  const end = base ? 0 : tagsEnd(text)
  return end ? startTags(text.slice(0, end)) : undefined
}
/** `tree` is what `startRead` has led to. */
export function read(text: string, tree: Tree | null, base: boolean): Facts {
  // What stands there is the definition of a table, not a text with links and tags.
  if (base) return { links: [], tags: [], aliases: [], properties: [] }
  const top = frontMatter(text)
  return {
    links: readLinks(text, top), tags: tree ? readTags(text, tree) : [],
    aliases: propertyAliases(text.slice(0, top)), properties: top ? readProperties(text) ?? [] : []
  }
}
const MAY_BE_TAG = /(^|[\s|>])#[^\s#]/
/**
 * What is behind this has no tags and changes nothing before it, 0 if there are none at all. A tag may also begin a cell or a quote.
 * Below the YAML block an empty line ends whatever a tag can be in.
 */
function tagsEnd(text: string): number {
  const top = frontMatter(text)
  for (let at = text.lastIndexOf('#'); at >= top; at = at ? text.lastIndexOf('#', at - 1) : -1) {
    if (MAY_BE_TAG.test(text.slice(Math.max(0, at - 1), at + 2))) return at + /\n[ \t\r]*\n|$/.exec(text.slice(at))!.index
  }
  const yaml = text.slice(0, top)
  return MAY_BE_TAG.test(yaml) || /^tags?\s*:/im.test(yaml) ? top : 0
}
/** What the editor shows as a tag, and nothing else. */
function readTags(text: string, tree: Tree): Tag[] {
  const out: Tag[] = []
  walk(tree, 0, text.length, ({ name, from, to, node }) => {
    if (name === 'Tag' && !insideLink(node)) out.push({ from, to, name: tagName(text.slice(from, to)) })
  }, (from, to) => text.slice(from, to))
  return out
}
function readLinks(text: string, properties: number): Place[] {
  const lineOf = lines(text), propertyOf = propertyNames(text, lineOf)
  return findLinks(text).map(link => {
    const { from } = lineOf(link.from), { to: end } = lineOf(link.to)
    // Below a property only its name says what the link is there for.
    const property = link.from < properties && propertyOf(link.to)
    const before = text.slice(Math.max(from, link.from - 80), link.from)
    const after = text.slice(link.to, Math.min(end, link.to + 120))
    const line = property ? `${property} ${plain(text.slice(link.from, link.to))}`
      : `${link.from - 80 > from ? '…' : ''}${plain(before + text.slice(link.from, link.to) + after)}${link.to + 120 < end ? '…' : ''}`
    return { ...link, line }
  })
}
/** The line a place is in. Remembers the last one: there may be thousands of links in one very long line. */
function lines(text: string) {
  let last = { from: 0, to: -1 }
  return (at: number) => {
    if (at < last.from || at > last.to) {
      const newline = text.indexOf('\n', at)
      last = { from: at && text.lastIndexOf('\n', at - 1) + 1, to: newline < 0 ? text.length : newline }
    }
    return last
  }
}
/** The property that a place in the YAML block belongs to, with its colon. Asked from the top to the bottom, so that a long list is read only once. */
function propertyNames(text: string, lineOf: (at: number) => { from: number }) {
  const KEY = /[^\s:#-][^:\n]*:/y
  let last = -1, name: string | undefined, end = 0
  return (to: number) => {
    const line = lineOf(to).from
    let at = line
    while (at && at > last && /[ \t-]/.test(text[at])) at = lineOf(at - 1).from
    if (at > last) {
      KEY.lastIndex = at
      name = KEY.exec(text)?.[0]
      end = KEY.lastIndex
    }
    last = line
    return end <= to ? name : undefined
  }
}
/** Without the marks of Markdown. */
export function plain(text: string) {
  return text.replace(/!?\[\[(?:[^\]|]*?\\?\|)?([^\]]*)\]\]/g, '$1').replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^[\s>]*(?:[-*+] (?:\[.\] )?|\d+[.)] |#+ )?/, '').replace(/<\/?\w+[^>]*>|\*\*|==|~~|`|\\(?=[|*_])/g, ' ').replace(/\s*\|\s*/g, ' · ').replace(/\s+/g, ' ').replace(/^[ ·]+|[ ·]+$/g, '')
}
