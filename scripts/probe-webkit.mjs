// WebKit probe: the engine the iPads actually run.
//
// Three Dec 19 reports all say "only on my iPad": the play button won't start,
// entering the earth view stops the prayer and the controls stay dead until a
// refresh, and the active play button + active chip paint white text on the
// gold background. Every gate here runs in Chromium, which cannot see any of
// it - so this runs the same app in Playwright's WebKit (the Safari engine)
// at iPad geometry and reports:
//
//   1. computed styles of the gold controls (white text would show up as a
//      color mismatch against the #0d2214 every stylesheet rule asks for),
//   2. the playback lifecycle: first play -> earth view -> back -> pause ->
//      resume, recording store + engine state at each step,
//   3. any uncaught page error, which Chromium never throws.
//
// Usage: node scripts/probe-webkit.mjs
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import net from 'node:net'
import { mkdirSync } from 'node:fs'
import { killTree, coldSafePage, COLD_READY_TIMEOUT } from './lib/devserver.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SHOTS = path.join(ROOT, '.shots')

async function freePort() {
  return new Promise((res) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port
      s.close(() => res(p))
    })
  })
}

const port = await freePort()
const APP = process.env.APP_URL || `http://127.0.0.1:${port}`
const viteBin = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js')
const server = process.env.APP_URL
  ? null
  : spawn(process.execPath, [viteBin, '--host', '127.0.0.1', '--port', String(port)], {
      cwd: ROOT,
      stdio: 'ignore',
      windowsHide: true
    })

let up = false
for (let i = 0; i < 40; i++) {
  try {
    if ((await fetch(APP)).ok) {
      up = true
      break
    }
  } catch {}
  await new Promise((r) => setTimeout(r, 500))
}
if (!up) {
  killTree(server)
  console.error(`[webkit] no app at ${APP} - the dev server never came up`)
  process.exit(2)
}

mkdirSync(SHOTS, { recursive: true })
const { webkit } = await import('playwright')

let failures = 0
const fail = (msg) => {
  failures++
  console.log(`[webkit] FAIL  ${msg}`)
}
const ok = (msg) => console.log(`[webkit] ok    ${msg}`)

// iPad 10.2in landscape - the geometry the arrow report came from.
const browser = await webkit.launch()
const context = await browser.newContext({
  viewport: { width: 1180, height: 820 },
  deviceScaleFactor: 2,
  hasTouch: true,
  isMobile: true
})
const page = await coldSafePage(context)
const pageErrors = []
// Console noise that only exists because this probe runs without a sync
// backend or a Cloudflare edge behind it - none of it is an app fault, and
// reporting it as one makes the probe useless as a gate.
const DEV_NOISE =
  /WebSocket|cloudflareinsights|cdn-cgi\/rum|Access-Control-Allow-Origin|Beacon API|Failed to load resource/
page.on('pageerror', (e) => {
  const msg = String(e && e.message ? e.message : e)
  if (!DEV_NOISE.test(msg)) pageErrors.push(msg)
})
page.on('console', (m) => {
  if (m.type() === 'error' && !DEV_NOISE.test(m.text())) pageErrors.push(`console: ${m.text()}`)
})

await page.goto(APP, { waitUntil: 'load' })
await page.waitForFunction(() => !!window.__store, null, { timeout: COLD_READY_TIMEOUT })
await page.evaluate(() => document.querySelector('.onboard-skip, .onboard-begin')?.click())
await page.waitForTimeout(400)

// ---- 1. computed colors of the gold controls --------------------------------
const GOLD = 'rgb(13, 34, 20)' // #0d2214 - what every rule asks for
await page.evaluate(() => {
  location.hash = '#/pray/buddhism/mani'
})
await page.waitForFunction(() => !!document.querySelector('.prayer-stage'), null, {
  timeout: COLD_READY_TIMEOUT
})
await page.waitForTimeout(400)

