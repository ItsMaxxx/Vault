import { allSent, request, sync } from './sync'
import { $, explain, online, toast } from './ui'

// Asking the server for something, and saying it if that takes a while or does not work.

async function patiently<T>(answer: Promise<T>): Promise<T> {
  const timer = setTimeout(() => toast('Einen Moment …'), 500)
  try { return await answer } finally {
    clearTimeout(timer)
    if ($('toast-text').textContent === 'Einen Moment …') $('toast').hidden = true
  }
}

/** Over the connection of this window: renames, deletes and the like. */
export async function ask(...what: Parameters<typeof request>) {
  const answer = await patiently(request(...what))
  $('toast').hidden = true
  if (answer.refused) return void explain(answer.refused)
  return answer
}

async function call(url: string, options?: RequestInit): Promise<Response | undefined> {
  const r = await patiently(fetch(`/api/v1/vaults/${sync.vault}/${url}`, options).catch(() => undefined))
  if (r?.ok) return r
  explain(!r ? options ? 'lost' : 'offline' : r.status === 401 ? 'signedout' : (await r.json().catch(() => ({}))).error ?? 'failed')
}
export const get = async (url: string) => online() ? call(url) : undefined
/** Changes something. What was written here before belongs to it. */
export async function change(url: string, body?: object, method = 'POST'): Promise<any> {
  if (!online()) return
  if (!await patiently(allSent())) return void explain(sync.state === 'online' ? 'unsent' : 'offline')
  const r = await call(url, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) })
  return r?.json()
}
