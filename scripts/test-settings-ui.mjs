// Settings-sheet UI regression checks.
//
// These are things that looked fine in the source and were wrong on screen:
//
//   - the donate label and the Ko-fi badge were on separate lines, because
//     .field-btn carries width:100% and the row did not reset it
//   - "Request deletion of my data" rendered as white text on a white button,
//     because .field-report styled the text of a <button> without ever
//     resetting the user-agent chrome
//   - a .field-divider sat directly above a .settings-row, whose own
//     border-top made the pair read as a double rule
//   - Privacy & care opened a sheet with no Back control at the top
//   - the sheet forgot its scroll position between openings
//
// Each is asserted on computed layout in a real browser rather than by reading
// CSS, because every one of them passed a source review.
//
// Usage: node scripts/test-settings-ui.mjs
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { existsSync } from 'node:fs'
import { spawn } from 'node:child_process'
import net from 'node:net'
import { killTree, coldSafePage, COLD_READY_TIMEOUT } from './lib/devserver.mjs'
import { resolveChrome, launchOptions } from './lib/browser.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// This used to expect a dev server someone else had already left running on
// 5173, and quietly carried on without one after waiting 20s. That is how it
// kept passing locally on the back of a leaked server from another test, and
// why it could never have worked in a clean CI checkout. It starts its own, on a
// port nothing else is holding, and takes it down again afterwards.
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

let pass = 0
let fail = 0
// Async on purpose, and awaited at every call site. This started out as the
// synchronous shape used by test-units.mjs, which meant these async bodies were
// never awaited at all: every assertion "passed" instantly without running, the
// promises then raced each other, and closing one page tore down the next one's
// navigation. A test harness that does not await its tests reports nothing.
const t = async (name, fn) => {
  try {
    await fn()
    pass++
    console.log(`PASS  ${name}`)
  } catch (e) {
    fail++
    console.log(`FAIL  ${name}\n        ${e.message}`)
  }
}

// No hard browser path: CHROME_PATH, then a system Chrome/Edge, then
// Playwright's own Chromium. On the CI runner none of the Windows paths exist,
// and throwing here meant this suite had never run there.
const exe = resolveChrome()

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
// Say so, rather than letting every assertion below fail with a confusing
// connection error.
if (!up) {
  killTree(server)
  console.error(`[settings-ui] no app at ${APP} - the dev server never came up`)
  process.exit(2)
}

const { chromium } = await import('playwright')
const browser = await chromium.launch(launchOptions(exe))

