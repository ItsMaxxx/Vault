// Vite fills in the names and checksums of all built files.
const FILES = __FILES__
const CACHE = `vault-${__VERSION__}`

// The checksums make sure that one cache holds exactly one build, even if the server is updated in between.
addEventListener('install', event => event.waitUntil((async () => {
  const cache = await caches.open(CACHE)
  await Promise.all(Object.entries(FILES).map(async ([url, integrity]) => {
    // The name of an asset has a checksum of its content, so one from an earlier build need not be fetched again. The formulas are large.
    const same = url.startsWith('/assets/') && await caches.match(url)
    if (same) await cache.put(url, same)
    else await cache.add(new Request(url, { integrity, cache: 'reload' }))
  }))
  await skipWaiting()
})()))

// The previous build stays: a page that is just opening may still ask for its files.
addEventListener('activate', event => event.waitUntil((async () => {
  for (const name of (await caches.keys()).slice(0, -2)) await caches.delete(name)
})()))

addEventListener('fetch', event => {
  const { request } = event
  const url = new URL(request.url)
  if (request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return
  event.respondWith((async () => {
    // Only `/` has the same name in every build, and it must come from this one. All others carry a checksum in their name.
    const own = await (await caches.open(CACHE)).match(url.pathname)
    return own ?? await caches.match(request) ?? fetch(request)
  })())
})
