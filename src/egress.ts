import { createServer, type Server } from 'node:http'
import { connect } from 'node:net'

/**
 * Egress proxy: the only way out of the sandbox for the browsers. It sits on the sandbox and
 * egress networks and only opens HTTPS tunnels (CONNECT, port 443) to an exact list of hosts:
 * the external origins of the scenario and its `egressHosts`. Everything else gets a 403.
 */

/** "host:443" → host when it is allowed, else undefined. */
export function allowedTunnel(target: string, allow: string[]): string | undefined {
  const match = target.toLowerCase().match(/^([a-z0-9.-]+):443$/)
  return match?.[1] && allow.includes(match[1]) ? match[1] : undefined
}

export function startEgressProxy(port: number, allow: string[]): Server {
  const server = createServer((req, res) => {
    // Plain HTTP through the proxy is refused: external origins must be https.
    console.log(`[egress] refused ${req.method} ${req.url}`)
    res.writeHead(403).end('ai-testers egress: https only, allowed hosts only')
  })
  server.on('connect', (req, client, head) => {
    const host = allowedTunnel(req.url ?? '', allow)
    if (!host) {
      console.log(`[egress] refused CONNECT ${req.url}`)
      client.end('HTTP/1.1 403 Forbidden\r\n\r\n')
      return
    }
    const upstream = connect(443, host, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      upstream.write(head)
      upstream.pipe(client)
      client.pipe(upstream)
    })
    upstream.on('error', () => client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'))
    client.on('error', () => upstream.destroy())
  })
  return server.listen(port, () =>
    console.log(`[egress] proxy on ${port}, allowed: ${allow.join(', ')}`),
  )
}

if (import.meta.main)
  startEgressProxy(3128, (process.env.EGRESS_ALLOW ?? '').split(',').filter(Boolean))
