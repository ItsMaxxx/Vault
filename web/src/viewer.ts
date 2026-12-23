import { address, download, FileInfo, fileName, findFile, listed, read } from './files'
import { isPicture } from './pictures'
import { $, button, drop, el, openDialog, toast } from './ui'
import { settings } from './views'

// Shows an attachment over the whole screen: pictures and PDFs. Everything else can only be downloaded.

const dialog = $<HTMLDialogElement>('viewer')
const body = $('viewer-body')
let close = () => {}
dialog.addEventListener('close', () => { if (!dialog.open) { close(); close = () => {}; body.replaceChildren() } })
$('viewer-close').onclick = () => drop(dialog)

async function save(file: FileInfo) {
  try { download(await read(file), fileName(file.path)) } catch { toast('Die Datei lässt sich gerade nicht laden.') }
}

settings.openFile = ({ name, anchor }, edit) => {
  const file = findFile(name)
  if (!file) return toast(listed ? `„${name}“ gibt es nicht.` : 'Die Liste der Anhänge ist noch nicht da.')
  const pdf = /\.pdf$/i.test(name)
  if (!pdf && !isPicture(name)) return toast(`„${fileName(file.path)}“ kann Vault nicht anzeigen.`, 'Herunterladen', () => save(file))
  close()
  const message = el('p', 'muted', 'Wird geladen …')
  let open = true
  const failed = (error: unknown) => {
    console.warn(error)
    if (open) message.textContent = 'Das lässt sich gerade nicht anzeigen. Ohne Verbindung geht das nur mit Anhängen, die schon auf diesem Gerät sind.'
    if (open) body.replaceChildren(message)
  }
  body.className = pdf ? 'pdf' : 'picture-view'
  body.replaceChildren(message)
  body.scrollTop = 0
  $('viewer-title').textContent = fileName(file.path)
  $('viewer-place').textContent = ''
  const more = [button('Herunterladen', () => save(file))]
  if (edit) more.unshift(button('Im Text zeigen', () => { drop(dialog); edit() }))
  $('viewer-tools').replaceChildren(...more)
  close = () => { open = false }
  if (!dialog.open) openDialog(dialog)

  if (!pdf) {
    address(file).then(url => {
      if (!open) return
      const img = el('img', '')
      img.alt = file.path
      img.onerror = () => failed('broken')
      // As large as it is, or as large as fits.
      img.onclick = e => {
        const { left, top, width, height } = img.getBoundingClientRect()
        const x = (e.clientX - left) / width, y = (e.clientY - top) / height
        body.classList.toggle('large')
        body.scrollTo(x * img.offsetWidth - body.clientWidth / 2, y * img.offsetHeight - body.clientHeight / 2)
      }
      img.src = url
      body.replaceChildren(img)
    }).catch(failed)
    return
  }
  const page = Number(/^page=(\d+)/.exec(anchor)?.[1] ?? 1)
  import('./pdf').then(async ({ showPdf }) => {
    if (!open) return
    const shown = await showPdf(body, file, page, text => { $('viewer-place').textContent = text })
    if (!open) return shown.close()
    close = () => { open = false; shown.close() }
    const smaller = button('−', () => shown.zoom(-1)), larger = button('+', () => shown.zoom(1))
    smaller.ariaLabel = 'Kleiner'
    larger.ariaLabel = 'Größer'
    $('viewer-tools').prepend(smaller, larger)
  }).catch(failed)
}
