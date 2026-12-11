import { createServer } from 'node:net'

/** A fake SMTP server (test helper): records the dialogue, refuses RCPT to `reject@…`. */
export function fakeSmtp() {
  const received: { commands: string[]; data: string }[] = []
  const server = createServer((socket) => {
    const session = { commands: [] as string[], data: '' }
    let inData = false
    let buffer = ''
    socket.write('220 fake ESMTP\r\n')
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      if (inData) {
        const end = buffer.indexOf('\r\n.\r\n')
        if (end < 0) return
        session.data = buffer.slice(0, end)
        buffer = buffer.slice(end + 5)
        inData = false
        received.push(session)
        socket.write('250 queued\r\n')
      }
      for (let i = buffer.indexOf('\r\n'); i >= 0 && !inData; i = buffer.indexOf('\r\n')) {
        const line = buffer.slice(0, i)
        buffer = buffer.slice(i + 2)
        session.commands.push(line)
        if (line.startsWith('EHLO')) socket.write('250-fake\r\n250 8BITMIME\r\n')
        else if (line.startsWith('RCPT') && line.includes('reject@'))
          socket.write('550 no such user\r\n')
        else if (line === 'DATA') {
          inData = true
          socket.write('354 go ahead\r\n')
        } else if (line === 'QUIT') socket.end('221 bye\r\n')
        else socket.write('250 ok\r\n')
      }
    })
  })
  return { server, received }
}
