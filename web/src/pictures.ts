import { address, FileInfo, findFile, listed, tryAgain } from './files'
import { settings } from './views'

// Draws the pictures of a note. A picture gets its room before it is there, so that the text does not jump.

export const isPicture = (name: string) => /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i.test(name)

export interface Size { width: number; height?: number }
/** `200` or `200x100` after the last pipe is a size, as in Obsidian. */
export function pictureSize(label: string): Size | undefined {
  const [, width, height] = /(?:^|\|)\s*(\d{1,4})(?:x(\d{1,4}))?\s*$/.exec(label) ?? []
  return Number(width) ? { width: Number(width), height: Number(height) || undefined } : undefined
}

/** How high it will be in a page of this width. */
export function pictureHeight(file: FileInfo | undefined, size: Size | undefined, room: number): number {
  if (!file) return 30
  const { width: w, height: h } = size?.height ? size : { width: file.w ?? 4, height: file.h ?? 3 }
  return Math.min(size?.width ?? file.w ?? room, room) * h! / w
}

/** `changed` is called when it may have another height. */
export function picture(name: string, size: Size | undefined, changed: () => void, edit?: () => void): HTMLElement {
  const dom = document.createElement('span')
  dom.className = 'picture'
  const say = (text: string) => { dom.style.cssText = ''; dom.classList.add('picture-message'); dom.textContent = text; changed() }
  // A phone would put the cursor somewhere and bring up its keyboard.
  dom.onmousedown = e => { if (!e.button) e.preventDefault() }
  const file = findFile(name)
  if (!file) {
    dom.classList.add('picture-message')
    dom.textContent = listed ? `„${name}“ gibt es nicht.` : `„${name}“ wird geladen …`
    return dom
  }
  dom.onclick = e => {
    e.preventDefault()
    // An embed on a phone opens its sheet on every other tap.
    e.stopPropagation()
    settings.openFile({ name, anchor: '' }, edit)
  }
  const show = () => {
    const img = document.createElement('img')
    img.alt = name
    img.draggable = false
    // Without its content an `<img>` takes no room, so what is around it does.
    const shape = (w?: number, h?: number) => {
      const width = size?.width ?? w
      if (width) dom.style.width = `${width}px`
      if (size?.height) dom.style.aspectRatio = `${size.width} / ${size.height}`
      else if (w && h) dom.style.aspectRatio = `${w} / ${h}`
    }
    shape(file.w, file.h)
    // The list does not know that a photo lies on its side.
    img.onload = () => { shape(img.naturalWidth, img.naturalHeight); changed() }
    img.onerror = () => say(`„${name}“ lässt sich nicht anzeigen.`)
    dom.classList.remove('picture-message')
    dom.replaceChildren(img)
    address(file).then(url => { img.src = url }, () => {
      say(`„${name}“ ist nicht auf diesem Gerät und wird geladen, sobald es geht.`)
      tryAgain(() => { if (dom.isConnected) show() })
    })
  }
  show()
  return dom
}
