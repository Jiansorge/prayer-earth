// Viewport probe for the previous/next margin arrows.
//
// test-units derives the gate and the margin arithmetic from the CSS text,
// which catches a revert but cannot see layout: whether the media query really
// opens at the widths iPads report, whether the card actually yields, and
// whether the 72px disc ends up painted over by the card (the stage comes
// later in the DOM at the same stacking level, so an over-wide margin slice
// shows as a cut circle rather than an error).
//
// Usage: node scripts/probe-arrows.mjs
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
  console.error(`[arrows] no app at ${APP} - the dev server never came up`)
  process.exit(2)
}

const { chromium } = await import('playwright')
const browser = await chromium.launch(launchOptions(resolveChrome()))

// Gate 1080. Below it there must be no arrows at all (a phone in landscape is
// at most 956px); at and above it the strip has to be a real target and hold
// its own disc. The interesting edges are 1079/1080 (the gate), 1133 (iPad
// mini), 1180 (iPad 10.9/11in, where the old gate stopped) and 1366/1376
// (iPad Pro 12.9/13in).
const CASES = [
  { w: 956, arrows: false, why: 'widest phone landscape' },
  { w: 1079, arrows: false, why: 'one short of the gate' },
  { w: 1080, arrows: true, why: 'iPad 10.2in landscape - the report' },
  { w: 1133, arrows: true, why: 'iPad mini landscape' },
  { w: 1180, arrows: true, why: 'iPad 10.9/11in landscape - the old gate' },
  { w: 1194, arrows: true, why: 'iPad Pro 11in landscape' },
  { w: 1366, arrows: true, why: 'iPad Pro 12.9in landscape' },
  { w: 1376, arrows: true, why: 'iPad Pro 13in landscape' },
  { w: 1600, arrows: true, why: 'desktop' }
]

const ROUTES = [
  '#/pray/buddhism/mani',
  '#/pray/buddhism/21-taras',
  '#/pray/christianity/lords-prayer',
  '#/pray/hinduism/gayatri'
]

let failures = 0
const fail = (msg) => {
  failures++
  console.log(`[arrows] FAIL  ${msg}`)
}

const context = await browser.newContext({ viewport: { width: 1080, height: 900 } })
const page = await coldSafePage(context)
await page.goto(APP, { waitUntil: 'load' })
await page.waitForFunction(() => !!window.__store, null, { timeout: COLD_READY_TIMEOUT })
await page.evaluate(() => document.querySelector('.onboard-skip, .onboard-begin')?.click())
await page.waitForTimeout(400)

// Measure the row itself plus whichever arrow is actually on screen. An arrow
// with no neighbour is display:none (it leaves the tab order by design), so a
// prayer at the head of its list reports only the forward one - which is why
// the route is chosen by looking for a prayer with both.
const measure = () =>
  page.evaluate(() => {
    const body = document.querySelector('.prayer-body')
    const stage = document.querySelector('.prayer-stage')
    if (!body || !stage) return null
    const b = body.getBoundingClientRect()
    const s = stage.getBoundingClientRect()
    const edges = [...document.querySelectorAll('.prayer-edge')].map((el) => {
      const cs = getComputedStyle(el)
      const g = el.querySelector('.prayer-edge-glyph')?.getBoundingClientRect()
      return {
        side: el.classList.contains('left') ? 'left' : 'right',
        display: cs.display,
        off: el.classList.contains('off'),
        w: Math.round(el.getBoundingClientRect().width * 10) / 10,
        // Distance from the disc's inner edge to the card's edge. Negative
        // means the card is painting over the disc.
        clearance: g
          ? Math.round(
              (el.classList.contains('left') ? s.left - g.right : g.left - s.right) * 10
            ) / 10
          : null
      }
    })
    return {
      inner: window.innerWidth,
      content: document.documentElement.clientWidth,
      bodyW: Math.round(b.width * 10) / 10,
      stageW: Math.round(s.width * 10) / 10,
      strip: Math.round(((b.width - s.width) / 2) * 10) / 10,
      edges
    }
  })

// Warm the data path first: on a cold load the spirit list has not arrived
// yet, so the first navigation can time out for reasons that have nothing to
// do with layout.
await page.evaluate((h) => {
  location.hash = h
}, ROUTES[0])
await page.waitForFunction(() => !!document.querySelector('.prayer-stage'), null, {
  timeout: COLD_READY_TIMEOUT
})

for (const c of CASES) {
  await page.setViewportSize({ width: c.w, height: 900 })

  // Prefer a prayer with neighbours on both sides so the left arrow is
  // measured too (an arrow with no neighbour is display:none by design); fall
  // back to whichever one exists rather than reporting nothing.
  let m = null
  let partial = null
  let used = null
  for (const r of ROUTES) {
    try {
      await page.evaluate((h) => {
        location.hash = h
      }, r)
      await page.waitForFunction(() => !!document.querySelector('.prayer-stage'), null, {
        timeout: COLD_READY_TIMEOUT
      })
    } catch (e) {
      const where = await page.evaluate(() => ({
        hash: location.hash,
        stage: !!document.querySelector('.prayer-stage'),
        view: document.querySelector('.view')?.className || null
      }))
      fail(`w=${c.w}: ${r} never rendered a prayer stage - ${JSON.stringify(where)}`)
      continue
    }
    await page.waitForTimeout(250)
    const got = await measure()
    if (!got) continue
    if (got.edges.every((e) => !e.off)) {
      m = got
      used = r
      break
    }
    if (got.edges.some((e) => !e.off) && !partial) {
      partial = got
      used = r
    }
    m = got
  }
  if (!m) m = partial
  if (!m) {
    fail(`w=${c.w}: could not measure the prayer row`)
    continue
  }

  const shown = m.edges.filter((e) => e.display !== 'none')
  const tag = `w=${c.w} (inner ${m.inner}, content ${m.content}) ${c.why} [${used}]`

  if (!c.arrows) {
    if (shown.length) fail(`${tag}: expected no arrows, got ${shown.map((e) => e.side).join('+')}`)
    else console.log(`[arrows] ok    ${tag}: no arrows, card fills the row (${m.stageW}px)`)
    continue
  }

  if (!shown.length) {
    fail(`${tag}: expected arrows, found none`)
    continue
  }

  const strip = m.strip
  const disc = 72
  const clearance = Math.min(...shown.map((e) => e.clearance ?? Infinity))

  if (strip < 24) fail(`${tag}: strip ${strip}px is under the 24px WCAG floor`)
  else if (strip < disc) fail(`${tag}: strip ${strip}px is narrower than the ${disc}px disc`)
  else if (clearance < 0)
    fail(`${tag}: the card paints ${-clearance}px over the disc`)
  else
    console.log(
      `[arrows] ok    ${tag}: ${shown.map((e) => e.side).join('+')} shown, ` +
        `strip ${strip}px, card ${m.stageW}px, disc clearance ${clearance}px`
    )
}

await browser.close()
killTree(server)

console.log(failures ? `[arrows] FAILED  ${failures} case(s)` : `[arrows] all ${CASES.length} widths behave`)
process.exit(failures ? 1 : 0)
