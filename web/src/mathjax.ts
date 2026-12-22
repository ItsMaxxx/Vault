import { browserAdaptor } from '@mathjax/src/js/adaptors/browserAdaptor.js'
import { RegisterHTMLHandler } from '@mathjax/src/js/handlers/html.js'
import { TeX } from '@mathjax/src/js/input/tex.js'
import { mathjax } from '@mathjax/src/js/mathjax.js'
import { SVG } from '@mathjax/src/js/output/svg.js'
import { SafeHandler } from '@mathjax/src/js/ui/safe/SafeHandler.js'
import { MathJaxNewcmFont } from '@mathjax/mathjax-newcm-font/js/svg.js'
import '@mathjax/src/js/input/tex/base/BaseConfiguration.js'
import '@mathjax/src/js/input/tex/ams/AmsConfiguration.js'
import '@mathjax/src/js/input/tex/amscd/AmsCdConfiguration.js'
import '@mathjax/src/js/input/tex/boldsymbol/BoldsymbolConfiguration.js'
import '@mathjax/src/js/input/tex/braket/BraketConfiguration.js'
import '@mathjax/src/js/input/tex/cancel/CancelConfiguration.js'
import '@mathjax/src/js/input/tex/cases/CasesConfiguration.js'
import '@mathjax/src/js/input/tex/centernot/CenternotConfiguration.js'
import '@mathjax/src/js/input/tex/color/ColorConfiguration.js'
import '@mathjax/src/js/input/tex/enclose/EncloseConfiguration.js'
import '@mathjax/src/js/input/tex/extpfeil/ExtpfeilConfiguration.js'
import '@mathjax/src/js/input/tex/gensymb/GensymbConfiguration.js'
import '@mathjax/src/js/input/tex/mathtools/MathtoolsConfiguration.js'
import '@mathjax/src/js/input/tex/mhchem/MhchemConfiguration.js'
import '@mathjax/src/js/input/tex/newcommand/NewcommandConfiguration.js'
import '@mathjax/src/js/input/tex/noundefined/NoUndefinedConfiguration.js'
import '@mathjax/src/js/input/tex/unicode/UnicodeConfiguration.js'
import '@mathjax/src/js/input/tex/upgreek/UpgreekConfiguration.js'

// Loaded only when a note has a formula, see math.ts. Commands that make links, scripts or styles are left out or cleaned by `SafeHandler`.
const packages = ['base', 'ams', 'amscd', 'boldsymbol', 'braket', 'cancel', 'cases', 'centernot', 'color', 'enclose', 'extpfeil',
  'gensymb', 'mathtools', 'mhchem', 'newcommand', 'noundefined', 'unicode', 'upgreek']

/** Rare characters are in files of their own, and each is fetched when it is needed. Foreign scripts have none here. */
const fonts = import.meta.glob([
  '/node_modules/@mathjax/mathjax-newcm-font/mjs/svg/dynamic/{accents,arrows,calligraphic,double-struck,fraktur,greek,latin,latin-b,latin-i,marrows,math,monospace,mshapes,sans-serif,sans-serif-r,script,shapes,symbols,variants}.js'
])
mathjax.asyncLoad = (name: string) => {
  const load = fonts[`/node_modules/@mathjax/mathjax-newcm-font/mjs/svg/dynamic/${name.split('/').pop()!.replace(/(\.js)?$/, '.js')}`]
  return load ? load() : Promise.reject(new Error('No font for this character'))
}

SafeHandler(RegisterHTMLHandler(browserAdaptor()) as unknown as Parameters<typeof SafeHandler>[0])
// Each formula must be complete, because the same one is copied to other places.
const output = new SVG({ fontData: MathJaxNewcmFont, fontCache: 'none', linebreaks: { inline: false } })
const fail = (_: unknown, _math: unknown, error: Error) => { throw error }

/** Commands that call each other can make a short formula so large that the page stands still. No real one comes near this. */
const LARGEST = 20_000

/** One after the other: MathJax keeps what it is working on in one place. */
let queue: Promise<unknown> = Promise.resolve()
export function convert(tex: string, display: boolean): Promise<Element> {
  const result = queue.then(() => {
    // A new reader for each: commands and labels of one formula mean nothing in the others.
    const input = new TeX({ packages, formatError: (_: unknown, error: Error) => { throw error } })
    const factory = (input as unknown as { parseOptions: { nodeFactory: { create: (...args: unknown[]) => unknown } } }).parseOptions.nodeFactory
    const create = factory.create.bind(factory)
    let size = 0
    factory.create = (...args) => {
      size += 1 + args.reduce((sum: number, arg) => sum + (typeof arg === 'string' ? arg.length / 10 : 0), 0)
      if (size > LARGEST) throw new Error('Sie ist zu groß.')
      return create(...args)
    }
    return mathjax.document(document, { InputJax: input, OutputJax: output, compileError: fail, typesetError: fail }).convertPromise(tex, { display }) as Promise<Element>
  })
  queue = result.catch(() => {})
  return result
}
