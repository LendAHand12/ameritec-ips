// The test stack's mail server: takes every message over plain SMTP on 2525 and keeps the last one
// per recipient in memory, for the checks to read at GET http://mail:8025/last?to=<address>.
// Test stack only (docker-compose.test.yml).
import http from 'node:http'
import net from 'node:net'

const last = new Map()

net
  .createServer((socket) => {
    socket.setEncoding('utf8')
    let buffer = ''
    let data = null
    let to = []
    const say = (line) => socket.write(`${line}\r\n`)
    say('220 sink ready')
    socket.on('data', (chunk) => {
      buffer += chunk
      let i
      while ((i = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, i)
        buffer = buffer.slice(i + 2)
        if (data !== null) {
          if (line === '.') {
            for (const r of to) last.set(r, data.join('\n'))
            data = null
            to = []
            say('250 queued')
          } else data.push(line.startsWith('..') ? line.slice(1) : line)
          continue
        }
        const verb = line.slice(0, 4).toUpperCase()
        if (verb === 'EHLO') say('250-sink\r\n250 AUTH PLAIN LOGIN')
        else if (verb === 'HELO') say('250 sink')
        else if (verb === 'AUTH') say('235 ok')
        else if (verb === 'MAIL') say('250 ok')
        else if (verb === 'RCPT') {
          to.push((line.match(/<([^>]+)>/)?.[1] ?? '').toLowerCase())
          say('250 ok')
        } else if (verb === 'DATA') {
          data = []
          say('354 go on')
        } else if (verb === 'QUIT') {
          say('221 bye')
          socket.end()
        } else say('250 ok')
      }
    })
    socket.on('error', () => {})
  })
  .listen(2525)

http
  .createServer((req, res) => {
    const to = (new URL(req.url, 'http://mail').searchParams.get('to') ?? '').toLowerCase()
    const message = last.get(to)
    res.writeHead(message ? 200 : 404, { 'Content-Type': 'text/plain' })
    res.end(message ?? 'none')
  })
  .listen(8025)
