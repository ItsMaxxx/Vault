// A long list of which only what is near the screen is in the page. Up to a few hundred entries all of them are, so that the browser
// can do everything with them that it can do with a page.

/** So many are simply drawn. */
const ALL = 500
/** So much is drawn above and below of what can be seen, in heights of the list. */
const NEAR = 1

export interface Rows {
  length: number
  /** The number a screen reader names, if there are more than are in the list. */
  total?: number
  /** The same as long as it is the same entry. */
  key: (i: number) => string
  /** Those that look alike are about as high as each other. */
  kind?: (i: number) => string
  /** `sign` changes with everything that decides how it looks. */
  look: (i: number) => { sign: string; draw: () => HTMLElement }
}
const NOTHING: Rows = { length: 0, key: String, look: () => { throw new Error('nothing there') } }

interface Drawn { dom: HTMLElement; sign: string; key: string; at: number }

export class LongList {
  readonly dom = document.createElement('div')
  private rows = NOTHING
  private drawn: Drawn[] = []
  /** Measured heights by key, and their sum and number by kind to guess the others. */
  private heights = new Map<string, number>()
  private sums = new Map<string, { sum: number; count: number }>()
  /** Where each entry begins, counted from the start of the list. One more for its end. */
  private tops = new Float64Array(1)
  /** What was at the top of the screen, and how far it was scrolled out. Counts as long as the list is hidden. */
  private place = { at: 0, off: 0 }
  private width = 0
  private hidden = true

  /** `scroller` is around the list. `changed` is called after entries were drawn. */
  constructor(private scroller: HTMLElement, private changed: () => void) {
    this.dom.role = 'list'
    scroller.addEventListener('scroll', () => {
      if (this.rows.length <= ALL || !this.view()) return
      if (this.covers()) this.place = this.top()
      else this.draw()
    }, { passive: true })
    // The next one is drawn before a key leads there.
    this.dom.addEventListener('focusin', () => { if (this.rows.length > ALL) this.draw() })
    new ResizeObserver(() => this.resized()).observe(scroller)
  }

  /** Shows other entries, or the same if they look different now. What is at the top of the screen stays there if it is still in the list. */
  show(rows: Rows) {
    const { scrollTop } = this.scroller
    const was = this.rows
    const grows = was.length <= ALL && rows.length > ALL && !this.hidden && this.view() > 0
    const { at, off } = grows ? this.seen() : this.hidden ? this.place : this.top()
    const key = at < was.length ? was.key(at) : undefined
    this.rows = rows
    let now = -1
    if ((this.hidden || scrollTop > 0) && (grows || was.length > ALL) && rows.length > ALL) for (let i = 0; i < rows.length; i++) if (rows.key(i) === key) { now = i; break }
    this.place = now < 0 ? { at: Math.min(at, Math.max(0, rows.length - 1)), off } : { at: now, off }
    if (this.heights.size > 10_000) this.heights.clear()
    this.guess()
    this.draw(true, now >= 0 && (grows || now !== at || this.hidden))
  }

  private view() { return this.scroller.clientHeight }
  /** How far the top of the screen is below the start of the list. */
  private above() { return this.scroller.scrollTop - (this.dom.offsetTop - this.scroller.offsetTop) }
  private top() {
    // Less than nothing if what stands above the list is on the screen.
    const above = this.above(), at = this.at(above)
    return { at, off: above - this.tops[at] }
  }
  /** The same while all entries are in the page. They are measured before others are only guessed. */
  private seen() {
    this.heights.clear()
    this.sums.clear()
    const top = this.scroller.getBoundingClientRect().top + this.scroller.clientTop
    let place: { at: number; off: number } | undefined
    for (const { dom, key, at } of this.drawn) {
      const { top: from, bottom, height } = dom.getBoundingClientRect()
      this.remember(key, at, height)
      if (!place && bottom > top) place = { at, off: top - from }
    }
    return place ?? { at: 0, off: 0 }
  }
  private remember(key: string, at: number, height: number) {
    this.heights.set(key, height)
    const kind = this.kind(at), all = this.sums.get(kind)
    if (all) { all.sum += height; all.count++ } else this.sums.set(kind, { sum: height, count: 1 })
  }
  /** The entry at this height. */
  private at(height: number) {
    let low = 0, high = Math.max(0, this.rows.length - 1)
    while (low < high) {
      const middle = low + high + 1 >> 1
      if (this.tops[middle] <= height) low = middle
      else high = middle - 1
    }
    return low
  }
  private kind(i: number) { return this.rows.kind?.(i) ?? '' }
  private guess() {
    const { length } = this.rows
    if (length <= ALL) return
    const usual = new Map([...this.sums].map(([kind, { sum, count }]) => [kind, sum / count]))
    const tops = this.tops.length === length + 1 ? this.tops : new Float64Array(length + 1)
    for (let i = 0; i < length; i++) tops[i + 1] = tops[i] + (this.heights.get(this.rows.key(i)) ?? usual.get(this.kind(i)) ?? 40)
    this.tops = tops
  }

  /** Which entries should be there now. */
  private wanted(near = NEAR): [from: number, to: number] {
    const { length } = this.rows
    if (length <= ALL) return [0, length]
    if (this.hidden) return [this.place.at, Math.min(length, this.place.at + 30)]
    const above = this.above(), view = this.view()
    return [this.at(above - near * view), this.at(above + (1 + near) * view) + 1]
  }
  private covers() {
    const [from, to] = this.wanted(NEAR / 2)
    let at = from
    for (const d of this.drawn) if (d.at === at) at++
    return at >= to
  }

