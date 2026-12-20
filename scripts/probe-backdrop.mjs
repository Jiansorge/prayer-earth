// Screenshot the prayer backdrop at iPad landscape width on both drawing paths,
// so the "background earth looks low res on iPad / LibreWolf" report can be
// judged on pixels instead of on theory.
//
// Path A is what a modern iPad gets: the live WebGL scene (coarse pointer with
// >4 cores, WebGL2 present). Path B is what LibreWolf gets: WebGL2 blocked, so
// EarthBackdrop mounts <StaticEarth>. Launching Chromium with WebGL disabled
// reproduces that branch exactly - staticMode is `isSmallTouchDevice() ||
// !supportsWebGL2()`.
//
// Usage: node scripts/probe-backdrop.mjs
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import net from 'node:net'
import { killTree, coldSafePage, COLD_READY_TIMEOUT } from './lib/devserver.mjs'
import { resolveChrome, launchOptions } from './lib/browser.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const OUT = process.env.SHOT_DIR || path.join(ROOT, '.shots')
fs.mkdirSync(OUT, { recursive: true })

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
  console.error(`[backdrop] no app at ${APP}`)
  process.exit(2)
}

const { chromium } = await import('playwright')

// iPad 11in landscape: 1180x820 CSS, DPR 2 - the width class the arrow gate was
// just lowered for, and the narrowest common iPad.
const VIEWPORT = { width: 1180, height: 820 }

const BASE = launchOptions(resolveChrome())

async function shoot(label, extraArgs) {
  const browser = await chromium.launch({
    ...BASE,
    args: [...(BASE.args || []), ...extraArgs]
  })
  const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 2 })
  const page = await coldSafePage(context)
  await page.goto(APP, { waitUntil: 'load' })
  await page.waitForFunction(() => !!window.__store, null, { timeout: COLD_READY_TIMEOUT })
  await page.evaluate(() => document.querySelector('.onboard-skip, .onboard-begin')?.click())
  await page.waitForTimeout(400)

  let ready = false
  for (let attempt = 0; attempt < 3 && !ready; attempt++) {
    if (attempt > 0) {
      await page.evaluate(() => {
        location.hash = '#/'
      })
      await page.waitForTimeout(700)
    }
    await page.evaluate(() => {
      location.hash = '#/pray/buddhism/21-taras'
    })
    try {
      await page.waitForFunction(() => !!document.querySelector('.prayer-stage'), null, {
        timeout: COLD_READY_TIMEOUT
      })
      ready = true
    } catch {
      await page.waitForTimeout(1500)
    }
  }
  if (!ready) {
    await browser.close()
    console.error(`[backdrop] ${label}: could not open a prayer`)
    return null
  }
  // Let the scene settle: the day texture and the land mask arrive async, and a
  // shot before they land measures the untextured sphere.
  await page.waitForTimeout(4000)

  const info = await page.evaluate(() => {
    const c = document.querySelector('.earth-backdrop-canvas canvas')
    const s = document.querySelector('.earth-backdrop-canvas')
    const stat = document.querySelector('.earth-fallback-compact, .efg')
    return {
      path: c ? 'live-webgl' : stat ? 'static' : 'neither',
      buffer: c ? `${c.width}x${c.height}` : null,
      cssBox: s ? `${Math.round(s.clientWidth)}x${Math.round(s.clientHeight)}` : null,
      dpr: window.devicePixelRatio,
      pr: c ? +(c.width / (s ? s.clientWidth : 1)).toFixed(2) : null,
      cores: navigator.hardwareConcurrency,
      coarse: matchMedia('(pointer: coarse)').matches,
      webgl2: (() => {
        try {
          const t = document.createElement('canvas')
          return !!t.getContext('webgl2')
        } catch {
          return false
        }
      })()
    }
  })

  const el = await page.$('.earth-backdrop')
  const file = path.join(OUT, `backdrop-${label}.png`)
  if (el) await el.screenshot({ path: file })
  console.log(`[backdrop] ${label}: ${JSON.stringify(info)} -> ${file}`)

  // The globe on its own, without the prayer card's backdrop-filter blurring
  // over it: the full-page shot shows what the reader sees, this one shows
  // whether the land itself is sharp and green or a soft grey smudge. The card
  // is lifted first - an element screenshot captures whatever paints over the
  // box, which is exactly the blur we are trying to look past.
  const globe = info.path === 'static' ? await page.$('.earth-fallback-compact .efg') : null
  let hideStyle = null
  if (globe) {
    hideStyle = await page.addStyleTag({
      content:
        '.prayer-stage,.chooser-wrap,.controls,.nav,.prayer-edge{visibility:hidden !important}' +
        /* the spin never lets the element "stabilize" for an element screenshot */
        '.efg-spin{animation:none !important;transform:translateX(-12.5%) !important}'
    })
    await page.waitForTimeout(300)
    const gfile = path.join(OUT, `globe-${label}.png`)
    // Clip, not elementHandle.screenshot: the backdrop's own fade-in animation
    // never lets the element count as "stable", so Playwright's element path
    // waits forever. CDP's raw capture skips Playwright's font/stability waits
    // (document.fonts.ready hangs on this page after the card is hidden) and
    // reads the same pixels.
    const box = await globe.boundingBox()
    try {
      const cdp = await context.newCDPSession(page)
      const shot = await cdp.send('Page.captureScreenshot', {
        format: 'png',
        clip: { ...box, scale: 1 },
        captureBeyondViewport: true
      })
      fs.writeFileSync(gfile, Buffer.from(shot.data, 'base64'))
      console.log(`[backdrop] ${label}: globe -> ${gfile}`)
    } catch (e) {
      console.log(`[backdrop] ${label}: globe shot failed - ${e.message}`)
    }
  } else {
    const canvas = await page.$('.earth-backdrop-canvas canvas')
    if (canvas) {
      const gfile = path.join(OUT, `globe-${label}.png`)
      await canvas.screenshot({ path: gfile }).catch(() => {})
      console.log(`[backdrop] ${label}: canvas -> ${gfile}`)
    }
  }
  // The earth view's own static fallback (EarthPage -> StaticEarth, the
  // non-compact one at full brightness) shares this land rule, so it is shot
  // too: a tint tuned behind the prayer card must not leave the full-size
  // globe too dark to read. The card-hiding style comes off first.
  if (hideStyle) await hideStyle.evaluate((el) => el.remove()).catch(() => {})
  await page.evaluate(() => {
    location.hash = '#/earth'
  })
  await page.waitForTimeout(3000)
  const earthEfg = await page.$('.earth-fallback .efg, .efg')
  if (earthEfg) {
    const hfile = path.join(OUT, `earth-${label}.png`)
    const hbox = await earthEfg.boundingBox()
    if (hbox) {
      try {
        const cdp = await context.newCDPSession(page)
        const shot = await cdp.send('Page.captureScreenshot', {
          format: 'png',
          clip: { ...hbox, scale: 1 },
          captureBeyondViewport: true
        })
        fs.writeFileSync(hfile, Buffer.from(shot.data, 'base64'))
        console.log(`[backdrop] ${label}: earth fallback -> ${hfile}`)
      } catch (e) {
        console.log(`[backdrop] ${label}: earth shot failed - ${e.message}`)
      }
    }
  } else {
    console.log(`[backdrop] ${label}: no static globe on the earth view (live scene there)`)
  }
  await browser.close()
  return info
}

await shoot('ipad-live', [])
await shoot('ipad-static', ['--disable-webgl', '--disable-webgl2'])

killTree(server)
process.exit(0)
