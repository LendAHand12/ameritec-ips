// A signed-in account with no face yet for the browser check (scripts/test/ui.sh): signed up through
// the sealed calls with its ID photos and password, its email code confirmed. Prints its email, its
// session cookie and its password on the last line.
import { randomBytes } from 'node:crypto'
import mongoose from 'mongoose'
import env from '../src/config/env.js'
import { Browser } from './lib.mjs'

await mongoose.connect(env.mongodbUri)
const tag = randomBytes(3).toString('hex')
const referralCode = `UI${tag.toUpperCase()}`
await mongoose.connection.collection('users').insertOne({ fullName: 'Referrer', email: `uiref-${tag}@test.invalid`, phone: `+44740033${tag.slice(0, 4)}`, referralCode, emailVerified: true })
await mongoose.disconnect()

const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000' + '1f15c4890000000d49444154789c6360000000000200015e2c38a40000000049454e44ae426082', 'hex')
const email = `ui-${tag}@test.invalid`
const password = 'Browser-check-1'
const b = new Browser()
const form = new FormData()
for (const [k, v] of Object.entries({ fullName: 'Browser Person', email, phoneCountry: 'GB', phoneNumber: '7400123458', referralCode, password, confirmPassword: password, documentType: 'passport', acceptTerms: 'true' })) form.append(k, v)
for (const f of ['documentFront', 'documentBack', 'supportingDocument']) form.append(f, new Blob([PNG], { type: 'image/png' }), `${f}.png`)
const signup = await b.call('POST', '/api/auth/register', { form })
if (signup.status !== 201) throw new Error(`sign-up ${signup.status} ${JSON.stringify(signup.body)}`)
const code = (await (await fetch(`http://mail:8025/last?to=${encodeURIComponent(email)}`)).text()).match(/(\d{6}) is your/)?.[1]
const verified = await b.call('POST', '/api/auth/verify-email', { body: { email, code } })
if (verified.body?.user?.email !== email) throw new Error(`email code ${verified.status} ${JSON.stringify(verified.body)}`)
console.log(`${email} ${b.jar.get('token')} ${password}`)
