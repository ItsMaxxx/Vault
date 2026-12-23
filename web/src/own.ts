import { sync } from './sync'
import { storage } from './ui'

// Settings of this browser that belong to one vault.

/** The first vault takes over what was set before there were several. */
export function ownSetting(name: string): string | null {
  const first = !sync.vaults.length || sync.vaults[0].id === sync.vault
  return storage(() => localStorage.getItem(`${name}-${sync.vault}`) ?? (first ? localStorage.getItem(name) : null)) ?? null
}
export const setOwn = (name: string, value: string) => storage(() => localStorage.setItem(`${name}-${sync.vault}`, value))