// Two widths: the point of the header fix was narrow-viewport behaviour, so
// checking one width would not have caught it. Each width gets its own context,
// because closing a page on the shared default context races the next one's
// first navigation.
for (const width of [470, 520]) {
  const context = await browser.newContext({ viewport: { width, height: 900 } })
  const page = await coldSafePage(context)
  await page.goto(APP, { waitUntil: 'load' })
  await page.waitForTimeout(3000)
  await page.evaluate(() => document.querySelector('.onboard-skip, .onboard-begin')?.click())
  await page.waitForTimeout(800)

  await t(`@${width}px the header actions are right-aligned`, async () => {
    const m = await page.evaluate(() => {
      const a = document.querySelector('.home-head-actions')
      const r = document.querySelector('.home-title')
      if (!a || !r) throw new Error('header elements missing')
      return { right: a.getBoundingClientRect().right, rowRight: r.getBoundingClientRect().right }
    })
    if (m.right < m.rowRight - 2) {
      throw new Error(`actions end at ${Math.round(m.right)}, row ends at ${Math.round(m.rowRight)}`)
    }
  })

  await page.evaluate(() => document.querySelector('.gear-btn')?.click())
  await page.waitForSelector('.sheet-body', { timeout: COLD_READY_TIMEOUT })
  await page.waitForTimeout(1000)

  await t(`@${width}px the donate label and Ko-fi badge share one line`, async () => {
    // The badge is an <img loading="lazy">; measuring before it loads gives a
    // zero-width element and reads as "collapsed" when nothing is wrong.
    await page.evaluate(async () => {
      const img = document.querySelector('.donate-row img')
      if (!img) return
      if (img.complete && img.naturalWidth) return
      await new Promise((res) => {
        img.addEventListener('load', res, { once: true })
        img.addEventListener('error', res, { once: true })
        setTimeout(res, 4000)
      })
    })
    const m = await page.evaluate(() => {
      const row = document.querySelector('.donate-row')
      if (!row) throw new Error('.donate-row missing')
      const kids = [...row.children].map((e) => e.getBoundingClientRect())
      const a = kids[0]
      const b = kids[1]
      const overlap = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)
      return { overlap: Math.round(overlap), aw: Math.round(a.width), bw: Math.round(b.width) }
    })
    if (m.aw < 60 || m.bw < 60) throw new Error(`collapsed: label ${m.aw}px, badge ${m.bw}px`)
    // Equal tops is the wrong test: the badge is 36px and the label taller, so
    // with align-items:center their tops differ by a few px. Overlap is right.
    if (m.overlap < 20) throw new Error(`only ${m.overlap}px of vertical overlap - they are on separate lines`)
  })

  await t(`@${width}px the external links are not rendered as buttons`, async () => {
    const bad = await page.evaluate(() => {
      const out = []
      for (const el of document.querySelectorAll('.field-report')) {
        const cs = getComputedStyle(el)
        // A default UA button background is opaque; ours must be transparent.
        const opaque = cs.backgroundColor !== 'rgba(0, 0, 0, 0)' && !/^rgba\(.*,\s*0\)$/.test(cs.backgroundColor)
        if (opaque || parseFloat(cs.borderTopWidth) > 0 || cs.padding !== '0px') {
          out.push({ text: el.textContent.trim().slice(0, 30), bg: cs.backgroundColor, border: cs.borderTopWidth, pad: cs.padding })
        }
      }
      return out
    })
    if (bad.length) throw new Error(`still button-chrome: ${JSON.stringify(bad)}`)
  })

  await t(`@${width}px no double rule above a settings row`, async () => {
    const count = await page.evaluate(
      () => document.querySelectorAll('.field-divider + .settings-row').length
    )
    if (count) throw new Error(`${count} divider(s) directly above a settings row`)
  })

  await t(`@${width}px Keyboard shortcuts is a panel with a working Back`, async () => {
    // The row is gated to desktop-ish sessions (a372827: hidden for a real
    // mobile UA / touch, kept for desktop). This suite runs a desktop UA at a
    // narrow viewport, so the row is present and the panel mechanics are
    // checkable here. It used to run only after a Privacy-panel round trip,
    // which left the sheet on a panel view where row-keys does not exist -
    // and that cascade hid every failure below it. Run it from the list.
    await page.evaluate(() => {
      document.querySelector('[data-testid="row-keys"]')?.click()
    })
    await page.waitForTimeout(700)
    const state = await page.evaluate(() => ({
      panel: !!document.querySelector('[data-testid="panel-keys"]'),
      rows: document.querySelectorAll('[data-testid="panel-keys"] .keys-row').length,
      back: !!document.querySelector('[data-testid="panel-keys"] .settings-back'),
      // The old behaviour closed the whole sheet and opened the ? modal.
      strayModal: !!document.querySelector('.keys-sheet')
    }))
    if (!state.panel) throw new Error('the keyboard row did not open a settings panel')
    if (!state.back) throw new Error('the keyboard panel has no Back button')
    if (state.rows < 5) throw new Error(`the keyboard panel lists ${state.rows} shortcuts`)
    if (state.strayModal) throw new Error('it opened the separate ? sheet instead of a panel')
    await page.evaluate(() =>
      document.querySelector('[data-testid="panel-keys"] .settings-back')?.click()
    )
    await page.waitForTimeout(700)
    const back = await page.evaluate(() => ({
      panelGone: !document.querySelector('[data-testid="panel-keys"]'),
      listBack: !!document.querySelector('[data-testid="row-privacy"]'),
      sheetStillOpen: !!document.querySelector('.sheet-body')
    }))
    if (!back.panelGone) throw new Error('Back did not leave the keyboard panel')
    if (!back.listBack) throw new Error('Back did not return to the settings list')
    if (!back.sheetStillOpen) throw new Error('Back closed the settings sheet entirely')
  })

  await t(`@${width}px Privacy & care opens a sheet with a Back control`, async () => {
    await page.evaluate(() => document.querySelector('[data-testid="row-privacy"]')?.click())
    await page.waitForTimeout(700)
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('.field-btn')].find((b) => /privacy & care/i.test(b.textContent))
      btn?.click()
    })
    await page.waitForTimeout(900)
    const hasBack = await page.evaluate(() => !!document.querySelector('.legal-sheet .settings-back'))
    if (!hasBack) throw new Error('the legal sheet has no Back button')
    await page.evaluate(() => document.querySelector('.legal-sheet .settings-back')?.click())
    await page.waitForTimeout(600)
  })

  await t(`@${width}px the Privacy panel is a panel with a working Back`, async () => {
    // The previous test leaves the sheet inside the Privacy panel, where the
    // main list is not in the DOM at all. Panel mechanics live here: Back must
    // leave the panel, return to the settings list, and keep the sheet open -
    // the exact assertions the keyboard test used to make at this width.
    const state = await page.evaluate(() => ({
      panel: !!document.querySelector('[data-testid="panel-privacy"]'),
      back: !!document.querySelector('[data-testid="panel-privacy"] .settings-back'),
      strayModal: !!document.querySelector('.keys-sheet')
    }))
    if (!state.panel) throw new Error('the Privacy & Care button did not open a settings panel')
    if (!state.back) throw new Error('the Privacy panel has no Back button')
    if (state.strayModal) throw new Error('it opened a separate sheet instead of a panel')
    await page.evaluate(() =>
      document.querySelector('[data-testid="panel-privacy"] .settings-back')?.click()
    )
    await page.waitForTimeout(700)
    const back = await page.evaluate(() => ({
      panelGone: !document.querySelector('[data-testid="panel-privacy"]'),
      listBack: !!document.querySelector('[data-testid="row-privacy"]'),
      sheetStillOpen: !!document.querySelector('.sheet-body')
    }))
    if (!back.panelGone) throw new Error('Back did not leave the Privacy panel')
    if (!back.listBack) throw new Error('Back did not return to the settings list')
    if (!back.sheetStillOpen) throw new Error('Back closed the settings sheet entirely')
  })

  await t(`@${width}px there is breathing room above Privacy`, async () => {
    // Make sure we are on the main list (a stray panel would make row-privacy
    // unmeasurable) before measuring the space above the Privacy row.
    await page.evaluate(() => document.querySelector('.sheet-body .settings-back')?.click())
    await page.waitForTimeout(700)
    // The row draws its own border; without space above, that line reads as a
    // stray rule against the section above rather than the start of a group.
    const gap = await page.evaluate(() => {
      const row = document.querySelector('[data-testid="row-privacy"]')
      const prev = row?.previousElementSibling
      if (!row || !prev) return null
      const a = prev.getBoundingClientRect()
      const b = row.getBoundingClientRect()
      return Math.round(b.top - a.bottom)
    })
    if (gap === null) throw new Error('could not measure the space above the Privacy row')
    if (gap < 8) throw new Error(`only ${gap}px above the Privacy row - it runs into the section above`)
  })

  await t(`@${width}px the sheet restores its scroll position`, async () => {
    // Return to the main list first; the previous test navigated into a panel.
    await page.evaluate(() => document.querySelector('.settings-back')?.click())
    await page.waitForTimeout(700)
    await page.evaluate(() => {
      const b = document.querySelector('.sheet-body')
      if (b) b.scrollTop = 400
    })
    await page.waitForTimeout(1200)
    const before = await page.evaluate(() => document.querySelector('.sheet-body').scrollTop)
    await page.evaluate(() => document.querySelector('.sheet-x')?.click())
    await page.waitForTimeout(600)
    await page.evaluate(() => document.querySelector('.gear-btn')?.click())
    await page.waitForSelector('.sheet-body', { timeout: COLD_READY_TIMEOUT })
    await page.waitForTimeout(1200)
    const after = await page.evaluate(() => document.querySelector('.sheet-body').scrollTop)
    if (Math.abs(after - before) > 5) throw new Error(`scrolled to ${before}, reopened at ${after}`)
  })

  await t(`@${width}px the background-texture toggle reaches the root CSS var`, async () => {
    // The previous test ends with the sheet open on the main list (it
    // reopened to restore scroll position), but be defensive: a stray panel
    // or a closed sheet would otherwise fail with a confusing "not found".
    await page.evaluate(() => {
      if (!document.querySelector('.sheet-body')) document.querySelector('.gear-btn')?.click()
      document.querySelector('.sheet-body .settings-back')?.click()
    })
    await page.waitForSelector('[data-testid="look-grain-toggle"]', { timeout: COLD_READY_TIMEOUT })
    const on = await page.evaluate(() => {
      const box = document.querySelector('[data-testid="look-grain-toggle"]')
      return {
        checked: box.checked,
        inline: document.documentElement.style.getPropertyValue('--efg-texture-opacity').trim()
      }
    })
    if (!on.checked) throw new Error('grain must start on (it is the shipped default)')
    if (on.inline) throw new Error(`grain on must leave the stylesheet default alone, found inline "${on.inline}"`)
    const off = await page.evaluate(() => {
      const box = document.querySelector('[data-testid="look-grain-toggle"]')
      box.scrollIntoView({ block: 'center' })
      box.click()
      return {
        checked: box.checked,
        inline: document.documentElement.style.getPropertyValue('--efg-texture-opacity').trim()
      }
    })
    if (off.checked) throw new Error('the toggle did not switch off')
    if (off.inline !== '0') throw new Error(`grain off must pin the var to 0, got "${off.inline}"`)
    // Leave it as shipped: the next width gets a fresh context, but a suite
    // that ends on a non-default preference is a trap for whoever extends it.
    const back = await page.evaluate(() => {
      const box = document.querySelector('[data-testid="look-grain-toggle"]')
      box.click()
      return document.documentElement.style.getPropertyValue('--efg-texture-opacity').trim()
    })
    if (back) throw new Error(`turning grain back on must drop the override, got "${back}"`)
  })

  await t(`@${width}px ambient beds are listed in the requested order`, async () => {
    await page.evaluate(() => {
      if (!document.querySelector('.sheet-body')) document.querySelector('.gear-btn')?.click()
      document.querySelector('.sheet-body .settings-back')?.click()
    })
    await page.waitForSelector('.ambient-chip', { timeout: COLD_READY_TIMEOUT })
    const order = await page.evaluate(() =>
      [...document.querySelectorAll('.ambient-chip')].map((el) => el.dataset.preset)
    )
    const want = ['temple', 'space', 'ocean', 'forest', 'rain', 'reiki', 'warm']
    if (order.join(',') !== want.join(',')) {
      throw new Error(`got ${order.join(',')}, wanted ${want.join(',')}`)
    }
  })

  await t(`@${width}px themes are listed in the requested order`, async () => {
    await page.evaluate(() => {
      if (!document.querySelector('.sheet-body')) document.querySelector('.gear-btn')?.click()
      document.querySelector('.sheet-body .settings-back')?.click()
    })
    await page.waitForSelector('.theme-opt', { timeout: COLD_READY_TIMEOUT })
    // Emoji order is locale-independent; the labels are translated in 15 locales.
    const order = await page.evaluate(() =>
      [...document.querySelectorAll('.theme-opt')].map((el) => el.querySelector('.theme-emoji')?.textContent)
    )
    const want = ['🚀', '🌊', '🏛️', '🌲', '🌅', '🌌']
    if (order.join(' ') !== want.join(' ')) {
      throw new Error(`got ${order.join(' ')}, wanted ${want.join(' ')}`)
    }
  })

  await t(`@${width}px the nav play button keeps one colour in every state`, async () => {
    // Computed, not source: the same button used to be gold on Home, dark
    // on Earth, gold again after Stop and dark after Pause. Toggle the
    // classes on the live element so all three states are measured against
    // the same cascade, without needing to start a prayer.
    const states = await page.evaluate(() => {
      const el = document.querySelector('.nav-play')
      if (!el) throw new Error('.nav-play not found')
      const snap = () => {
        const cs = getComputedStyle(el)
        return {
          color: cs.color,
          fill: cs.webkitTextFillColor || cs.getPropertyValue('-webkit-text-fill-color'),
          bg: cs.backgroundImage
        }
      }
      const out = {}
      for (const cls of ['', 'on', 'paused']) {
        el.className = `nav-play ${cls}`.trim()
        out[cls || 'idle'] = snap()
      }
      el.className = 'nav-play'
      return out
    })
    const idle = states.idle
    if (!idle.color.includes('243, 226, 176')) throw new Error(`unexpected ink ${idle.color}`)
    if (!idle.bg.includes('18, 48, 31')) throw new Error(`unexpected fill ${idle.bg}`)
    for (const [name, s] of Object.entries(states)) {
      if (s.color !== idle.color || s.fill !== idle.fill || s.bg !== idle.bg) {
        throw new Error(`${name} diverges: ${JSON.stringify(s)} vs ${JSON.stringify(idle)}`)
      }
    }
  })

  await t(`@${width}px the static globe clips its spinning land strip to a circle`, async () => {
    // 2026-12-31 iPad 8 Safari: border-radius + overflow:hidden did not clip
    // the promoted .efg-spin strip, so green land painted a SQUARE around the
    // circular .efg-shade/.efg-atmo. Verify the computed clip in a real cascade.
    await context.addInitScript(() => {
      const original = HTMLCanvasElement.prototype.getContext
      HTMLCanvasElement.prototype.getContext = function (type, ...args) {
        if (type === 'webgl2') return null
        return original.call(this, type, ...args)
      }
    })
    await page.goto(`${APP}/?webgl-fallback-test=1#/pray/buddhism/mani`, { waitUntil: 'load' })
    await page.waitForSelector('.efg', { timeout: COLD_READY_TIMEOUT })
    const clip = await page.evaluate(() => {
      const efg = document.querySelector('.efg')
      const spin = document.querySelector('.efg-spin')
      return {
        clipPath: getComputedStyle(efg).clipPath,
        overflow: getComputedStyle(efg).overflow,
        radius: getComputedStyle(efg).borderRadius,
        willChange: getComputedStyle(spin).willChange
      }
    })
    if (!/circle\(/.test(clip.clipPath)) throw new Error(`.efg clipPath=${clip.clipPath}`)
    if (clip.overflow !== 'hidden') throw new Error(`.efg overflow=${clip.overflow}`)
    if (clip.willChange !== 'auto') throw new Error(`.efg-spin willChange=${clip.willChange}`)
  })

  await context.close()
}

await browser.close()
killTree(server)
console.log('')
console.log(`${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)