const styles = await page.evaluate(() => {
  const read = (sel) => {
    const el = document.querySelector(sel)
    if (!el) return null
    const cs = getComputedStyle(el)
    return {
      color: cs.color,
      fill: cs.webkitTextFillColor ?? cs.getPropertyValue('-webkit-text-fill-color'),
      bgImage: cs.backgroundImage.slice(0, 60),
      bgColor: cs.backgroundColor,
      font: cs.fontFamily.split(',')[0],
      size: cs.fontSize,
      text: (el.textContent || '').trim().slice(0, 24)
    }
  }
  return {
    play: read('.ctrl-btn.play'),
    chipOn: read('.chip.on'),
    navPlay: read('.nav-play'),
    voices: window.speechSynthesis ? window.speechSynthesis.getVoices().length : -1,
    ua: navigator.userAgent
  }
})
console.log('[webkit] ua:', styles.ua)
for (const [k, v] of Object.entries({ play: styles.play, chipOn: styles.chipOn })) {
  if (!v) {
    fail(`style: .${k} not found`)
    continue
  }
  const tag = `${k} "${v.text}" color=${v.color} fill=${v.fill} bg=${v.bgImage}`
  if (v.color !== GOLD && v.fill !== GOLD) fail(`style: ${tag}  (expected ${GOLD})`)
  else ok(`style: ${tag}`)
}
// The footer play button only mounts once there is a prayer to resume, so it
// is read after the first play rather than up here with the others.
const readNavPlay = () =>
  page.evaluate(() => {
    const el = document.querySelector('.nav-play')
    if (!el) return null
    const cs = getComputedStyle(el)
    return { color: cs.color, fill: cs.webkitTextFillColor, cls: el.className }
  })
console.log(`[webkit] speechSynthesis voices: ${styles.voices}`)

await page.locator('.controls').screenshot({ path: path.join(SHOTS, 'webkit-controls.png') }).catch(() => {})
await page.locator('.chooser').screenshot({ path: path.join(SHOTS, 'webkit-chooser.png') }).catch(() => {})

// ---- 2. playback lifecycle ---------------------------------------------------
const snap = (label) =>
  page.evaluate((l) => {
    const s = window.__store.getState()
    const sp = window.__speech
    const job = sp && sp.job
    const el = document.getElementById('__speechAudio')
    return {
      label: l,
      hash: location.hash,
      playing: s.playing,
      paused: s.paused,
      praying: s.praying,
      pendingPlay: s.pendingPlay,
      starting: !!document.querySelector('.ctrl-btn.play.starting'),
      playLabel: document.querySelector('.ctrl-btn.play')?.getAttribute('aria-label'),
      jobActive: !!(job && job.active),
      jobPaused: job ? !!job.paused : null,
      jobMode: job ? job.mode : null,
      jobIndex: job ? job.index : null,
      hasSynth: !!(sp && sp.synth),
      cloud: el ? { paused: el.paused, t: Math.round(el.currentTime * 10) / 10 } : null
    }
  }, label)

const clickPlay = async () => {
  await page.evaluate(() => {
    document.querySelector('.ctrl-btn.play')?.click()
  })
}

await clickPlay()
await page.waitForTimeout(4500)
const s1 = await snap('after first play')
console.log('[webkit] step1', JSON.stringify(s1))
if (!s1.playing) fail('lifecycle: first play never set playing=true')
if (s1.starting) fail('lifecycle: still in the starting spinner after 4.5s (engine never engaged)')

// Earth view: playback is documented to survive in-app navigation.
await page.evaluate(() => {
  location.hash = '#/earth'
})
await page.waitForTimeout(4000)
const s2 = await snap('earth view')
console.log('[webkit] step2', JSON.stringify(s2))
if (s2.playing !== s1.playing) fail(`lifecycle: earth view changed playing ${s1.playing} -> ${s2.playing}`)
if (s2.jobActive !== s1.jobActive) fail(`lifecycle: earth view changed jobActive ${s1.jobActive} -> ${s2.jobActive}`)

