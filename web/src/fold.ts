// How texts are compared when searching: case and accents do not matter. Nothing here needs a browser.

export interface Folded {
  text: string
  /** Leads from a place in the folded text to the same one in the text itself. */
  origin: (at: number) => number
}

const signs = new Map<string, string>()
function foldSign(sign: string): string {
  let out = signs.get(sign)
  if (out === undefined) {
    out = sign.normalize('NFD').toLowerCase().replace(/[\u0300-\u036f\ufe0f]/g, '').replace('ß', 'ss').replace(/[‘’‚‛]/, "'").replace(/[“”„‟]/, '"')
    signs.set(sign, out)
  }
  return out
}

export function fold(text: string): Folded {
  /** Pairs: from here on in the folded text, there in the text. */
  const moved: number[] = []
  let shift = 0
  const folded = text.replace(/[^\0-\x7f]/gu, (sign, at: number) => {
    const out = foldSign(sign)
    if (out.length !== sign.length) {
      shift += out.length - sign.length
      moved.push(at + sign.length + shift, at + sign.length)
    }
    return out
  }).toLowerCase()
  return {
    text: folded,
    origin(at) {
      let low = 0, high = moved.length / 2
      while (low < high) {
        const middle = low + high >> 1
        if (moved[middle * 2] <= at) low = middle + 1
        else high = middle
      }
      // A sign that is folded to several, such as a Korean syllable, still ends where it ends in the text.
      return Math.min(low ? moved[low * 2 - 1] + at - moved[low * 2 - 2] : at, moved[low * 2 + 1] ?? Infinity)
    }
  }
}

/** The same with accents, or nothing if there are none: whoever types an umlaut means it. */
export function accented(word: string): string | undefined {
  const marks = /[\u0300-\u036f]/
  if (!marks.test(word.normalize('NFD'))) return
  return [...word.normalize('NFC')].map(sign => marks.test(sign.normalize('NFD')) ? sign.toLowerCase() : foldSign(sign).toLowerCase()).join('')
}
