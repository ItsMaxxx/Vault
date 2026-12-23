import { $, el } from './ui'

// A small window beside what it belongs to: a menu, or what fits to the letters typed so far.

export interface Anchor { getBoundingClientRect: () => DOMRect; closest?: (selector: string) => Element | null }
let open: { dom: HTMLElement; anchor: Anchor; close: () => void } | undefined
export const closePopup = () => open?.close()
/** Whether the open one belongs to something in here. */
export const popupIn = (dom: HTMLElement) => open !== undefined && open.anchor instanceof Node && dom.contains(open.anchor)

function place() {
  if (!open) return
  const { dom, anchor } = open
  if (anchor instanceof Node && !anchor.isConnected) return open.close()
  const at = anchor.getBoundingClientRect()
  const seen = window.visualViewport
  const top = dom.closest('dialog') ? 0 : $('bar').getBoundingClientRect().bottom
  const bottom = seen && seen.scale === 1 ? seen.offsetTop + seen.height : innerHeight
  const width = document.documentElement.clientWidth
  const below = bottom - at.bottom, above = at.top - top
  const up = below < Math.min(dom.scrollHeight, 220) && above > below
  dom.style.maxHeight = `${Math.max(120, Math.min(360, (up ? above : below) - 8))}px`
  dom.style.left = `${Math.max(8, Math.min(at.left, width - dom.offsetWidth - 8))}px`
  dom.style.top = up ? `${at.top - dom.offsetHeight - 4}px` : `${at.bottom + 4}px`
}
/** Shows it until somebody looks elsewhere. There is only one at a time. */
export function popup(anchor: Anchor, dom: HTMLElement, closed = () => {}) {
  closePopup()
  const outside = (e: Event) => { const at = e.target as Node; if (!dom.contains(at) && !(anchor instanceof Node && anchor.contains(at))) close() }
  const escape = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || e.isComposing) return
    // Not also the sheet below it.
    e.preventDefault()
    e.stopPropagation()
    close()
    if (anchor instanceof HTMLElement) anchor.focus({ preventScroll: true })
  }
  const watch = new ResizeObserver(place)
  const close = () => {
    if (open?.dom !== dom) return
    open = undefined
    removeEventListener('pointerdown', outside, true)
    removeEventListener('keydown', escape, true)
    removeEventListener('scroll', place, true)
    removeEventListener('resize', place)
    window.visualViewport?.removeEventListener('resize', place)
    watch.disconnect()
    dom.remove()
    closed()
  }
  dom.classList.add('popup')
  open = { dom, anchor, close }
  // What lies outside of an open dialog cannot be used.
  ;(anchor.closest?.('dialog') ?? document.body).append(dom)
  place()
  addEventListener('pointerdown', outside, true)
  addEventListener('keydown', escape, true)
  addEventListener('scroll', place, true)
  addEventListener('resize', place)
  window.visualViewport?.addEventListener('resize', place)
  watch.observe(dom)
}

export interface Choice { label: string; detail?: string; value: string }
/** A list of choices that is used from a field with the arrow keys. */
export class Choices {
  readonly dom = el('div', 'choices-list')
  private options: Choice[] = []
  private chosen = -1
  constructor(private take: (choice: Choice) => void, label: string) { this.dom.role = 'listbox'; this.dom.ariaLabel = label }
  show(options: Choice[], first = false) {
    this.options = options
    this.dom.replaceChildren(...options.map(o => {
      const row = el('div', 'option', el('span', '', o.label), ...o.detail ? [el('span', 'muted', o.detail)] : [])
      row.role = 'option'
      // The field keeps the focus, and with it the keyboard of a phone.
      row.onmousedown = e => e.preventDefault()
      row.onclick = () => this.take(o)
      return row
    }))
    this.choose(first && options.length ? 0 : -1)
  }
  private choose(i: number) {
    this.chosen = i
    for (const [n, row] of [...this.dom.children].entries()) row.ariaSelected = String(n === i)
    this.dom.children[i]?.scrollIntoView({ block: 'nearest' })
  }
  /** Whether the key was meant for the list. */
  key(e: KeyboardEvent): boolean {
    if (!this.options.length || e.isComposing) return false
    if (e.key === 'ArrowDown') this.choose(Math.min(this.chosen + 1, this.options.length - 1))
    else if (e.key === 'ArrowUp' && this.chosen >= 0) this.choose(this.chosen - 1)
    else if ((e.key === 'Enter' || e.key === 'Tab') && this.chosen >= 0) this.take(this.options[this.chosen])
    else return false
    e.preventDefault()
    return true
  }
}

/** Offers something below a field while somebody writes in it. `find` gets what was typed; `first` means that Enter takes the first one. */
export function offer(field: HTMLInputElement | HTMLTextAreaElement, label: string, find: (typed: string) => { options: Choice[]; first?: boolean }, take: (choice: Choice) => void) {
  let shown = false
  const choices = new Choices(choice => { closePopup(); take(choice) }, label)
  const show = () => {
    const { options, first } = document.activeElement === field ? find(field.value) : { options: [] }
    if (!options.length) { if (shown) closePopup(); return }
    choices.show(options, first)
    if (!shown) popup(field, choices.dom, () => { shown = false })
    shown = true
  }
  field.addEventListener('input', show)
  field.addEventListener('click', show)
  field.addEventListener('blur', () => { if (shown) closePopup() })
  field.addEventListener('keydown', e => {
    if (shown ? choices.key(e as KeyboardEvent) : (e as KeyboardEvent).key === 'ArrowDown' && (e as KeyboardEvent).altKey && (show(), true)) e.stopImmediatePropagation()
  })
}

/** Asks for one word in a small window: written or chosen. `wrong` says why it cannot be taken. */
export function askWord(anchor: Anchor, label: string, find: (typed: string) => Choice[], wrong: (word: string) => string | undefined, take: (word: string) => void) {
  const field = el('input', '')
  field.placeholder = field.ariaLabel = label
  field.autocomplete = 'off'
  field.enterKeyHint = 'done'
  const problem = el('p', 'error')
  problem.role = 'alert'
  problem.hidden = true
  const finish = (word: string) => {
    const why = word ? wrong(word) : undefined
    problem.textContent = why ?? ''
    problem.hidden = !why
    if (!word || why) return
    closePopup()
    take(word)
  }
  const choices = new Choices(choice => finish(choice.value), label)
  field.oninput = () => { problem.hidden = true; choices.show(find(field.value.trim())) }
  field.onkeydown = e => {
    if (choices.key(e) || e.key !== 'Enter' || e.isComposing) return
    e.preventDefault()
    finish(field.value.trim())
  }
  choices.show(find(''))
  popup(anchor, el('div', 'ask', field, problem, choices.dom))
  field.focus({ preventScroll: true })
}
