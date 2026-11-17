// Sealed API calls on the running test stack (server/src/face/sealed.js): a sensitive route takes only
// a sealed request, answers sealed (refusals too), and each sealed call is single use, bound to its
// route, its key and its time.
//   docker compose ... run --rm --no-deps -v ./server/test:/app/server/test:ro server node test/sealed-stack.mjs
import { randomBytes } from 'node:crypto'
import { Browser, checker, expect, keygen, now } from './lib.mjs'

const { check, failed } = checker()
const b = new Browser()
const login = { method: 'email', email: `sealed-${randomBytes(3).toString('hex')}@test.invalid`, password: 'Not-an-account-1' }

await check('a sensitive route refuses a plain request: 400', async () => {
  const r = await b.call('POST', '/api/auth/login', { body: login, plain: true })
  expect(r.status === 400 && r.body?.code === 'SEALED_REQUIRED', `${r.status} ${JSON.stringify(r.body)}`)
  return `${r.status} ${r.body.code}`
})

await check('/api/sealed/session refuses anything but an envelope: 400', async () => {
  const r = await b.raw('POST', '/api/sealed/session', { body: { hello: 'world' } })
  expect(r.status === 400, `${r.status} ${JSON.stringify(r.body)}`)
  return `${r.status} ${r.body?.code}`
})

let built
await check('a sealed call: the reply is sealed on the wire and opens to the answer', async () => {
  built = await b.seal('POST', '/api/auth/login', { body: login })
  const wire = await b.raw('POST', '/api/auth/login', { body: built.wire })
  expect(wire.body?.kem_ct && !('code' in wire.body), `on the wire: ${wire.status} ${JSON.stringify(wire.body).slice(0, 80)}`)
  const again = await b.seal('POST', '/api/auth/login', { body: login })
  const r = await b.send('POST', '/api/auth/login', again)
  expect(r.sealed && r.status === 401 && r.body.code === 'INVALID_CREDENTIALS', `${r.status} ${JSON.stringify(r.body)}`)
  return 'sealed envelope on the wire; opened: INVALID_CREDENTIALS'
})

await check('the same sealed request again: 409', async () => {
  const r = await b.send('POST', '/api/auth/login', built)
  expect(r.status === 409 && r.body?.code === 'SEALED_REFUSED', `${r.status} ${JSON.stringify(r.body)}`)
  return `${r.status} ${r.body.message}`
})

await check('a call sealed for one route, sent to another: 400', async () => {
  const forLogin = await b.seal('POST', '/api/auth/login', { body: login })
  const r = await b.send('POST', '/api/auth/resend-verification', forLogin)
  expect(r.status === 400 && /route/.test(r.body?.message), `${r.status} ${JSON.stringify(r.body)}`)
  return `${r.status} ${r.body.message}`
})

await check('a byte changed in the sealed request: 401', async () => {
  const c = await b.seal('POST', '/api/auth/login', { body: login })
  const wire = c.wire.slice()
  wire[wire.length - 1] ^= 1
  const r = await b.send('POST', '/api/auth/login', c, {}, wire)
  expect(r.status === 401, `${r.status} ${JSON.stringify(r.body)}`)
  return `${r.status} ${r.body?.message}`
})

await check("a nonce issued to one key, the call signed by another: 401", async () => {
  const c = await b.seal('POST', '/api/auth/login', { body: login, wireSigner: await keygen.sig() })
  const r = await b.send('POST', '/api/auth/login', c)
  expect(r.status === 401, `${r.status} ${JSON.stringify(r.body)}`)
  return `${r.status} ${r.body?.message}`
})

await check('manifest time outside the window: 410', async () => {
  const c = await b.seal('POST', '/api/auth/login', { body: login, ts: now() - 1000 })
  const r = await b.send('POST', '/api/auth/login', c)
  expect(r.status === 410, `${r.status} ${JSON.stringify(r.body)}`)
  return `${r.status} ${r.body?.message}`
})

await check('a refusal from the route comes back sealed too', async () => {
  const r = await b.call('POST', '/api/auth/reset-password', { body: { email: login.email, code: '000000', password: 'New-password-1', confirmPassword: 'New-password-1' } })
  expect(r.status === 400 && r.sealed && r.body.code === 'CODE_INVALID', `${r.status} sealed=${r.sealed} ${JSON.stringify(r.body)}`)
  return `${r.status} ${r.body.code}, sealed`
})

console.log(failed() ? `SEALED CHECKS FAILED: ${failed()}` : 'ALL SEALED CHECKS PASS')
process.exit(failed() ? 1 : 0)
