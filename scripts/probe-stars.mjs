// Diagnostic for the reported "star effects flash like they restart their
// animation while scrolling a prayer".
//
// The scroll gate on <html> (.is-scrolling) changes several animations for the
// gesture's duration. Two of them use `animation: none`, which CANCELS an
// running animation rather than pausing it - dropping the class then starts a
// fresh Animation from 0%, which is a visible restart. The sparkles are
// paused (correctly) but have their glow swapped under the same gate, which is
// a brightness step on every scroll start and stop.
//
// This reports what actually happens: every animation's currentTime across an
// idle -> scrolling -> idle cycle, plus the star glow and opacity, so the fix
// targets the real mechanism instead of a plausible one.
//
// Usage: node scripts/probe-stars.mjs
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import net from 'node:net'
import { killTree, coldSafePage, COLD_READY_TIMEOUT } from './lib/devserver.mjs'
import { resolveChrome, launchOptions } from './lib/browser.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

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
  console.error(`[stars] no app at ${APP} - the dev server never came up`)
  process.exit(2)
}

const { chromium } = await import('playwright')
const browser = await chromium.launch(launchOptions(resolveChrome()))
const context = await browser.newContext({ viewport: { width: 1280, height: 560 } })
const page = await coldSafePage(context)
await page.goto(APP, { waitUntil: 'load' })
await page.waitForFunction(() => !!window.__store, null, { timeout: COLD_READY_TIMEOUT })
await page.evaluate(() => document.querySelector('.onboard-skip, .onboard-begin')?.click())
await page.waitForTimeout(400)

// Cold data: the spirit list arrives after the route does, and a navigation
// issued before it settles can bounce back to home. Retry with a state dump
// rather than failing on the first miss.
let ready = false
for (let attempt = 0; attempt < 3 && !ready; attempt++) {
  if (attempt > 0) {
    // Re-setting the same hash fires no hashchange, so bounce through home.
    await page.evaluate(() => {
      location.hash = '#/'
    })
    await page.waitForTimeout(700)
  }
  await page.evaluate((h) => {
    location.hash = h
  }, '#/pray/buddhism/21-taras')
  try {
    await page.waitForFunction(() => !!document.querySelector('.prayer-stage'), null, {
      timeout: COLD_READY_TIMEOUT
    })
    ready = true
  } catch {
    const where = await page.evaluate(() => ({
      hash: location.hash,
      stage: !!document.querySelector('.prayer-stage'),
      view: document.querySelector('.view')?.className || null,
      store: !!window.__store
    }))
    console.log(`[stars] navigation attempt ${attempt + 1} missed: ${JSON.stringify(where)}`)
    await page.waitForTimeout(1500)
  }
}
if (!ready) {
  await browser.close()
  killTree(server)
  console.error('[stars] could not open a prayer')
  process.exit(2)
}
await page.waitForTimeout(800)

// Key each animation by its target's identity plus its keyframe names, so a
// cancelled-then-recreated animation is recognisable as the same logical
// animation rather than as an unrelated one appearing.
const snap = () =>
  page.evaluate(() => {
    const name = (el, pseudo) => {
      if (!el) return null
      const base =
        el.classList && el.classList.length
          ? '.' + [...el.classList].join('.')
          : (el.tagName || '').toLowerCase()
      return pseudo ? `${base}${pseudo}` : base
    }
    const out = { anims: [], stars: [], scroll: document.documentElement.classList.contains('is-scrolling') }
    // Tag every Animation object once, so a cancel-and-recreate is visible as
    // a new id on the same logical animation rather than as a number that
    // merely went backwards.
    const ids = window.__animIds || (window.__animIds = new WeakMap())
    let seq = window.__animSeq || 0
    for (const a of document.getAnimations()) {
      const t = a.effect && a.effect.target
      if (!t) continue
      let id = ids.get(a)
      if (id === undefined) {
        seq += 1
        id = seq
        ids.set(a, id)
      }
      const pseudo = (a.effect.pseudoElement || '').replace(/^\s*/, '')
      out.anims.push({
        id,
        key: `${name(t, pseudo)}|${a.animationName || a.transitionProperty || ''}`,
        target: name(t, pseudo),
        animationName: a.animationName || a.transitionProperty || null,
        playState: a.playState,
        currentTime: a.currentTime === null ? null : Math.round(a.currentTime)
      })
    }
    window.__animSeq = seq
    for (const s of document.querySelectorAll('.sparkles .sp')) {
      const cs = getComputedStyle(s)
      const a = s.getAnimations()[0]
      out.stars.push({
        opacity: cs.opacity,
        glow: cs.boxShadow.replace(/\s+/g, ' ').slice(0, 60),
        playState: a ? a.playState : 'none',
        currentTime: a && a.currentTime !== null ? Math.round(a.currentTime) : null
      })
    }
    return out
  })

