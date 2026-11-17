// The browser's side, in Chromium through the public proxy (scripts/test/ui.sh):
//   the proxy over TLS 1.3 with X25519MLKEM768, as Chromium's own security record says;
//   the face page saving the face of a signed-in account from a fake camera, its scan sealed;
//   the login page sending its call sealed and signing in with the password, no face check.
// The fake camera shows face.png (AI-generated, from facetec's UI gate) on a 640x480 frame.
import { readFileSync, writeFileSync } from 'node:fs'
import { chromium } from 'playwright'

const BASE = process.env.BASE
const TRUST = [`--ignore-certificate-errors-spki-list=${process.env.PROXY_SPKI}`]
const WIRE = 'application/vnd.amfatec.envelope'
let failed = 0
const check = (what, ok, seen = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}${seen ? `: ${seen}` : ''}`)
  if (!ok) failed++
}
const view = (page, v, timeout = 20000) => page.waitForFunction((v) => document.body.dataset.view === v, v, { timeout }).then(() => true, () => false)
const heading = (page) => page.locator('#screen h2').innerText().then((t) => t.replace(/\s+/g, ' '), () => '')

// The clip: the portrait drawn by a first browser, as BT.601 4:2:0 frames in a Y4M file
async function makeClip(file) {
  const W = 640
  const H = 480
  const gen = await chromium.launch({ args: ['--disable-dev-shm-usage'] })
  const page = await gen.newPage()
  const rgba = await page.evaluate(
    async ([png, W, H]) => {
      const img = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob())
      const c = new OffscreenCanvas(W, H)
      const g = c.getContext('2d')
      g.fillStyle = '#3a3733'
      g.fillRect(0, 0, W, H)
      // the face (about 122,168 in the picture) at the oval's centre, big enough for the guide's distance check
      const s = 1.9
      g.drawImage(img, W / 2 - 122 * s, 222 - 168 * s, img.width * s, img.height * s)
      const d = g.getImageData(0, 0, W, H).data
      let bin = ''
      for (let i = 0; i < d.length; i += 0x8000) bin += String.fromCharCode(...d.subarray(i, i + 0x8000))
      return btoa(bin)
    },
    [readFileSync('face.png').toString('base64'), W, H],
  )
  await gen.close()
  const px = Buffer.from(rgba, 'base64')
  const yuv = new Uint8ClampedArray((W * H * 3) / 2)
  for (let i = 0; i < W * H; i++) yuv[i] = 0.299 * px[4 * i] + 0.587 * px[4 * i + 1] + 0.114 * px[4 * i + 2]
  for (let y = 0; y < H / 2; y++) {
    for (let x = 0; x < W / 2; x++) {
      let r = 0
      let g = 0
      let b = 0
      for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
        const i = 4 * ((2 * y + dy) * W + 2 * x + dx)
        r += px[i] / 4
        g += px[i + 1] / 4
        b += px[i + 2] / 4
      }
      yuv[W * H + y * (W / 2) + x] = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b
      yuv[(W * H * 5) / 4 + y * (W / 2) + x] = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b
    }
  }
  const frame = Buffer.concat([Buffer.from('FRAME\n'), Buffer.from(yuv.buffer)])
  writeFileSync(file, Buffer.concat([Buffer.from(`YUV4MPEG2 W${W} H${H} F15:1 Ip A1:1 C420jpeg\n`), ...Array(15).fill(frame)]))
}

const clip = '/tmp/face.y4m'
await makeClip(clip)
const browser = await chromium.launch({
  args: [
    '--disable-dev-shm-usage', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist',
    '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-video-capture=${clip}`,
    ...TRUST,
  ],
})

// 1. TLS as Chromium negotiates it
{
  const page = await browser.newPage()
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Network.enable')
  const seen = []
  cdp.on('Network.responseReceived', ({ response }) => response.securityDetails && seen.push(response.securityDetails))
  await page.goto(`${BASE}/login`, { waitUntil: 'load' }).catch(() => {})
  const ok = seen.length > 0 && seen.every((d) => d.protocol === 'TLS 1.3' && d.keyExchangeGroup === 'X25519MLKEM768')
  check('Chromium reaches the proxy over TLS 1.3 with X25519MLKEM768', ok, [...new Set(seen.map((d) => `${d.protocol} ${d.keyExchangeGroup}`))].join(', '))
  await page.context().close()
}

