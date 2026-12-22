// Stands in for the Rust server in the tests until that one is ready. Same options, same output line, same protocol,
// but it reads the folder only once and never writes to it.
import { createHash, randomUUID } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { IncomingMessage } from 'node:http'
import { extname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { WebSocketServer } from 'ws'
import type { WebSocket } from 'ws'
import * as Y from 'yjs'

const { values: args } = parseArgs({ options: {
  state: { type: 'string' }, web: { type: 'string' }, port: { type: 'string', default: '8080' }, notes: { type: 'string' }, demo: { type: 'boolean' }
} })
const folder = args.demo ? join(args.state!, 'notes') : args.notes!
if (args.demo && !existsSync(folder)) cpSync('demo', folder, { recursive: true })

interface Doc { id: string; path: string; seq: number; deleted: number | null; doc: Y.Doc }
interface Revision { id: number; doc: string; created_at: number; kind: string; path: string; text: string }
const docs = new Map<string, Doc>()
let revisions: Revision[] = []
let vault: string = randomUUID()
let seq = 0

const file = join(args.state!, 'standin.json')
const text = (d: Doc) => d.doc.getText('md').toString()
const key = (path: string) => path.normalize('NFC').toLowerCase()

function save() {
  const list = [...docs.values()].map(d => ({ ...d, doc: Buffer.from(Y.encodeStateAsUpdate(d.doc)).toString('base64') }))
  writeFileSync(`${file}.tmp`, JSON.stringify({ vault, seq, revisions, docs: list }))
  renameSync(`${file}.tmp`, file)
}
function revision(d: Doc, kind: string) {
  if (revisions.findLast(r => r.doc === d.id)?.text === text(d)) return
  revisions.push({ id: revisions.length + 1, doc: d.id, created_at: Date.now(), kind, path: d.path, text: text(d) })
}

mkdirSync(args.state!, { recursive: true })
if (existsSync(file)) {
  const s = JSON.parse(readFileSync(file, 'utf8'))
  ;({ vault, seq, revisions } = s)
  for (const d of s.docs) {
    const doc = new Y.Doc()
    Y.applyUpdate(doc, Buffer.from(d.doc, 'base64'))
    docs.set(d.id, { ...d, doc })
  }
} else {
  for (const name of readdirSync(folder, { recursive: true }) as string[]) {
    if (!name.endsWith('.md')) continue
    const d: Doc = { id: randomUUID(), path: name.replaceAll('\\', '/'), seq: ++seq, deleted: null, doc: new Y.Doc() }
    d.doc.getText('md').insert(0, readFileSync(join(folder, name), 'utf8').replaceAll('\r\n', '\n'))
    docs.set(d.id, d)
    revision(d, 'import')
  }
  save()
}

const clients = new Set<WebSocket>()
const listed = (d: Doc) => ({ id: d.id, path: d.path, seq: d.seq })
const tell = (m: object, to: Iterable<WebSocket> = clients) => { for (const c of to) c.send(JSON.stringify(m)) }
const idBytes = (id: string) => Buffer.from(id.replaceAll('-', ''), 'hex')
function frame(kind: number, id: string, n: number, payload: Uint8Array) {
  const head = Buffer.alloc(25)
  head[0] = kind
  idBytes(id).copy(head, 1)
  head.writeBigUInt64BE(BigInt(n), 17)
  return Buffer.concat([head, payload])
}
const number = (n: number) => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b }
const taken = (path: string, id: string) => [...docs.values()].some(d => d.deleted === null && d.id !== id && key(d.path) === key(path))
const valid = (path: string) => path.endsWith('.md') && path.split('/').every(p => p && !/^[. ]|[. ]$|[<>:"\\|?*#^[\]]/.test(p))
function free(path: string, id: string) {
  let now = path
  for (let n = 2; taken(now, id); n++) now = path.replace(/\.md$/, ` ${n}.md`)
  return now
}

function change(d: Doc, edit: () => void, except?: WebSocket) {
  const before = Y.encodeStateVector(d.doc)
  edit()
  d.seq = ++seq
  save()
  const update = Y.encodeStateAsUpdate(d.doc, before)
  for (const c of clients) if (c !== except) c.send(frame(19, d.id, d.seq, update))
}
function revive(d: Doc) {
  d.deleted = null
  d.path = free(d.path, d.id)
  d.seq = ++seq
  save()
  tell({ t: 'doc', ...listed(d) })
}

function push(c: WebSocket, id: string, n: number, data: Uint8Array) {
  const d = docs.get(id)
  if (!d) return tell({ t: 'refused', id, op: 'push', reason: 'unknown' }, [c])
  const next = new Y.Doc()
  Y.applyUpdate(next, Y.encodeStateAsUpdate(d.doc))
  Y.applyUpdate(next, data)
  if (next.store.pendingStructs || next.store.pendingDs) return c.send(frame(20, id, n, Y.encodeStateVector(d.doc)))
  if (next.getText('md').length > 8_000_000) return tell({ t: 'refused', id, op: 'push', reason: 'too_large' }, [c])
  const same = Y.equalSnapshots(Y.snapshot(next), Y.snapshot(d.doc))
  const sameText = next.getText('md').toString() === text(d)
  if (d.deleted === null) {
    if (!same) change(d, () => Y.applyUpdate(d.doc, data), c)
    return c.send(frame(18, id, n, number(d.seq)))
  }
  if (!same) { Y.applyUpdate(d.doc, data); save() }
  if (!sameText) revive(d)
  c.send(frame(18, id, n, number(d.seq)))
  if (sameText) tell({ t: 'gone', id }, [c])
}

function command(c: WebSocket, m: any) {
  if (m.t === 'ping') return tell({ t: 'pong' }, [c])
  if (m.t === 'hello') {
    clients.add(c)
    return tell({ t: 'welcome', vault, seq, docs: [...docs.values()].filter(d => d.deleted === null).map(listed), problems: [] }, [c])
  }
  let d = docs.get(m.id)
  if (m.t === 'create') {
    if (d) return tell(d.deleted === null ? { t: 'doc', ...listed(d) } : { t: 'gone', id: m.id }, [c])
    const path = m.path.split('/').map((p: string) => p.replace(/[<>:"\\|?*#^[\]]/g, '-').replace(/^[. ]+|[. ]+$/g, '') || '-').join('/')
    d = { id: m.id, path: free(path, m.id), seq: ++seq, deleted: null, doc: new Y.Doc() }
    docs.set(m.id, d)
    save()
    return tell({ t: 'doc', ...listed(d) })
  }
  const refuse = (reason: string) => tell({ t: 'refused', id: m.id, op: m.t, reason }, [c])
  if (!d) return refuse('unknown')
  if (m.t === 'rename') {
    if (!valid(m.path)) return refuse('path_invalid')
    if (taken(m.path, d.id)) return refuse('path_taken')
    const name = (path: string) => path.slice(0, -3).split('/').pop()!
    const was = name(d.path)
    d.path = m.path
    d.seq = ++seq
    save()
    tell({ t: 'doc', ...listed(d) })
    for (const other of docs.values()) {
      const t = other.doc.getText('md')
      const links = [...text(other).matchAll(/\[\[([^\]|#]+)/g)].filter(l => l[1] === was).reverse()
      if (links.length) change(other, () => { for (const l of links) { t.delete(l.index + 2, was.length); t.insert(l.index + 2, name(m.path)) } })
    }
  } else if (m.t === 'delete') {
    revision(d, 'delete')
    d.deleted = Date.now()
    d.seq = ++seq
    save()
    tell({ t: 'gone', id: d.id })
  } else if (m.t === 'restore') revive(d)
  else if (m.t === 'revert') {
    const rev = revisions.find(r => r.id === m.rev && r.doc === m.id)
    if (!rev) return refuse('unknown')
    revision(d, 'revert')
    change(d, () => { const t = d.doc.getText('md'); t.delete(0, t.length); t.insert(0, rev.text) })
  }
}

const csp = "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
const types: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' }
const allowed = (r: IncomingMessage) => (args.demo ? /^(localhost|[\d.]+)(:\d+)?$/ : /^(localhost|127\.0\.0\.1)(:\d+)?$/).test(r.headers.host ?? '')

function answer(url: string): [string, string | Buffer] | undefined {
  const [, id] = /^\/api\/v1\/docs\/([^/]+)\/revisions$/.exec(url) ?? []
  if (id) return ['application/json', JSON.stringify(revisions.filter(r => r.doc === id).reverse().map(({ text, doc, ...r }) => r))]
  const [, rev] = /^\/api\/v1\/revisions\/(\d+)$/.exec(url) ?? []
  if (rev) return ['text/plain; charset=utf-8', revisions.find(r => r.id === Number(rev))!.text]
  if (url === '/api/v1/trash') {
    return ['application/json', JSON.stringify([...docs.values()].filter(d => d.deleted !== null).map(d => ({ id: d.id, path: d.path, deleted_at: d.deleted })))]
  }
  const path = join(args.web!, url === '/' ? 'index.html' : url)
  return existsSync(path) ? [types[extname(path)], readFileSync(path)] : undefined
}
const http = createServer((q, r) => {
  const found = allowed(q) ? answer(new URL(q.url!, 'http://x').pathname) : undefined
  r.writeHead(found ? 200 : 404, { 'Content-Security-Policy': csp, 'Cache-Control': 'no-cache', ...found && { 'Content-Type': found[0], ETag: createHash('sha256').update(found[1]).digest('hex') } })
  r.end(found?.[1])
})
new WebSocketServer({
  server: http, path: '/api/v1/sync',
  handleProtocols: p => p.has('vault-sync.v1') && 'vault-sync.v1',
  verifyClient: ({ origin, req }: { origin: string; req: IncomingMessage }) => allowed(req) && origin === `http://${req.headers.host}`
}).on('connection', c => {
  c.on('close', () => clients.delete(c))
  c.on('message', (data: Buffer, binary) => {
    if (!binary) return command(c, JSON.parse(data.toString()))
    const id = data.toString('hex', 1, 17).replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5')
    const n = Number(data.readBigUInt64BE(17))
    const payload = new Uint8Array(data.subarray(25))
    if (data[0] === 2) return push(c, id, n, payload)
    const d = docs.get(id)
    if (d?.deleted === null) c.send(frame(17, id, d.seq, Y.encodeStateAsUpdate(d.doc, payload.length ? payload : undefined)))
  })
})
http.listen(Number(args.port), '127.0.0.1', () => console.log(`Vault: http://127.0.0.1:${(http.address() as { port: number }).port}`))
