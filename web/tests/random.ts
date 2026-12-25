// Weird notes from the pieces that matter. The seed is fixed, so a failure can be repeated.

const PIECES = ['#', '#tag', ' #a/b ', '#1', '# ', '## ', '\n#x', '|#c', '>#q', '> ', '>', '- ', '1. ', '- [ ] ', '\t', '    ', ' ', '\n', '\n', '\n\n', '\n \n', '\n\u00a0\n',
  '\n---\n', '---\ntags: [a, #b]\n---\n', 'tags: x y\n', 'tags:\n- a\n', 'aliases: "a, b"\n', 'n: 1.5\n', 'd: 2024-01-02\n', 'k: [[L]] \n', "k: '[[It''s]]'\n", 'k:\n  a: [1, "\\ud83d"]\n',
  '```\n', '```col\n', '```col-md\n', '~~~\n', '````col\n', '~~~ col\n', '`', '``', '```', '$', '$$', '$$\n', '==', '**', '*', '_', '~~', '[', ']', '(', ')', '[[', ']]', '![[', '[[a|b]]',
  '[x #t](u)', '![#t](u)', '[r]: x\n', '[r]', '](a.md)', '](<a b.md>)', '| a | b |\n', '|---|---|\n', '\n===\n', '<b>', '</b>', '<div>\n', '</div>', '<!--', '-->', '<script>\n', '<', '&amp;',
  '\\', '\\#', 'www.a.de/#x', 'https://a.b/#c ', 'a@b.de', 'Wort ', 'Ein ganz normaler Satz. ', 'ä', '😀', '👩‍🔬', '\u2028', '\ufeff', ': ', '^', '\0', '"', "'"]

export function randomNotes(count: number, seed = 5): string[] {
  const below = (n: number) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return Math.floor(seed / 2 ** 32 * n) }
  return Array.from({ length: count }, (_, i) => (below(4) ? '' : '---\n') + Array.from({ length: below(i % 3 ? 14 : 45) }, () => PIECES[below(PIECES.length)]).join(''))
}
