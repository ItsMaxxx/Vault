import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { Language, LanguageSupport } from '@codemirror/language'
import { SyntaxNode, SyntaxNodeRef, Tree } from '@lezer/common'
import { styleTags, tags as t } from '@lezer/highlight'
import { BlockContext, InlineContext, Line, MarkdownConfig, MarkdownParser, parseCode } from '@lezer/markdown'
import { MARKDOWN_BLOCK, wikiParts } from './links'
import { propertyTags, tagAt } from './tags'

// What Obsidian adds to Markdown. The parser only ever looks forward to the end of the line it reads: what it has read is used again
// after a change further down, so nothing may depend on what comes later.

type Element = ReturnType<InlineContext['elt']>
/** Marks of quotes and lists around a line, which belong into the tree. */
const marksOf = (line: Line) => (line as unknown as { markers: Element[] }).markers
const insideOf = (cx: BlockContext, line: Line) => (line as unknown as { depth: number }).depth >= cx.depth

/** `[[note#heading|text]]` with its marks, which may be hidden. `at` is where the text begins. */
function wikiLink(cx: { elt: InlineContext['elt'] }, text: string, at: number): Element {
  const inner = text.replace(/^!?\[\[|\]\]$/g, '')
  const open = at + text.indexOf('[[') + 2
  const end = at + text.length
  const { label } = wikiParts(inner)
  const parts = [cx.elt('WikiMark', at, open)]
  if (label >= 0) parts.push(cx.elt('WikiTarget', open, open + label))
  parts.push(cx.elt('WikiMark', end - 2, end))
  return cx.elt('WikiLink', at, end, parts)
}
const WIKI = /!?\[\[(?!\[)(?:(?!\[\[|\]\]).)+\]\]/y

const highlight = { resolve: 'Highlight', mark: 'HighlightMark' }

/** A formula in one line, or the beginning of one in several. */
const startsMath = (text: string) => /^\$\$(?!.*\$\$\s*\S)/.test(text)

const obsidian: MarkdownConfig = {
  defineNodes: [
    { name: 'FrontMatter', block: true }, { name: 'OpenFrontMatter', block: true }, 'WikiLink', 'WikiMark', 'WikiTarget', 'Math', 'MathMark',
    { name: 'BlockMath', block: true }, 'Highlight', 'HighlightMark', 'Tag'
  ],
  props: [styleTags({ 'WikiMark WikiTarget MathMark HighlightMark': t.processingInstruction, 'Math BlockMath': t.monospace })],
  parseInline: [{
    name: 'WikiLink',
    before: 'Link',
    parse(cx, next, pos) {
      if (next !== 91 && next !== 33) return -1
      WIKI.lastIndex = pos - cx.offset
      const text = WIKI.exec(cx.text)?.[0]
      return text ? cx.addElement(wikiLink(cx, text, pos)) : -1
    }
  }, {
    name: 'Tag',
    before: 'Link',
    parse(cx, next, pos) {
      if (next !== 35 || pos > cx.offset && !/\s/.test(cx.slice(pos - 1, pos))) return -1
      const tag = tagAt(cx.text, pos - cx.offset)
      return tag ? cx.addElement(cx.elt('Tag', pos, pos + tag.length)) : -1
    }
  }, {
    name: 'Math',
    before: 'Emphasis',
    parse(cx, next, pos) {
      if (next !== 36) return -1
      const double = cx.char(pos + 1) === 36
      const formula = double ? /\$\$(?!\s*\$)(?:\\.|[^\\$])+\$\$/y
        // Not in "5$ und 6$" or "$5 und $10".
        : /\$(?![\s$])(?:\\.|[^\\$\n])*(?<!\s)\$(?!\d)/y
      formula.lastIndex = pos - cx.offset
      const length = formula.exec(cx.text)?.[0].length
      const size = double ? 2 : 1
      if (!length) return double ? pos + 2 : -1
      const end = pos + length
      return cx.addElement(cx.elt('Math', pos, end, [cx.elt('MathMark', pos, pos + size), cx.elt('MathMark', end - size, end)]))
    }
  }, {
    name: 'Highlight',
    after: 'Emphasis',
    parse(cx, next, pos) {
      if (next !== 61 || cx.char(pos + 1) !== 61 || cx.char(pos + 2) === 61 || cx.char(pos - 1) === 61) return -1
      const space = (at: number) => /^\s?$/.test(at < cx.offset ? '' : cx.slice(at, at + 1))
      return cx.addDelimiter(highlight, pos, pos + 2, !space(pos + 2), !space(pos - 1))
    }
  }],
  parseBlock: [{
    name: 'FrontMatter',
    before: 'HorizontalRule',
    parse(cx, line) {
      if (cx.lineStart !== 0 || cx.depth > 1 || line.text.trimEnd() !== '---') return false
      const end = line.text.length
      const links: Element[] = []
      const rows = [line.text]
      while (cx.nextLine()) {
        const { text } = line
        if (text.trimEnd() === '---') {
          const tags = propertyTags(rows.join('\n')).filter(tag => !links.some(link => link.from < tag.to && link.to > tag.from))
          const parts = [...links, ...tags.map(tag => cx.elt('Tag', tag.from, tag.to))].sort((a, b) => a.from - b.from)
          cx.addElement(cx.elt('FrontMatter', 0, cx.lineStart + text.length, parts))
          cx.nextLine()
          return true
        }
        rows.push(text)
        // Anything but `key: value`, lists and what belongs to them: this was only a line at the top.
        if (text.trim() && !/^(\s|-(\s|$)|#(?!#*\s)|[^\s#>|`$*[!-][^:]*:(\s|$))/.test(text)) break
        for (let at = text.indexOf('[['); at >= 0; at = text.indexOf('[[', at + 2)) {
          WIKI.lastIndex = at
          const link = WIKI.exec(text)?.[0]
          if (link) links.push(wikiLink(cx, link, cx.lineStart + at))
        }
      }
      // In one block: what is below must be read again when the line at the top changes.
      const rule = cx.elt('HorizontalRule', 0, end)
      if (cx.prevLineEnd() > end) cx.addElement(cx.elt('OpenFrontMatter', 0, cx.prevLineEnd(), [rule, cx.elt('Paragraph', end + 1, cx.prevLineEnd(), links)]))
      else cx.addElement(rule)
      return true
    }
  }, {
    name: 'BlockMath',
    before: 'Blockquote',
    endLeaf: (_, line) => startsMath(line.text.slice(line.pos)),
    parse(cx, line) {
      const text = line.text.slice(line.pos)
      if (!startsMath(text)) return false
      const from = cx.lineStart + line.pos
      const parts = [cx.elt('MathMark', from, from + 2)]
      let close = text.indexOf('$$', 2) < 0 ? -1 : from + text.lastIndexOf('$$')
      // Up to an empty line, so that a mark without an end does not swallow the rest of the note.
      while (cx.nextLine() && close < 0 && insideOf(cx, line) && line.text.slice(line.pos).trim()) {
        parts.push(...marksOf(line))
        const at = line.text.indexOf('$$', line.pos)
        if (at >= 0) close = cx.lineStart + at
      }
      if (close >= 0) parts.push(cx.elt('MathMark', close, close + 2))
      cx.addElement(cx.elt('BlockMath', from, cx.prevLineEnd(), parts))
      return true
    }
  }]
}

/** One for all editors, so that they share it. Links, tables and formulas also count inside of columns. */
export const obsidianMarkdown: LanguageSupport = markdown({
  base: markdownLanguage,
  extensions: obsidian,
  codeLanguages: (info): Language | null => MARKDOWN_BLOCK.test(info) ? obsidianMarkdown.language : null
})

/** The same grammar for whoever only wants the tags. What is inside of HTML and of blocks without a `#` is most of the work, and there are none. */
const tagParser = (columns: boolean) => {
  const parser = (markdownLanguage.parser as MarkdownParser).configure([obsidian, ...columns ? [parseCode({ codeParser: info => MARKDOWN_BLOCK.test(/^\S*/.exec(info)![0]) ? parser : null })] : []])
  const { parseInline } = parser
  parser.parseInline = (text, offset) => text.includes('#') ? parseInline.call(parser, text, offset) : []
  return parser
}
const [plainTags, columnTags] = [false, true].map(tagParser)
/** Begins to look for tags. `walk` finds them in the tree that comes of it. */
export const startTags = (text: string) => (/[`~]\s*col/.test(text) ? columnTags : plainTags).startParse(text)

/** Goes through the tree, also through the notes inside of columns. `read` gives the text between two places. */
export function walk(tree: Tree, from: number, to: number, enter: (node: SyntaxNodeRef) => boolean | void, read: (from: number, to: number) => string) {
  const visit = (node: SyntaxNodeRef): boolean | void => {
    if (node.to < from || node.from > to) return false
    if (node.name === 'FencedCode' && isColumn(node, read)) {
      enter(node)
      const text = node.node.getChild('CodeText')
      const inner = text && node.node.enter(text.from, 1)
      if (inner?.type.isTop) inner.cursor().iterate(visit)
      return false
    }
    return enter(node)
  }
  tree.iterate({ from, to, enter: visit })
}
export function isColumn(fence: SyntaxNodeRef, read: (from: number, to: number) => string) {
  const info = fence.node.getChild('CodeInfo')
  return info !== null && MARKDOWN_BLOCK.test(/^\S*/.exec(read(info.from, info.to))![0])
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
