import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { build, defineConfig } from 'vite'

const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('base64')

/** Files that pdf.js loads by their name. Its version is in the name of the folder, because the browser may keep `assets` for ever. */
function copyPdfFiles(dir: string) {
  const from = 'node_modules/pdfjs-dist'
  const { version } = JSON.parse(readFileSync(`${from}/package.json`, 'utf8'))
  const to = join(dir, 'assets', `pdf-${version}`)
  mkdirSync(to, { recursive: true })
  for (const part of ['standard_fonts', 'wasm']) {
    for (const name of readdirSync(join(from, part))) if (!/wasm$|^quickjs|^LICENSE_.*(QCMS|QUICKJS)$/.test(name)) copyFileSync(join(from, part, name), join(to, name))
  }
}

/** What the server itself runs, see src/server-facts.ts. No page asks for it, so the service worker does not keep it. */
const buildServerFacts = (dir: string) => build({
  configFile: false, logLevel: 'warn',
  build: { outDir: dir, emptyOutDir: false, copyPublicDir: false, lib: { entry: 'src/server-facts.ts', name: 'vault', formats: ['iife'], fileName: () => 'server/facts.js' } }
})

export default defineConfig({
  // The warning would show up in the window of Start.cmd. The page is one file on purpose, only what draws formulas is loaded later.
  // The service worker keeps all files, so it is complete without a connection as well.
  build: { chunkSizeWarningLimit: 2000 },
  plugins: [{
    name: 'service-worker',
    async writeBundle({ dir }) {
      copyPdfFiles(dir!)
      const files: Record<string, string> = {}
      for (const name of readdirSync(dir!, { recursive: true }) as string[]) {
        const file = join(dir!, name)
        if (statSync(file).isFile()) files[`/${relative(dir!, file).replaceAll('\\', '/')}`.replace('/index.html', '/')] = `sha256-${hash(readFileSync(file))}`
      }
      const list = JSON.stringify(files)
      writeFileSync(join(dir!, 'sw.js'), readFileSync('src/sw.js', 'utf8').replace('__FILES__', list).replace('__VERSION__', JSON.stringify(hash(list))))
      // Only now: the list above has everything that is in the folder.
      await buildServerFacts(dir!)
    }
  }]
})
