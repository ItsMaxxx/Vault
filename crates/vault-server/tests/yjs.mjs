// Devices with the real Yjs, as in the browser. They write, go offline, send twice and in the wrong order.
// Usage: node yjs.mjs <web folder> <port> <note id> <changes per device>
import { createRequire } from 'node:module'
import { join } from 'node:path'

const [web, port, id, changes] = process.argv.slice(2)
const Y = createRequire(join(web, 'package.json'))('yjs')

let seed = 7
const below = n => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
  return Math.floor(seed / 2 ** 32 * n)
}
const idBytes = Buffer.from(id.replaceAll('-', ''), 'hex')
const pieces = ['a', 'ein Wort ', '\n', '🍵', '👩‍👧', 'e\u0301', '- [[Tee]]\n', 'ü']

class Device {
  doc = new Y.Doc()
  text = this.doc.getText('md')
  number = 0
  open = new Map()
  resyncs = 0
  parts = []

  constructor() {
    this.doc.on('update', (update, origin) => {
      if (origin !== this) this.open.set(++this.number, update)
    })
  }

  connect() {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/api/v1/sync`, { protocols: ['vault-sync.v1'], headers: { origin: `http://127.0.0.1:${port}` } })
      socket.binaryType = 'arraybuffer'
      socket.onopen = () => socket.send('{"t":"hello","proto":1}')
      socket.onerror = reject
      socket.onmessage = ({ data }) => {
        if (typeof data === 'string') {
          if (data === '{"t":"pong"}') return
          if (JSON.parse(data).t !== 'welcome') throw new Error(data)
          this.socket = socket
          this.complete = false
          this.sent = new Set()
          this.parts = []
          this.frame(1, 0, Y.encodeStateVector(this.doc))
          resolve()
        } else this.receive(Buffer.from(data))
      }
    })
  }

  receive(message) {
    const number = Number(message.readBigUInt64BE(17))
    this.parts.push(message.subarray(25))
    if (message[0] === 21) return
    const payload = Buffer.concat(this.parts.splice(0))
    if (message[0] === 17) {
      Y.applyUpdate(this.doc, payload, this)
      this.complete = true
    } else if (message[0] === 18) this.open.delete(number)
    else if (message[0] === 19) this.complete && Y.applyUpdate(this.doc, payload, this)
    else if (message[0] === 20) {
      this.resyncs++
      this.frame(2, number, Y.encodeStateAsUpdate(this.doc, payload))
    } else throw new Error(`kind ${message[0]}`)
  }

  frame(kind, number, payload) {
    // Longer messages travel in pieces.
    for (; payload.length > 16_000; payload = payload.subarray(16_000)) this.frame(21, 0, payload.subarray(0, 16_000))
    const head = Buffer.alloc(25)
    head[0] = kind
    idBytes.copy(head, 1)
    head.writeBigUInt64BE(BigInt(number), 17)
    this.socket.send(Buffer.concat([head, payload]))
  }

  /** Open changes, some twice, sometimes the newest first. */
  push(careless) {
    const list = [...this.open].filter(([n]) => !careless || !this.sent.has(n) || !below(30))
    if (careless && !below(3)) list.reverse()
    for (const [number, update] of list) {
      this.frame(2, number, update)
      this.sent.add(number)
    }
  }

  edit() {
    const chars = [...this.text.toString()]
    const start = below(chars.length + 1)
    const removed = chars.slice(start, start + (chars.length > 3000 ? 800 : below(4))).join('').length
    const at = chars.slice(0, start).join('').length
    this.doc.transact(() => {
      if (removed) this.text.delete(at, removed)
      this.text.insert(at, pieces[below(pieces.length)])
    })
  }
}

const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
const devices = Array.from({ length: 4 }, () => new Device())
await Promise.all(devices.map(async device => {
  await device.connect()
  for (let n = 0; n < changes; n++) {
    device.edit()
    if (device.socket && !below(4)) device.push(true)
    if (device.socket && !below(100)) {
      device.socket.onmessage = null
      device.socket.close()
      device.socket = undefined
    } else if (!device.socket && !below(40)) await device.connect()
    await pause(1)
    // Nobody types faster than the server saves.
    if (device.socket && device.open.size > 50) device.push(true)
    for (let i = 0; i < 1000 && device.socket && device.open.size > 50; i++) await pause(5)
  }
}))
for (const device of devices) {
  if (!device.socket) await device.connect()
  device.push(false)
}
const deadline = Date.now() + 30_000
while (devices.some(d => d.open.size || !d.complete)) {
  if (Date.now() > deadline) throw new Error('not everything was confirmed')
  await pause(20)
}
// All have confirmed everything; one more question brings what is still on its way.
for (const device of devices) {
  device.complete = false
  device.frame(1, 0, Y.encodeStateVector(device.doc))
}
while (devices.some(d => !d.complete)) await pause(20)
console.log(JSON.stringify(devices.map(d => ({
  text: d.text.toString(),
  vector: Object.fromEntries(Y.decodeStateVector(Y.encodeStateVector(d.doc))),
  resyncs: d.resyncs
}))))
process.exit(0)
