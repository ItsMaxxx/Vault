import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs'
import worker from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'
import { FileInfo, keep, local, urlOf } from './files'
import { el } from './ui'

// Draws PDFs with pdf.js, because browsers on phones cannot open one at a certain page, or not at all inside of an app.
// Loaded with the first PDF only.

pdfjs.GlobalWorkerOptions.workerSrc = worker
const STEPS = [1, 1.25, 1.5, 2, 3, 4]
/** Larger ones stay empty on iPads. */
const MAX_PIXELS = 16_000_000

interface Sheet { dom: HTMLElement; width: number; height: number; drawn?: number; stop?: () => void }

export async function showPdf(parent: HTMLElement, file: FileInfo, first: number, tell: (text: string) => void) {
  const here = await local(file)
  const task = pdfjs.getDocument({
    ...here ? { data: new Uint8Array(await here.arrayBuffer()) } : { url: urlOf(file), rangeChunkSize: 1 << 18 },
    // The fonts every reader of PDFs has, and decoders. Vite puts them there. WebAssembly would need a weaker Content-Security-Policy.
    standardFontDataUrl: `/assets/pdf-${pdfjs.version}/`,
    wasmUrl: `/assets/pdf-${pdfjs.version}/`,
    useWasm: false,
    enableXfa: false
  })
  let doc: pdfjs.PDFDocumentProxy
  let size: { width: number; height: number }
  try {
    doc = await task.promise
    size = (await doc.getPage(Math.min(Math.max(first, 1), doc.numPages))).getViewport({ scale: 1 })
  } catch (error) {
    task.destroy()
    throw error
  }
  // The rest comes while the first pages are read already, and then it is here without a connection as well.
  if (!here) doc.getData().then(data => keep(file, new Blob([data as Uint8Array<ArrayBuffer>], { type: 'application/pdf' }))).catch(() => {})

  let step = 0
  const room = () => parent.clientWidth - 16
  const sheets: Sheet[] = Array.from({ length: doc.numPages }, () => ({ dom: el('div', 'sheet'), width: size.width, height: size.height }))
  const fit = (sheet: Sheet) => {
    // On a large screen a page is as wide as a note.
    const width = Math.min(room(), 900) * STEPS[step]
    sheet.dom.style.width = `${width}px`
    sheet.dom.style.height = `${width * sheet.height / sheet.width}px`
    return width
  }
  const clear = (sheet: Sheet) => {
    sheet.stop?.()
    sheet.stop = sheet.drawn = undefined
    sheet.dom.replaceChildren()
  }
  async function draw(sheet: Sheet) {
    const turn = sheet.drawn = Math.random()
    const page = await doc.getPage(sheets.indexOf(sheet) + 1)
    if (sheet.drawn !== turn) return
    const plain = page.getViewport({ scale: 1 })
    sheet.width = plain.width
    sheet.height = plain.height
    const viewport = page.getViewport({ scale: fit(sheet) / plain.width })
    const sharp = Math.min(devicePixelRatio || 1, Math.sqrt(MAX_PIXELS / (viewport.width * viewport.height)))
    const canvas = el('canvas', '')
    canvas.width = Math.floor(viewport.width * sharp)
    canvas.height = Math.floor(viewport.height * sharp)
    const text = el('div', 'textLayer')
    text.style.setProperty('--total-scale-factor', String(viewport.scale))
    const drawing = page.render({ canvas, viewport, transform: [sharp, 0, 0, sharp, 0, 0] })
    const words = new pdfjs.TextLayer({ textContentSource: page.streamTextContent(), container: text, viewport })
    sheet.stop = () => { drawing.cancel(); words.cancel() }
    sheet.dom.replaceChildren(canvas, text)
    // Stopped when it is scrolled away or drawn in another size.
    await Promise.all([drawing.promise, words.render()]).catch(error => { if (sheet.drawn === turn) console.warn(error) })
  }

  for (const sheet of sheets) fit(sheet)
  parent.replaceChildren(...sheets.map(s => s.dom))
  const near = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      const sheet = sheets.find(s => s.dom === target)!
      if (!isIntersecting) clear(sheet)
      else if (sheet.drawn === undefined) draw(sheet).catch(console.warn)
    }
  }, { root: parent, rootMargin: '100% 0px' })
  for (const { dom } of sheets) near.observe(dom)

  const current = () => {
    const middle = parent.scrollTop + parent.clientHeight / 2
    const at = sheets.findLastIndex(s => s.dom.offsetTop <= middle)
    return Math.max(at, 0)
  }
  const scrolled = () => tell(`Seite ${current() + 1} von ${sheets.length}`)
  parent.addEventListener('scroll', scrolled, { passive: true })
  const resize = () => {
    const at = current(), { dom } = sheets[at]
    const part = (parent.scrollTop - dom.offsetTop) / dom.offsetHeight
    for (const sheet of sheets) { fit(sheet); if (sheet.drawn !== undefined) { clear(sheet); draw(sheet).catch(console.warn) } }
    parent.scrollTop = dom.offsetTop + part * dom.offsetHeight
    scrolled()
  }
  let width = room()
  const resized = new ResizeObserver(() => { if (room() !== width) { width = room(); resize() } })
  resized.observe(parent)
  if (first > 1) parent.scrollTop = sheets[Math.min(first, sheets.length) - 1].dom.offsetTop
  scrolled()

  return {
    zoom(by: 1 | -1) {
      const next = Math.min(Math.max(step + by, 0), STEPS.length - 1)
      if (next !== step) { step = next; resize() }
    },
    close() {
      near.disconnect()
      resized.disconnect()
      parent.removeEventListener('scroll', scrolled)
      for (const sheet of sheets) clear(sheet)
      task.destroy()
    }
  }
}