// 2. The face page saves the face of a signed-in account (Account & Security, "Add my face")
{
  const ctx = await browser.newContext()
  await ctx.addCookies([{ name: 'token', value: process.env.TOKEN, domain: 'proxy', path: '/', httpOnly: true, secure: true, sameSite: 'Lax' }])
  const page = await ctx.newPage()
  const sent = []
  page.on('request', (r) => {
    const path = new URL(r.url()).pathname
    if (/^\/(v1\/(session|enroll|verify)|auth\/face-pass)$/.test(path)) sent.push({ path, type: r.headers()['content-type'] ?? '' })
  })
  await page.goto(`${BASE}/app`, { waitUntil: 'load' })
  check('/app opens the face page', new URL(page.url()).pathname === '/verify/index.html', page.url())
  const intro = await view(page, 'intro')
  const brand = await page
    .evaluate(async () => {
      await document.fonts.ready
      const logo = document.querySelector('.wordmark img')
      return {
        title: document.title,
        oldName: /amfatec|facetec/i.test(document.title + document.body.textContent),
        logo: !!logo && logo.complete && logo.naturalWidth > 0 && logo.getAttribute('src'),
        inter: [...document.fonts].some((f) => f.family.includes('Inter') && f.status === 'loaded'),
      }
    })
    .catch(() => null)
  check('face page: Ameritec IPS name and logo, the site font loaded, no AmFatec', brand?.title.includes('Ameritec IPS') && !brand.oldName && brand.logo === 'logo.svg' && brand.inter, JSON.stringify(brand))
  if (process.env.OUT) await page.waitForTimeout(1500).then(() => page.screenshot({ path: `${process.env.OUT}/face-page.png` }))
  await page.locator('#primary').click().catch(() => {})
  await view(page, 'demo')
  await page.locator('#skip').click().catch(() => {})
  const ready = await view(page, 'ready')
  check('face page: agreement, then ready to scan', intro && ready)
  await page.locator('#primary').click().catch(() => {})
  const live = await page
    .waitForFunction(() => {
      const v = document.getElementById('preview')
      return !!v && v.readyState >= 2 && v.videoWidth > 0
    }, null, { timeout: 20000 })
    .then(() => true, () => false)
  check('face page: the camera opens', live)
  const done = await view(page, 'result', 120000)
  const said = done ? await heading(page) : `no result: ${await page.locator('#stage-cue').innerText().catch(() => '')}`
  check('face page: the face is saved', done && /all set/i.test(said), said)
  if (process.env.OUT) await page.waitForTimeout(1500).then(() => page.screenshot({ path: `${process.env.OUT}/face-saved.png` }))
  check('face page: the scan went sealed, as a binary body', sent.some((s) => s.path === '/v1/enroll' && s.type === WIRE), sent.map((s) => `${s.path} ${s.type}`).join(', '))
  check('face page: it handed the face pass to the site', sent.some((s) => s.path === '/auth/face-pass'))
  await page.locator('#primary').click().catch(() => {})
  const home = await page.waitForURL((u) => u.pathname === '/dashboard', { timeout: 20000 }).then(() => true, () => false)
  const me = await page.evaluate(() => fetch('/api/auth/me').then((r) => r.status, () => 0))
  check('then back to the site, still signed in', home && me === 200, `${page.url()} /api/auth/me ${me}`)
  await ctx.close()
}

// 3. The login page: its call sealed, the password signs in, no face check
{
  const ctx = await browser.newContext()
  const page = await ctx.newPage()
  const calls = []
  page.on('request', (r) => {
    const path = new URL(r.url()).pathname
    if (path === '/api/auth/login' || path === '/api/sealed/session') calls.push({ path, type: r.headers()['content-type'] ?? '' })
  })
  await page.goto(`${BASE}/login`, { waitUntil: 'load' })
  await page.locator('#identifier').fill(process.env.EMAIL)
  await page.locator('#password').fill(process.env.PASSWORD)
  await page.getByRole('button', { name: 'Sign In' }).click()
  const home = await page.waitForURL((u) => u.pathname === '/dashboard', { timeout: 20000 }).then(() => true, () => false)
  const login = calls.find((c) => c.path === '/api/auth/login')
  check('login page: the call went sealed', login?.type === WIRE && calls.some((c) => c.path === '/api/sealed/session'), calls.map((c) => `${c.path} ${c.type}`).join(', '))
  const me = await page.evaluate(() => fetch('/api/auth/me').then((r) => r.status, () => 0))
  check('login page: the password signs in, straight to the dashboard', home && me === 200, `${page.url()} /api/auth/me ${me}`)
  await ctx.close()
}

await browser.close()
console.log(failed ? `BROWSER CHECKS FAILED: ${failed}` : 'ALL BROWSER CHECKS PASS')
process.exit(failed ? 1 : 0)
