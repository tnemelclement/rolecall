import { createServer } from 'node:http'
import { connect } from 'node:net'

/**
 * HTTPS CONNECT proxy with a host allowlist. Testers live on an internal Docker network with no
 * route to the internet; this proxy is their only way out, and it only opens tunnels to the
 * allowed hosts on port 443 (the Anthropic API by default).
 */
export function isAllowed(target: string, allowedHosts: string[]): boolean {
  const [host, port] = target.split(':')
  return port === '443' && host !== undefined && allowedHosts.includes(host.toLowerCase())
}

export function startEgressProxy(port: number, allowedHosts: string[]): void {
  const server = createServer((_req, res) => {
    res.writeHead(405).end('Only CONNECT is supported')
  })
  server.on('connect', (req, clientSocket, head) => {
    const target = req.url ?? ''
    if (!isAllowed(target, allowedHosts)) {
      console.log(`[egress] blocked ${target}`)
      clientSocket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
      return
    }
    const [host = '', p = '443'] = target.split(':')
    const upstream = connect(Number(p), host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      upstream.write(head)
      upstream.pipe(clientSocket)
      clientSocket.pipe(upstream)
    })
    upstream.on('error', () => clientSocket.destroy())
    clientSocket.on('error', () => upstream.destroy())
  })
  server.listen(port, () => console.log(`[egress] proxy on ${port}, allows ${allowedHosts}`))
}
