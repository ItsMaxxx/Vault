import { networkInterfaces } from 'node:os'
import { defineConfig } from 'vite'

/** Addresses of virtual networks (WSL, Docker, virtual machines) exist only on this computer. */
const virtual = new Set(Object.entries(networkInterfaces())
  .filter(([name]) => /vEthernet|WSL|Docker|VirtualBox|VMware/i.test(name))
  .flatMap(([, list]) => list!.map(a => a.address)))

export default defineConfig({
  plugins: [{
    name: 'print-addresses',
    configureServer(server) {
      server.printUrls = () => {
        const { local = [], network = [] } = server.resolvedUrls ?? {}
        console.log(`\n  Am PC:             ${local[0]}`)
        for (const url of network) if (!virtual.has(new URL(url).hostname)) console.log(`  Handy im WLAN:     ${url}`)
        console.log()
      }
    }
  }]
})