// The footer play button only exists OFF the prayer view (Nav renders it when
// view !== 'prayer'), so the earth view is where it can be read - and where
// the report says it went dead.
const nav2 = await readNavPlay()
// 2026-12-21: on Earth the playing button is deliberately a dark disc with
// soft-gold ink (var(--gold-soft)), so it contrasts with the globe's gold
// halo instead of blending into it. Off Earth it stays dark-ink-on-gold.
const PALE_GOLD = 'rgb(243, 226, 176)'
if (!nav2) fail('style: .nav-play not found on the earth view while playing')
else if (nav2.color !== PALE_GOLD && nav2.fill !== PALE_GOLD)
  fail(`style: navPlay ${JSON.stringify(nav2)} (expected ${PALE_GOLD} on earth)`)
else ok(`style: navPlay "${nav2.cls}" color=${nav2.color} fill=${nav2.fill}`)

// The reported dead control, exercised directly: the footer play button while
// ON the earth view - pause there, then resume there, without a refresh.
await page.evaluate(() => document.querySelector('.nav-play')?.click())
await page.waitForTimeout(1500)
const s2b = await snap('earth nav pause')
console.log('[webkit] step2b', JSON.stringify(s2b))
if (!s2b.playing || !s2b.paused) fail(`lifecycle: nav-play on earth did not pause (playing=${s2b.playing} paused=${s2b.paused})`)
await page.evaluate(() => document.querySelector('.nav-play')?.click())
await page.waitForTimeout(2000)
const s2c = await snap('earth nav resume')
console.log('[webkit] step2c', JSON.stringify(s2c))
if (!s2c.playing || s2c.paused) fail(`lifecycle: nav-play on earth did not resume (playing=${s2c.playing} paused=${s2c.paused})`)
if (s2c.hash !== '#/earth') console.log(`[webkit] note  resume from the earth view landed on ${s2c.hash}`)

// Back to the prayer, then pause and resume through the real button.
await page.evaluate(() => {
  location.hash = '#/pray/buddhism/mani'
})
await page.waitForFunction(() => !!document.querySelector('.prayer-stage'), null, {
  timeout: COLD_READY_TIMEOUT
})
await page.waitForTimeout(600)
await clickPlay() // pause
await page.waitForTimeout(1200)
const s3 = await snap('after pause')
console.log('[webkit] step3', JSON.stringify(s3))
if (!s3.playing) fail('lifecycle: pause dropped playing (stop, not pause)')
if (!s3.paused) fail('lifecycle: pause button did not set paused')

await clickPlay() // resume
await page.waitForTimeout(2500)
const s4 = await snap('after resume')
console.log('[webkit] step4', JSON.stringify(s4))
if (!s4.playing || s4.paused) fail(`lifecycle: resume failed (playing=${s4.playing} paused=${s4.paused})`)
if (s4.jobActive && !s4.jobPaused && s4.playing && !s4.paused) ok('lifecycle: play -> earth -> pause -> resume all hold')

// A second full stop/start cycle, the "wedged until refresh" check.
await page.evaluate(() => {
  document.querySelector('.ctrl-btn.stop')?.click()
})
await page.waitForTimeout(800)
const s5 = await snap('after stop')
console.log('[webkit] step5', JSON.stringify(s5))
if (s5.playing) fail('lifecycle: stop left playing=true')
await clickPlay()
await page.waitForTimeout(3000)
const s6 = await snap('after restart')
console.log('[webkit] step6', JSON.stringify(s6))
if (!s6.playing) fail('lifecycle: play after stop never started - the wedge a refresh fixes')

if (pageErrors.length) {
  for (const e of [...new Set(pageErrors)].slice(0, 10)) fail(`page error: ${e}`)
} else {
  ok('no uncaught page errors in WebKit')
}

await browser.close()
killTree(server)

console.log(failures ? `[webkit] FAILED  ${failures} finding(s)` : `[webkit] all checks behaved`)
process.exit(failures ? 1 : 0)
