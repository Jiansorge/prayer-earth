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
  await browser.close()
  return info
}

await shoot('ipad-live', [])
await shoot('ipad-static', ['--disable-webgl', '--disable-webgl2'])

killTree(server)
process.exit(0)