  private draw(again = false, stay = false) {
    const { rows, dom, scroller } = this
    this.hidden = !this.view()
    const long = rows.length > ALL
    // The browser would correct the place as well.
    scroller.style.overflowAnchor = long ? 'none' : ''
    if (stay && !this.hidden) this.goTo(this.place)
    // Whoever asks for more at the end wants to see where it goes on.
    const end = long && !again && !this.hidden && scroller.scrollTop > 0 && scroller.scrollHeight - scroller.scrollTop - this.view() < 2
    for (let round = 0; round < 4; round++) {
      const place = long && !this.hidden && scroller.scrollTop > 0 ? this.top() : undefined
      const [from, to] = this.wanted()
      const active = this.drawn.find(d => d.dom.contains(document.activeElement))
      const want = new Set<number>()
      if (long) {
        // Keys lead from outside to the first and the last one, and from the one with the focus to its neighbours, wherever that is now.
        const focus = active ? active.key === (active.at < rows.length ? rows.key(active.at) : '') ? active.at : this.find(active.key) : -1
        for (const i of [0, rows.length - 1, ...focus < 0 ? [] : [focus - 1, focus, focus + 1]]) if (i >= 0 && i < rows.length) want.add(i)
      }
      for (let i = from; i < to; i++) want.add(i)
      const list = [...want].sort((a, b) => a - b)
      this.put(list, again, active)
      again = false
      if (!long) { dom.style.paddingBottom = ''; break }
      if (this.hidden || !this.measure()) break
      if (end) scroller.scrollTop = scroller.scrollHeight
      else if (place) this.goTo(place)
      // Nothing comes after the last round, but the heights have changed once more.
      if (round === 3) this.put(list, false, undefined)
    }
    if (!this.hidden) this.place = long ? this.top() : { at: 0, off: 0 }
    this.changed()
  }
  private find(key: string) {
    for (let i = 0; i < this.rows.length; i++) if (this.rows.key(i) === key) return i
    return -1
  }
  private goTo({ at, off }: { at: number; off: number }) {
    const wanted = Math.round(this.scroller.scrollTop + this.tops[at] + off - this.above())
    if (Math.abs(this.scroller.scrollTop - wanted) < 1) return
    this.scroller.scrollTop = wanted
    // The page still ends where it did before. `put` gives it the right height.
    const missing = wanted - this.scroller.scrollTop
    if (missing < 1) return
    this.dom.style.paddingBottom = `${(parseFloat(this.dom.style.paddingBottom) || 0) + missing}px`
    this.scroller.scrollTop = wanted
  }

  /** Brings the page in line with these entries. What looks the same stays: whoever is about to tap must not lose it. */
  private put(list: number[], again: boolean, active: Drawn | undefined) {
    const { rows, dom } = this
    const before = new Map(this.drawn.map(d => [d.key, d]))
    const now: Drawn[] = list.map(i => {
      const key = rows.key(i), old = before.get(key)
      if (old && !again) return Object.assign(old, { at: i })
      const { sign, draw } = rows.look(i)
      if (old?.sign === sign) return Object.assign(old, { at: i })
      const item = document.createElement('div')
      item.role = 'listitem'
      item.className = 'item'
      item.append(draw())
      // It may be higher now.
      this.heights.delete(key)
      return { dom: item, sign, key, at: i }
    })
    const stay = new Set(now.map(d => d.dom))
    for (const d of this.drawn) if (!stay.has(d.dom)) d.dom.remove()
    const total = String(rows.total ?? rows.length)
    let next = dom.firstElementChild, end = 0
    for (const { dom: item, at } of now) {
      if (item === next) next = next.nextElementSibling
      else dom.insertBefore(item, next)
      item.ariaPosInSet = String(at + 1)
      item.ariaSetSize = total
      if (rows.length <= ALL) { item.style.marginTop = ''; continue }
      item.style.marginTop = this.tops[at] > this.tops[end] ? `${this.tops[at] - this.tops[end]}px` : ''
      end = at + 1
    }
    if (rows.length > ALL) dom.style.paddingBottom = `${this.tops[rows.length] - this.tops[end]}px`
    this.drawn = now
    // Drawn anew, it must not lose the keyboard.
    if (active && !stay.has(active.dom)) now.find(d => d.key === active.key)?.dom.querySelector<HTMLElement>('a, button')?.focus({ preventScroll: true })
  }

  /** Whether an entry is higher or lower than it was taken for. */
  private measure(): boolean {
    let other = false
    for (const { dom, key, at } of this.drawn) {
      if (this.heights.has(key)) continue
      const { height } = dom.getBoundingClientRect()
      this.remember(key, at, height)
      if (Math.abs(this.tops[at + 1] - this.tops[at] - height) > .5) other = true
    }
    if (other) this.guess()
    return other
  }

  private resized() {
    const { clientWidth } = this.scroller
    if (!clientWidth) { this.hidden = true; return }
    const again = this.hidden
    if (this.width && this.width !== clientWidth) { this.heights.clear(); this.sums.clear() }
    if (this.width === clientWidth && !again) { if (!this.covers()) this.draw(); return }
    this.width = clientWidth
    if (this.rows.length > ALL) this.draw(false, again)
    else this.hidden = false
  }
}
