const done = new Map<string, { svg: Element } | { problem: string }>()
let engine: Promise<typeof import('./mathjax')> | undefined

/**
 * Shows a formula. Until it is drawn, and if it cannot be, its text stands there. `changed` is called when it gets another size.
 * Drawing needs a large part of the website that is only loaded for this. `macros` are the commands that the note defines.
 */
export function formula(tex: string, display: boolean, changed: () => void, macros: string): HTMLElement {
  const dom = document.createElement('span')
  dom.className = display ? 'math display' : 'math'
  const key = JSON.stringify([display, tex, macros])
  const show = () => {
    const known = done.get(key)
    if (known && 'svg' in known) {
      dom.replaceChildren(known.svg.cloneNode(true))
      dom.role = 'img'
      dom.ariaLabel = tex
      return
    }
    dom.textContent = tex
    if (known) { dom.classList.add('bad'); dom.title = known.problem }
  }
  show()
  if (!done.has(key)) draw(key, macros + tex, display).then(() => { show(); changed() }, console.warn)
  return dom
}

async function draw(key: string, tex: string, display: boolean) {
  // Without a connection it may fail. Then the next formula tries again.
  const { convert } = await (engine ??= import('./mathjax').catch(error => { engine = undefined; throw error }))
  if (done.has(key)) return
  try {
    const svg = (await convert(tex, display)).querySelector('svg')!
    // Some commands make links. They would lead out of Vault in the same tab.
    for (const link of svg.querySelectorAll('a')) link.replaceWith(...link.childNodes)
    done.set(key, { svg })
  } catch (error) {
    const { message } = error as Error
    // Signs from fonts that are not there.
    done.set(key, { problem: /^dynamic file/i.test(message) ? 'In der Formel ist ein Zeichen, das Vault nicht darstellen kann.' : `Die Formel hat einen Fehler: ${message}` })
  }
}

const DEFINITION = /\\(?:(?:re|provide)?newcommand|newenvironment|renewenvironment|DeclareMathOperator|DeclarePairedDelimiter|g?def|let)(?![a-zA-Z])/g
/** The commands that a formula defines, without what it draws. They count in the whole note, as in Obsidian, but not in others. */
export function definitions(tex: string): string {
  let out = ''
  for (const { 0: command, index } of tex.matchAll(DEFINITION)) {
    const start = index + command.length
    const rest = tex.slice(start)
    if (command === '\\let') { out += command + (/^\s*\\(?:[a-zA-Z]+|.)\s*=?\s*(?:\\(?:[a-zA-Z]+|.)|\S)/.exec(rest)?.[0] ?? '') + ' '; continue }
    const def = command.endsWith('def')
    // `\newcommand{\a}` and `\DeclareMathOperator{\a}` name the command in braces, or without them.
    let groups = (def ? 0 : /^\*?\s*\{/.test(rest) ? 1 : 0) + (command.endsWith('environment') || command.endsWith('Delimiter') ? 2 : 1)
    let depth = 0, at = 0
    for (; at < rest.length && groups; at++) {
      if (rest[at] === '\\') at++
      else if (rest[at] === '{') depth++
      else if (rest[at] === '}' && !--depth) groups--
    }
    if (!groups) out += command + rest.slice(0, at)
  }
  return out
}
