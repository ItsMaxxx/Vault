import { defineConfig, devices } from '@playwright/test'

// Vite allows one dev server per project. If Start.cmd is running: VAULT_URL=http://localhost:5173 npm test
const url = process.env.VAULT_URL

export default defineConfig({
  testDir: 'tests',
  fullyParallel: true,
  workers: 6,
  timeout: 15_000,
  expect: { timeout: 2_000 },
  use: { baseURL: url ?? 'http://127.0.0.1:5199' },
  webServer: url ? undefined : { command: 'npx vite --host 127.0.0.1 --port 5199 --strictPort', url: 'http://127.0.0.1:5199', reuseExistingServer: false },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'] } },
    { name: 'phone', use: { ...devices['Galaxy S24'] } }
  ]
})