const idle1 = await snap()

// Scroll the prayer stage directly: a programmatic scrollTop fires the same
// capture-phase listener the gesture does, and does not depend on the cursor
// landing on a region that happens to overflow.
const scrollStage = () =>
  page.evaluate(() => {
    const s = document.querySelector('.prayer-stage')
    if (!s) return null
    const scrollable = s.scrollHeight > s.clientHeight + 4
    s.scrollTop = Math.min(s.scrollHeight, s.scrollTop + 160)
    return { scrollable, top: s.scrollTop }
  })

const during = []
for (let i = 0; i < 6; i++) {
  const st = await scrollStage()
  if (i === 0) console.log(`[stars] stage scrollable: ${JSON.stringify(st)}`)
  await page.waitForTimeout(60)
  during.push(await snap())
}
await page.waitForTimeout(700)
const idle2 = await snap()

const scrolling = during.find((s) => s.scroll) || during[during.length - 1]

console.log(`[stars] gate: idle1=${idle1.scroll}  during scroll=${scrolling.scroll}  after=${idle2.scroll}`)
console.log('')

const fmt = (a) => (a ? `${a.target}(${a.animationName}) id=${a.id} ${a.playState} t=${a.currentTime}` : 'absent')

// 1. Identity, not numbers: an animation that survives keeps its Animation
//    object, so its id is unchanged. A new id on the same key means the CSS
//    animation was cancelled and a fresh one started from 0% - a restart.
const find = (s, k) => s.anims.filter((a) => a.key === k)
const allKeys = [...new Set([...idle1.anims, ...scrolling.anims, ...idle2.anims].map((a) => a.key))].sort()
const mark = (xs) => (xs.length ? xs.map((x) => x.id).join(',') : '-')

let restarts = 0
console.log('')
console.log('[stars] animation identity across idle -> scrolling -> idle')
for (const k of allKeys) {
  const a = find(idle1, k)
  const b = find(scrolling, k)
  const c = find(idle2, k)
  const kept = a.length && c.length && a.some((x) => c.some((y) => y.id === x.id))
  const resurrected = !a.length && c.length
  if (resurrected || (a.length && c.length && !kept)) restarts++
  const flag = resurrected ? '  <== RECREATED' : a.length && c.length && !kept ? '  <== NEW OBJECT' : ''
  console.log(
    `[stars]   ${k.padEnd(30)} idle1=${mark(a).padEnd(9)} during=${mark(b).padEnd(9)} idle2=${mark(c).padEnd(9)}` +
      `  t ${a[0]?.currentTime ?? '-'} -> ${b[0]?.currentTime ?? '-'} -> ${c[0]?.currentTime ?? '-'}${flag}`
  )
}

// 2. The sparkles themselves: same animation object, or a new one?
const starBefore = idle1.stars[0]
const starMid = scrolling.stars[0]
const starAfter = idle2.stars[0]
console.log('')
console.log(`[stars] one sparkle idle1:   ${JSON.stringify(starBefore)}`)
console.log(`[stars] one sparkle scrolling: ${JSON.stringify(starMid)}`)
console.log(`[stars] one sparkle idle2:   ${JSON.stringify(starAfter)}`)

const glowChanged = starBefore.glow !== starMid.glow
console.log('')
console.log(`[stars] star glow changes on scroll: ${glowChanged}`)
if (glowChanged) {
  console.log(`        idle: ${starBefore.glow}`)
  console.log(`        scroll: ${starMid.glow}`)
  console.log(`        back: ${starAfter.glow}`)
}

// The two layers the gate turns off with `animation: none` rather than
// pausing them - a cancel-and-recreate is a restart from 0%, which is the
// reported "flashing like it restarted".
const pick = (s, n) => s.anims.find((a) => a.animationName === n)
const at = (a) => (a ? `${a.playState} t=${a.currentTime}` : 'none')
for (const n of ['dapple', 'aurora']) {
  console.log(
    `[stars] ${n}: idle1=${at(pick(idle1, n))}  during-scroll=${at(pick(scrolling, n))}  idle2=${at(pick(idle2, n))}`
  )
}

// 3. Anything whose glow/opacity differs between the two idle snapshots is
//    visibly stepping on every scroll.
const starSteps = idle1.stars.filter((s, i) => idle2.stars[i] && s.opacity !== idle2.stars[i].opacity)
console.log(`[stars] sparkles whose opacity differs between the two idle shots: ${starSteps.length}`)

console.log('')
console.log(restarts ? `[stars] ${restarts} animation(s) cancelled/rewound by the scroll gate` : '[stars] no animation cancelled or rewound')

await browser.close()
killTree(server)
process.exit(0)
