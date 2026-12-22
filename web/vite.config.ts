import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { defineConfig } from 'vite'

const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('base64')

export default defineConfig({
  plugins: [{
    name: 'service-worker',
    writeBundle({ dir }) {
      const files: Record<string, string> = {}
      for (const name of readdirSync(dir!, { recursive: true }) as string[]) {
        const file = join(dir!, name)
        if (statSync(file).isFile()) files[`/${relative(dir!, file).replaceAll('\\', '/')}`.replace('/index.html', '/')] = `sha256-${hash(readFileSync(file))}`
      }
      const list = JSON.stringify(files)
      writeFileSync(join(dir!, 'sw.js'), readFileSync('src/sw.js', 'utf8').replace('__FILES__', list).replace('__VERSION__', JSON.stringify(hash(list))))
    }
  }]
})
