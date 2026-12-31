// Ambient's three failures were each a "where did the sound go" report wearing
// a different costume:
//
//   1. stop() only moved a gain. The oscillators, LFOs, noise loop and
//      Temple's interval kept running at zero from the first prayer onward,
//      forever, on every screen - the silent CPU/memory cost behind "long
//      sessions get staticy". A stop must release the graph, and a rebuild
//      landing inside the teardown window must cancel the pending teardown.
//   2. The settings sheet was not a sandbox: it could start sound nobody asked
//      for, and could leak the audition it did start. Opening must never play;
//      picking a chip must; closing - or stepping into a sub-panel - must end
//      the sheet's own audition while leaving a prayer's running bed alone
//      (dipped to idle and restored on close, never stopped).
//   3. _watchState's bounded resume loop gave up permanently on a refusal,
//      leaving silence until some unrelated tap happened to call ensure(). The
//      idle re-arm restarts the loop when the reader comes back - and must
//      register exactly once, so recovery is not itself a leak.
//   4. A periodic click with no trigger at all: the shared noise loop wrapped
//      with a hard step once every 3 seconds, on every bed. State cannot see
//      a sample discontinuity, so the last section renders the real generator
//      (and a whole preset) through an OfflineAudioContext and reads the
//      output for steps far beyond their neighbours.
//
// Everything reads window.__ambient / window.__store, which the dev server
// exposes (TEST_HOOKS is build-gated to DEV/VITE_TEST, never runtime-gated).
// The assertions hold whether or not the headless context actually reaches
// 'running': they pin state on the engine, not audibility.
//
// Usage: node scripts/test-audio-ambient.mjs
import assert from 'node:assert/strict'
import {
  begin, t, eq, note, settle, readLive, goView,
  withBrowser, startDevServer, bootPage, finish, killTree
} from './lib/lifecycle.mjs'

const snap = (page) =>
  page.evaluate(() => {
    const a = window.__ambient
    return {
      running: a.running,
      level: Math.round(a.level * 1000) / 1000,
      bus: !!a.presetBus,
      stops: a.presetStops.length,
      settingsOpen: window.__store.getState().settingsOpen
    }
  })

// stop() schedules teardown 900ms after the fast fade; waiting for the graph
// to actually go turns "the engine says stopped" into "the graph is gone".
// Poll, don't settle: the fixed 1300ms wait is only 400ms past the timer, and
// on 2026-12-20 a loaded 4-core CI runner starved that timer past the
// snapshot (running=false, bus=true - "the preview outlived the sheet") on a
// commit whose diff never touched this path. The poll waits for the state
// itself with a budget a starved timer can still meet; the assertions after
// it still fail the test if the state never arrives.
const waitGone = (page) =>
  page
    .waitForFunction(
      () => !window.__ambient.running && !window.__ambient.presetBus,
      null,
      { timeout: 9000 }
    )
    .catch(() => {})

const openSheet = async (page) => {
  await page.evaluate(() => document.querySelector('.gear-btn')?.click())
  // 30s, not 8s: SettingsSheet is a lazy chunk, and this machine's first
  // read of that file inside a fresh dev server measured anywhere from
  // 0.1s to 149s (measured: vite:load 5354ms while vite:transform itself
  // was 60ms) - a green test failing on a server that was working
  // perfectly, the same class as the cold-navigation timeouts in
  // devserver.mjs. The prewarm in boot below pays that stall once; this
  // budget covers the case where it was paid there instead.
  await page.waitForSelector('.sheet-body', { timeout: 30000 })
  await settle(page, 450)
}
const closeSheet = async (page) => {
  await page.click('.sheet-close')
  // Poll for the store to say closed (same starved-timer lesson as waitGone:
  // a fixed 450ms settle can expire before React has even committed the close
  // on a loaded runner, and every later assertion then reads stale state).
  await page
    .waitForFunction(() => window.__store.getState().settingsOpen === false, null, {
      timeout: 9000
    })
    .catch(() => {})
  await settle(page, 150)
}

begin()
const server = await startDevServer()
try {
  await withBrowser(async (browser) => {
    const page = await bootPage(browser, {
      // Seed the onboarding flag before any app code runs. A fresh profile
      // shows the overlay, and a post-hoc dismiss click can race the mount and
      // leave an .onboard-backdrop intercepting every real pointer click - a
      // flake that reads like a broken sheet.
      initScript: () => {
        try {
          localStorage.setItem('pe-onboarded', '1')
        } catch {}
      }
    })
    // Belt and braces: dismiss if it somehow mounted anyway, and fail fast
    // with a named cause instead of a 30s pointer-intercept timeout later.
    await page.evaluate(() => document.querySelector('.onboard-skip, .onboard-begin')?.click())
    await page.waitForFunction(
      () => !document.querySelector('.onboard-backdrop'),
      null,
      { timeout: 5000 }
    )
    await settle(page, 400)

    // Pay the SettingsSheet chunk's one-time first read here, with retries
    // and no sheet budget riding on it. The first read of that file inside a
    // fresh dev server is exactly where this machine stalls for seconds to
    // minutes (vite's [fs] load, not its transform), and after one completed
    // fetch vite serves it from its module graph in single-digit
    // milliseconds - so the sheet open later runs against a warm chunk.
    for (let i = 0; i < 3; i++) {
      const warmed = await page
        .evaluate(async () => {
          try {
            const r = await fetch('/src/components/SettingsSheet.jsx')
            await r.text()
            return r.ok
          } catch {
            return false
          }
        })
        .catch(() => false)
      if (warmed) break
    }

    // ---- stop releases the graph; restart rebuilds it ----------------------
    let s = await snap(page)
    t('a fresh page has no bed running', () => eq(s.running, false))

    await page.evaluate(() => window.__ambient.ensure())
    await page.evaluate(() => window.__ambient.start())
    s = await snap(page)
    t('start builds a live bed', () => {
      eq(s.running, true)
      eq(s.bus, true)
      assert(s.stops > 0, 'a built preset registers its stop handles')
    })

    await page.evaluate(() => window.__ambient.stop())
    await waitGone(page)
    s = await snap(page)
    t('stop tears the preset down instead of muting forever', () => {
      eq(s.running, false)
      eq(s.bus, false, 'presetBus still holds the graph - muted, not stopped')
      eq(s.stops, 0, 'the stop handles were never released')
    })

    await page.evaluate(() => window.__ambient.start())
    s = await snap(page)
    t('the next start rebuilds the bed', () => {
      eq(s.running, true)
      eq(s.bus, true)
    })

    // ---- a rebuild inside the teardown window survives ---------------------
    await page.evaluate(() => window.__ambient.stop())
    await settle(page, 150) // well inside the 900ms teardown window
    await page.evaluate(() => window.__ambient.start())
    await settle(page, 1200) // past the moment the old timer would have fired
    s = await snap(page)
    t('start within the teardown window is not killed by the pending stop', () => {
      eq(s.running, true, 'the bed came back but stop() still owns the timer')
      eq(s.bus, true, 'the pending teardown fired on the rebuilt bed')
    })

    // ---- preset-switch storm -------------------------------------------------
    for (const id of ['ocean', 'temple', 'rain', 'forest', 'space', 'warm', 'reiki']) {
      await page.evaluate((pid) => window.__ambient.setPreset(pid), id)
      await settle(page, 160)
    }
    await settle(page, 1200)
    s = await snap(page)
    const errsStorm = (await readLive(page)).errors
    t('a seven-preset storm settles on one live bed with no page errors', () => {
      eq(s.running, true)
      eq(s.bus, true)
      eq(errsStorm.length, 0, errsStorm.join('; '))
    })

    // ---- the settings sheet is a sandbox ------------------------------------
    // Start from "not running at open" - the state the spec is about.
    await page.evaluate(() => window.__ambient.stop())
    await waitGone(page)

    await openSheet(page)
    s = await snap(page)
    t('opening settings never starts sound', () => {
      eq(s.settingsOpen, true)
      eq(s.running, false, 'ambient started the moment the sheet opened')
      eq(s.bus, false)
    })

    // Picking a chip is the one explicit request to hear it.
    await page.click('.ambient-chip')
    await page
      .waitForFunction(
        () =>
          window.__ambient.running &&
          Math.abs(window.__ambient.level - 0.4) < 0.001,
        null,
        { timeout: 6000 }
      )
      .catch(() => {})
    s = await snap(page)
    t('picking a bed chip starts the audition at the sheet level 0.4', () => {
      eq(s.running, true)
      eq(s.level, 0.4)
    })

    await closeSheet(page)
    await waitGone(page)
    s = await snap(page)
    t('closing the sheet releases the audition it started', () => {
      eq(s.running, false)
      eq(s.bus, false, 'the preview outlived the sheet')
    })

    // A bed already running when the sheet opens is the prayer's.
    await page.evaluate(() => window.__ambient.start())
    await page.evaluate(() => window.__ambient.setLevel(0.9))
    await openSheet(page)
    s = await snap(page)
    t('the sheet dips a running prayer bed instead of stopping it', () => {
      eq(s.running, true)
      eq(s.level, 0.4)
    })
    await closeSheet(page)
    s = await snap(page)
    t('closing restores the prayer bed it dipped', () => {
      eq(s.running, true)
      eq(s.level, 0.9)
    })

    // With a prayer bed running, another chip is a switch, not a stop.
    await openSheet(page)
    await page.evaluate(() => document.querySelector('[data-preset="ocean"]')?.click())
    await settle(page, 900)
    await closeSheet(page)
    s = await snap(page)
    t('switching chips while a prayer bed runs keeps it running', () => {
      eq(s.running, true, 'the switch path tore the prayer bed down')
      eq(s.level, 0.9)
    })

    // Stepping into a sub-panel exits the same way a close does.
    await page.evaluate(() => window.__ambient.stop())
    await waitGone(page)
    await openSheet(page)
    await page.click('.ambient-chip')
    await page.waitForFunction(() => window.__ambient.running, null, { timeout: 6000 })
    await page.evaluate(() => document.querySelector('[data-testid="row-privacy"]')?.click())
    await waitGone(page)
    s = await snap(page)
    t('stepping into Privacy ends the audition like a close', () => {
      eq(s.running, false)
      eq(s.bus, false, 'the preview outlived the step into a sub-panel')
    })
    // Leave the sheet on its main list and close it, for the sections below.
    await page.evaluate(() => document.querySelector('.settings-back')?.click())
    await settle(page, 300)
    await closeSheet(page)

    // ---- the idle re-arm: exactly one set of listeners, safe to kick --------
    const base = await readLive(page)
    await page.evaluate(() => window.__ambient._armIdleRetry())
    await page.evaluate(() => window.__ambient._armIdleRetry()) // must be a no-op
    const armed = await readLive(page)
    const delta = (k) => (armed.byType[k] || 0) - (base.byType[k] || 0)
    note(`idle re-arm deltas: visibilitychange=${delta('visibilitychange')} focus=${delta('focus')} pointerdown=${delta('pointerdown')}`)
    t('the idle re-arm registers exactly one set of listeners', () => {
      eq(delta('visibilitychange'), 1)
      eq(delta('focus'), 1)
      eq(delta('pointerdown'), 1)
    })
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await settle(page, 300)
    const afterKick = await readLive(page)
    t('the re-arm kick runs without page errors', () => {
      eq(afterKick.errors.length, 0, afterKick.errors.join('; '))
    })

    // ---- rapid multi-action storm: nav, settings, picks, stops --------------
    const ids = ['ocean', 'temple', 'rain', 'forest', 'space', 'warm', 'reiki']
    for (let i = 0; i < 9; i++) {
      await page.evaluate(() => window.__store.getState().setSettingsOpen(true))
      await page.evaluate((id) => window.__ambient.setPreset(id), ids[i % ids.length])
      await page.evaluate(
        (h) => {
          window.location.hash = h
        },
        i % 2 ? '#/pray/christianity/lords-prayer' : '#/'
      )
      // Every third stop starts again 90ms later - inside the teardown
      // window - so the storm also exercises stop/start racing.
      if (i % 3 === 0) await page.evaluate(() => window.__ambient.stop())
      else await page.evaluate(() => window.__ambient.start())
      await page.evaluate(() => window.__store.getState().setSettingsOpen(false))
      await settle(page, 90)
    }
    await page.evaluate(() => window.__store.getState().setSettingsOpen(false))
    await page.evaluate(() => window.__ambient.stop())
    await waitGone(page)
    const storm = await readLive(page)
    s = await snap(page)
    note(`storm end: running=${s.running} bus=${s.bus} errors=${storm.errors.length}`)
    t('the storm ends with the bed released and no page errors', () => {
      eq(s.running, false)
      eq(s.bus, false, 'a bed survived the storm unmuted')
      eq(storm.errors.length, 0, storm.errors.join('; '))
    })

    // ---- the rendered graph contains no click ------------------------------
    // Everything above pins state; a click lives in samples. Render the real
    // generator - and then a whole preset - through an OfflineAudioContext and
    // read the output the way an ear does: a click is a sample-to-sample step
    // far beyond its neighbours. Math.random is seeded so the buffer is the
    // same on every machine and the wrap points are reproducible.
    const render = await page.evaluate(async () => {
      const { makeNoiseBuffer, AmbientEngine } = await import('/src/audio/ambience.js')
      let lcg = 42
      const real = Math.random
      Math.random = () => {
        lcg = (lcg * 1664525 + 1013904223) >>> 0
        return lcg / 4294967296
      }
      try {
        const sr = 44100
        const len = sr * 3
        const ctx = new OfflineAudioContext(1, sr * 7, sr)
        const buf = makeNoiseBuffer(ctx)
        const src = ctx.createBufferSource()
        src.buffer = buf
        src.loop = true
        const g = ctx.createGain()
        g.gain.value = 0.5
        src.connect(g)
        g.connect(ctx.destination)
        src.start(0)
        const out = await ctx.startRendering()
        const d = out.getChannelData(0)
        let maxStep = 0
        for (let i = 1; i < d.length; i++) {
          // The wrap pairs (len-1->len and 2len-1->2len) are the seams under
          // test; including them in the baseline would let a click certify
          // itself, since the max step would then BE the seam.
          if (i === len || i === 2 * len) continue
          maxStep = Math.max(maxStep, Math.abs(d[i] - d[i - 1]))
        }
        const seam1 = Math.abs(d[len] - d[len - 1])
        const seam2 = Math.abs(d[2 * len] - d[2 * len - 1])

        // A whole preset end to end: any builder that starts or stops a
        // source without a ramp lands here as a gross step.
        const e = new AmbientEngine()
        const octx = new OfflineAudioContext(2, sr * 7, sr)
        e.ctx = octx
        e.master = octx.createGain()
        e.master.gain.value = 1.6
        e.master.connect(octx.destination)
        e.buildPreset('reiki')
        const full = await octx.startRendering()
        const fd = full.getChannelData(0)
        let fullMax = 0
        for (let i = 1; i < fd.length; i++) {
          fullMax = Math.max(fullMax, Math.abs(fd[i] - fd[i - 1]))
        }
        return { maxStep, seam1, seam2, fullMax }
      } finally {
        Math.random = real
      }
    })
    note(`render: loopMaxStep=${render.maxStep.toFixed(4)} seams=${render.seam1.toFixed(4)}/${render.seam2.toFixed(4)} presetMaxStep=${render.fullMax.toFixed(4)}`)
    t('the rendered noise loop clicks at neither wrap point', () => {
      // The walk's own consecutive samples land near 0.037 at gain 0.5. A
      // wrap twice that is the periodic click; a crossfaded seam stays inside
      // the walk's own step distribution, so 2x plus an absolute floor holds
      // the fix with margin while still failing the hard wrap by ~50%.
      const bound = Math.max(render.maxStep * 2, 0.05)
      assert(render.seam1 <= bound, `wrap 1: ${render.seam1.toFixed(4)} > ${bound.toFixed(4)}`)
      assert(render.seam2 <= bound, `wrap 2: ${render.seam2.toFixed(4)} > ${bound.toFixed(4)}`)
    })
    t('a full preset renders without a gross discontinuity', () => {
      // Generous on purpose: this is the net for a hard start/stop of the
      // whole graph, not a tone check. Healthy builders stay well under 0.5;
      // a source cut at full master gain lands near 1.0.
      assert(render.fullMax < 0.5, `preset max step ${render.fullMax.toFixed(4)}`)
    })

    // ---- all seven beds are equally loud ---------------------------------
    // The builders hand-tune their own pad/air gains, and nothing ever
    // equalized the result: measured raw, Space ran 1.54x the median and
    // Temple 0.67x - a 2.3x spread ("some are louder than others"). The fix
    // is PRESET_TRIM on the preset bus; this renders every preset through
    // the real graph and asserts the levels land inside one band, so a
    // generator retune that re-unbalances the rack fails here rather than
    // in someone's headphones. Offline renders are deterministic (seeded
    // Math.random, fixed length), so the band can be tight.
    const loudness = await page.evaluate(async () => {
      const { AmbientEngine } = await import('/src/audio/ambience.js')
      let lcg = 42
      const real = Math.random
      Math.random = () => {
        lcg = (lcg * 1664525 + 1013904223) >>> 0
        return lcg / 4294967296
      }
      try {
        const sr = 44100
        const ids = ['reiki', 'ocean', 'temple', 'rain', 'forest', 'space', 'warm']
        const out = {}
        for (const id of ids) {
          const octx = new OfflineAudioContext(2, sr * 6, sr)
          const e = new AmbientEngine()
          e.ctx = octx
          e.master = octx.createGain()
          e.master.gain.value = 1
          e.master.connect(octx.destination)
          e.buildPreset(id)
          const rendered = await octx.startRendering()
          const d = rendered.getChannelData(0)
          const skip = Math.floor(sr * 1.1) // past the crossfade
          let sum = 0
          let n = 0
          for (let i = skip; i < d.length; i++) {
            sum += d[i] * d[i]
            n++
          }
          out[id] = Math.sqrt(sum / n)
        }
        return out
      } finally {
        Math.random = real
      }
    })
    const levels = Object.entries(loudness)
    const rmsList = levels.map(([, v]) => v)
    const coreIds = ['ocean', 'temple', 'rain', 'forest', 'space']
    const core = coreIds.map((id) => loudness[id])
    const coreLo = Math.min(...core)
    const coreHi = Math.max(...core)
    const quietIds = ['reiki', 'warm']
    const quietHi = Math.max(...quietIds.map((id) => loudness[id]))
    const lo = Math.min(...rmsList)
    const hi = Math.max(...rmsList)
    note(`loudness: ` + levels.map(([k, v]) => `${k}=${v.toFixed(4)}`).join(' ') +
      ` core=${(coreHi / coreLo).toFixed(3)}x quiet=${(quietHi / coreLo).toFixed(3)}x`)
    // The five core beds keep the original 1.15x equal-loudness rack. On
    // 2026-12-31 the reader asked to "turn down warming pad and reiki drift
    // by 50%" after the owl/cricket retune, so those two are now an
    // intentionally quieter tier (~0.5x of the core), pinned here so a later
    // trim "rebalance" cannot quietly put them back at full volume.
    t('the five core beds stay on the loudness rack', () => {
      assert(coreLo > 0, 'a bed rendered silent: ' + JSON.stringify(loudness))
      assert(coreHi / coreLo <= 1.15,
        `core bed spread ${(coreHi / coreLo).toFixed(2)}x > 1.15x - a preset drifted off the rack: ` +
        JSON.stringify(Object.fromEntries(levels.map(([k, v]) => [k, +v.toFixed(4)]))))
    })
    t('reiki and warm sit in the deliberately quiet half-level tier', () => {
      const share = quietHi / coreLo
      assert(share >= 0.3 && share <= 0.62,
        `quiet tier ${share.toFixed(3)}x of core - expected ~0.5x (50% down): ` +
        JSON.stringify(Object.fromEntries(levels.map(([k, v]) => [k, +v.toFixed(4)]))))
      assert(lo > 0, 'a bed rendered silent: ' + JSON.stringify(loudness))
    })

    // ---- 2026-12-31: raising the bed must not duck the prayer voice --------
    // The voice used to connect to ambient.limiter, the same 18:1 compressor
    // the bed fed, so turning up the ambient slider drove gain reduction on
    // the recitation. Render a 1000Hz "voice" through speech._outNode() with
    // the bed silent vs loud and measure the tone component: it must be the
    // same. Bed peak is kept under the 0.7 ceiling knee so the two sum cleanly.
    const voiceIso = await page.evaluate(async () => {
      const { AmbientEngine, ceilingCurve } = await import('/src/audio/ambience.js')
      const { speech } = await import('/src/audio/speech.js')
      const sr = 44100
      const toneAmp = (d, freq, from, to) => {
        const coeff = 2 * Math.cos((2 * Math.PI * freq) / sr)
        let s1 = 0, s2 = 0
        for (let i = from; i < to; i++) {
          const s = d[i] + coeff * s1 - s2
          s2 = s1; s1 = s
        }
        const power = s1 * s1 + s2 * s2 - coeff * s1 * s2
        return Math.sqrt(Math.max(0, power)) / (to - from)
      }
      const render = async (bedGain) => {
        const ctx = new OfflineAudioContext(1, sr * 4, sr)
        const e = new AmbientEngine()
        e.ctx = ctx
        e.limiter = ctx.createDynamicsCompressor()
        e.limiter.threshold.value = -14
        e.limiter.knee.value = 10
        e.limiter.ratio.value = 18
        e.limiter.attack.value = 0.006
        e.limiter.release.value = 0.32
        e.ceiling = ctx.createWaveShaper()
        e.ceiling.curve = ceilingCurve()
        e.ceiling.connect(ctx.destination)
        e.limiter.connect(e.ceiling)
        e.master = ctx.createGain()
        e.master.gain.value = bedGain
        e.master.connect(e.limiter)
        e.voiceBus = ctx.createGain()
        e.voiceBus.gain.value = 1
        e.voiceBus.connect(e.ceiling)
        window.__ambient.voiceBus = e.voiceBus
        try {
          const voice = ctx.createOscillator()
          voice.frequency.value = 1000
          const vg = ctx.createGain()
          vg.gain.value = 0.15
          voice.connect(vg)
          vg.connect(speech._outNode(ctx))
          voice.start()
          voice.stop(sr * 4)
          e.buildPreset('ocean')
          const out = await ctx.startRendering()
          return toneAmp(out.getChannelData(0), 1000, sr, sr * 3)
        } finally {
          window.__ambient.voiceBus = null
        }
      }
      return { low: await render(0), high: await render(2.0) }
    })
    note(`voice isolation: bed0=${voiceIso.low.toFixed(4)} bedHigh=${voiceIso.high.toFixed(4)} ` +
      `ratio=${(voiceIso.high / voiceIso.low).toFixed(3)}`)
    t('turning up the bed does not duck the prayer voice', () => {
      assert(voiceIso.low > 0.001, `voice tone did not render: ${JSON.stringify(voiceIso)}`)
      const ratio = voiceIso.high / voiceIso.low
      assert(Math.abs(ratio - 1) <= 0.02,
        `voice level changed by ${((ratio - 1) * 100).toFixed(1)}% when the bed rose - ` +
        'the voice is still routed through the bed compressor: ' + JSON.stringify(voiceIso))
    })

    // ---- four reports, pinned where they were fixed -----------------------
    // 1. "add a 777 Hz low-pass to tame [Reiki Drift]" (2026-12-20), revised
    //    2026-12-21: "can we make reiki drift a notch filter instead of low
    //    pass?" The bed gets a tone stage (_tone) that everything passes
    //    through before the bus; the contract is the node itself (type and
    //    frequency), because what it removes is honest-but-tiny either way
    //    (0.6% of the bed's energy sits above 777 Hz - see
    //    scripts/probe-bed-tone.mjs) and no level assertion could tell a real
    //    tone stage from a comment.
    // 2. "Forest Stillness and Warming Pad are too similar" (2026-12-20).
    //    Measured side by side their 4-band profiles were 0.058 apart while
    //    distinct beds sit at 0.19-0.24, so the retune had to move a number
    //    anyone can re-measure - otherwise "slightly airier" is a claim, not
    //    a fix, and the next small tweak could walk them back together.
    // 3. "warming pad doesnt really sound like anything" (2026-12-21). The
    //    loudness contract above (total RMS) cannot see this failure: it
    //    counts Warm's 98-147 Hz fundamentals at full value even though a
    //    phone speaker cannot reproduce them. The 700 Hz band share is the
    //    audible-surface number (0.179 before the partials, 0.432 after).
    // 4. "its kind of rumbly and maybe overpowering" (same report, Reiki).
    //    The 120 Hz band share is the rumble number (0.762 before the
    //    two-pad voicing, 0.650 after).
    const toneContracts = await page.evaluate(async () => {
      const { AmbientEngine } = await import('/src/audio/ambience.js')
      let lcg = 42
      const real = Math.random
      Math.random = () => {
        lcg = (lcg * 1664525 + 1013904223) >>> 0
        return lcg / 4294967296
      }
      try {
        const sr = 44100
        const build = (id) => {
          const octx = new OfflineAudioContext(2, sr * 6, sr)
          const e = new AmbientEngine()
          e.ctx = octx
          e.master = octx.createGain()
          e.master.connect(octx.destination)
          e.buildPreset(id)
          return { octx, e }
        }
        const render = async (id, shape) => {
          const { octx, e } = build(id)
          if (shape) {
            const f = octx.createBiquadFilter()
            f.type = shape.type
            f.frequency.value = shape.freq
            f.Q.value = shape.q ?? 0.707
            e.presetBus.disconnect()
            e.presetBus.connect(f)
            f.connect(e.master)
          }
          const out = await octx.startRendering()
          const d = out.getChannelData(0)
          const skip = Math.floor(sr * 1.1)
          let sum = 0
          let n = 0
          for (let i = skip; i < d.length; i++) {
            sum += d[i] * d[i]
            n++
          }
          return Math.sqrt(sum / n)
        }
        const reikiTone = build('reiki').e.presetTone
        const warmTone = build('warm').e.presetTone
        const profiles = {}
        for (const id of ['forest', 'warm', 'reiki']) {
          const plain = await render(id, null)
          const b = {}
          for (const freq of [120, 300, 700, 1600]) {
            // Q=1, matching scripts/probe-bed-tone.mjs: the thresholds below
            // were calibrated against the probe's numbers, and at the render
            // helper's 0.707 default every share inflates (reiki's 120 Hz
            // share read 0.746 instead of 0.650) and the contracts pin the
            // wrong metric.
            b[freq] = (await render(id, { type: 'bandpass', freq, q: 1 })) / plain
          }
          profiles[id] = b
        }
        const dist = Math.sqrt(
          [120, 300, 700, 1600].reduce((s, k) => s + (profiles.forest[k] - profiles.warm[k]) ** 2, 0)
        )
        return {
          reiki: reikiTone
            ? { type: reikiTone.type, freq: reikiTone.frequency.value, q: reikiTone.Q.value }
            : null,
          warm: warmTone ? { type: warmTone.type, freq: warmTone.frequency.value } : null,
          profiles,
          dist
        }
      } finally {
        Math.random = real
      }
    })
    note(`tone: reiki=${JSON.stringify(toneContracts.reiki)} warm=${JSON.stringify(toneContracts.warm)}`)
    note(`forest-vs-warm distance=${toneContracts.dist.toFixed(3)} ` +
      `forest=${JSON.stringify(toneContracts.profiles.forest)} warm=${JSON.stringify(toneContracts.profiles.warm)}`)
    t('the reiki bed passes through its 777 Hz notch', () => {
      assert(toneContracts.reiki, 'reiki built with no tone stage at all')
      eq(toneContracts.reiki.type, 'notch', 'the tone stage is not a notch')
      eq(toneContracts.reiki.freq, 777, 'the tone stage is not at 777 Hz')
      eq(toneContracts.warm, null, 'a bed with no tone stage kept a stale one')
    })
    t('warming pad carries a surface a small speaker can play', () => {
      const share = toneContracts.profiles.warm[700]
      assert(
        share >= 0.30,
        `warm 700 Hz band share ${share.toFixed(3)} < 0.30 - on a small speaker ` +
        `(which cannot reproduce its 98-147 Hz fundamentals) the bed is back to ` +
        `near-silence (it measured 0.179 before the partials, 0.432 after): ` +
        JSON.stringify(toneContracts.profiles.warm)
      )
    })
    t('reiki drift no longer sits on its sub', () => {
      const share = toneContracts.profiles.reiki[120]
      assert(
        share <= 0.72,
        `reiki 120 Hz band share ${share.toFixed(3)} > 0.72 - the rumble is back ` +
        `(it measured 0.762 before the two-pad voicing, 0.650 after): ` +
        JSON.stringify(toneContracts.profiles.reiki)
      )
    })
    t('Forest Stillness and Warming Pad render measurably different spectra', () => {
      assert(
        toneContracts.dist >= 0.12,
        `profile distance ${toneContracts.dist.toFixed(3)} < 0.12 - the two beds are ` +
        `drifting back together (they measured 0.058 before the retune, ` +
        `0.19-0.24 is the distance between distinct beds): ` +
        JSON.stringify(toneContracts.profiles)
      )
    })

    // ---- the footer fader is the voice, and only the voice ----------------
    // Two reports, pulling in opposite directions, and they narrow the design
    // rather than contradict it:
    //   1. "the vertical sound toggle disproportionately affects voice and
    //      ambient sound volumes" - so the two engines must reach a new level
    //      by the same route when one control governs both.
    //   2. "ambient at 100 + prayer voice at 0 must NOT silence ambient" - so
    //      no single control may govern both.
    // The resolution is that the footer fader IS the prayer voice's level (its
    // aria-label says so, the same string the Settings slider uses), the bed has
    // its own slider, and the room mute is the one switch that silences both.
    //
    // This section pins that contract instead of an impression: it wraps the
    // engines' setVolume and drives the real footer slider to prove the level
    // reaches the voice and that the bed is only ever gated (1/0), never scaled
    // by the voice. Recording the calls rather than sampling the gain over
    // wall-clock is deliberate: a suspended headless context never advances its
    // clock, and a running one only lets you chase a moving target.
    await goView(page, '#/pray/christianity/lords-prayer', '.prayer-stage', 15000)
    await page.waitForSelector('.vol-slider-vert', { timeout: 15000 })

    const wire = await page.evaluate(async () => {
      const store = window.__store
      // Known, audible levels so every key step is a real move off the floor,
      // and unmuted so the mute-seed branch in the control can't reroute it.
      store.setState({ muted: false, volume: 0.8, ambienceLevel: 1 })
      await window.__ambient.ensure()
      // A bed that is actually audible: the page is not praying, so the engine's
      // own level is still at its idle value unless we set it, and a previous
      // test may have left the room muted - open the gate explicitly.
      window.__ambient.setVolume(1)
      window.__ambient.setLevel(0.9)
      window.__faderGot = { voice: [], bed: [] }
      const sp = window.__speech
      const am = window.__ambient
      const v0 = sp.setVolume
      const a0 = am.setVolume
      // Delegating wrappers, left installed: read once here, and the page is
      // discarded at the end of the run.
      sp.setVolume = function (v) { window.__faderGot.voice.push(v); return v0.call(this, v) }
      am.setVolume = function (v) { window.__faderGot.bed.push(v); return a0.call(this, v) }
      window.__faderTc = []
      const orig = AudioParam.prototype.setTargetAtTime
      AudioParam.prototype.setTargetAtTime = function (value, startTime, timeConstant) {
        try {
          const m = window.__ambient.master
          if (m && this === m.gain) window.__faderTc.push({ value, timeConstant })
        } catch {}
        return orig.call(this, value, startTime, timeConstant)
      }
      return { has: !!document.querySelector('.vol-slider-vert') }
    })
    t('the prayer footer exposes its vertical fader', () => eq(wire.has, true))

    // Move it the way a thumb does. usePrayerKeys may also answer the arrows
    // (a separate +/-0.08 alongside the control's own 0.05 step); every
    // assertion below is written against the invariant - one level for the
    // voice, a gate for the bed - so either path, or both, has to agree.
    await page.focus('.vol-slider-vert')
    for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowLeft')
    await settle(page, 300)
    const parity = await page.evaluate(() => ({
      voice: window.__faderGot.voice,
      bed: window.__faderGot.bed,
      store: window.__store.getState().volume,
      gate: window.__ambient.gate,
      slider: Number(document.querySelector('.vol-slider-vert').value)
    }))
    note(`fader: steps=${parity.voice.length} voice=[${parity.voice.join(', ')}] bed=[${parity.bed.join(', ')}] store=${parity.store}`)
    t('the footer fader pushes its level into the voice', () => {
      assert(parity.voice.length > 0, 'the slider never reached the voice - no step fired')
      eq(parity.voice[parity.voice.length - 1], parity.store,
        'the voice was not left at the store volume')
      eq(Math.round(parity.store * 100) / 100, parity.slider,
        'the slider position and the store volume disagree')
    })
    t('the footer fader never scales the bed - it only opens or closes its gate', () => {
      assert(parity.bed.length > 0, 'the bed was never told about the move at all')
      for (const v of parity.bed) {
        assert(v === 1,
          `the bed was handed ${v} - the voice level reached the ambient engine, ` +
          'so a silent voice silences a full room')
      }
      eq(parity.gate, 1, 'the bed gate was left closed while the room is unmuted')
    })

    // The user's exact setting: ambient at 100%, prayer voice at 0. The bed must
    // stay audible. Driven through the real slider (20 steps down to the floor),
    // then read off the live master gain - this is the bug report, executed.
    await page.focus('.vol-slider-vert')
    for (let i = 0; i < 24; i++) await page.keyboard.press('ArrowLeft')
    await settle(page, 600)
    const silentVoice = await page.evaluate(() => {
      const a = window.__ambient
      // The engine skips re-scheduling an identical target (that is the click
      // fix), so read the last target it actually SCHEDULED rather than a live
      // audio-param sample: a suspended headless context never advances its
      // clock, so gain.value would still be the pre-ramp number.
      return {
        volume: window.__store.getState().volume,
        ambienceLevel: window.__store.getState().ambienceLevel,
        muted: window.__store.getState().muted,
        gate: a.gate,
        level: a.level,
        target: a._lastRampTarget
      }
    })
    note(`silent voice: ` + JSON.stringify(silentVoice))
    t('ambient at 100% survives a prayer voice at 0%', () => {
      eq(silentVoice.volume, 0, 'the slider did not reach 0')
      assert(silentVoice.muted === false, 'the room was muted by the voice slider')
      eq(silentVoice.ambienceLevel, 1, 'the ambience slider moved with the voice')
      eq(silentVoice.gate, 1, 'the voice slider closed the bed gate')
      assert(silentVoice.target !== null, 'no audio graph to schedule against')
      assert(silentVoice.target > 0.5,
        `the bed master was scheduled to ${silentVoice.target} with the voice at 0 - ` +
        'the room was silenced')
    })

    // ...and the room mute must still be absolute, exactly as before.
    const mutedGain = await page.evaluate(async () => {
      const { applyVolumes } = await import('/src/audio/volumes.js')
      const store = window.__store
      store.setState({ muted: true })
      applyVolumes()
      return { gate: window.__ambient.gate }
    })
    t('muting still closes the bed gate', () => eq(mutedGain.gate, 0))

    // The ramp constants. _rampMaster classifies rise-vs-fall from the live
    // parameter, so a mid-ramp read (or a frozen suspended clock) would decide
    // the classification for us. Pinning first makes every step below
    // unambiguous: a setValueAtTime hold is constant however far the clock has
    // moved, and nulling _lastRampTarget stops the skip check from swallowing
    // the probe. The probe drives the engine API directly (not the store) so
    // its values cannot be perturbed by UI state; it leaves the engine silent.
    //
    // An earlier test in this file muted the room, so the probe must first open
    // the gate and the ambience slider: with either at 0 every target is 0, and
    // the "ramp constants" below would describe a mute rather than a level.
    const ramps = await page.evaluate(() => {
      const a = window.__ambient
      if (!a.ctx || !a.master) return { error: 'no graph to schedule against' }
      window.__store.setState({ muted: false, ambienceLevel: 1 })
      a.setVolume(1)
      const rec = window.__faderTc
      const take = () => { const out = rec.slice(); rec.length = 0; return out }
      const pin = (at) => {
        const t = a.ctx.currentTime
        a.master.gain.cancelScheduledValues(t)
        a.master.gain.setValueAtTime(at, t)
        a._lastRampTarget = null
      }
      take()                    // discard whatever the restore scheduled
      pin(0)
      a.setLevel(0.9)           // prayer arrival: must stay a GENTLE rise
      const gentle = take()
      pin(0)
      a.setVolume(1)            // gate path, rising from the pinned 0
      const up = take()
      pin(10)
      a.setVolume(0)            // gate path, falling from the pinned 10
      const down = take()
      a.setVolume(1)            // hand the page on with the gate open...
      take()
      pin(0)                    // ...but the parameter where a stop leaves it
      return { gentle, up, down }
    })
    const lastTc = (r) => (r && r.length ? r[r.length - 1].timeConstant : null)
    note(`ramps: gentle=${lastTc(ramps.gentle)} up=${lastTc(ramps.up)} down=${lastTc(ramps.down)}` +
      (ramps.error ? ` (${ramps.error})` : ''))
    t('the prayer-arrival swell keeps its gentle rise', () => {
      if (ramps.error) throw new Error(ramps.error)
      const tc = lastTc(ramps.gentle)
      assert(tc !== null, 'setLevel scheduled no master ramp at all')
      assert(tc >= 0.5, `arrival ramp tau ${tc}s < 0.5s - the swell was fast-tracked away`)
    })
    t('a fader rise ramps as fast as the voice, not like an arrival', () => {
      if (ramps.error) throw new Error(ramps.error)
      const tc = lastTc(ramps.up)
      assert(tc !== null, 'setVolume scheduled no master ramp at all')
      assert(tc <= 0.15,
        `fader rise tau ${tc}s > 0.15s while the voice moves in ~0.03s - ` +
        'the bed lags seconds behind on every upward drag (the reported disproportion)')
    })
    t('a fader fall is fast too', () => {
      if (ramps.error) throw new Error(ramps.error)
      const tc = lastTc(ramps.down)
      assert(tc !== null, 'setVolume(fall) scheduled no master ramp at all')
      assert(tc <= 0.15, `fader fall tau ${tc}s > 0.15s - down-drags lag the voice too`)
    })

    // The bed has no voice factor at all. This is the exact regression that
    // silenced the room: bedTarget used to take the shared volume as a third
    // multiplier, so a prayer voice at 0 muted a bed at 100% - and the ambience
    // slider could not bring it back. An extra `volume` key must now be inert;
    // the mute gate is the only thing the voice's engine can reach.
    const independence = await page.evaluate(async () => {
      const { bedTarget } = await import('/src/audio/ambience.js')
      return {
        open: bedTarget({ level: 0.9, ambienceLevel: 1, gate: 1 }),
        withVoice: bedTarget({ level: 0.9, ambienceLevel: 1, gate: 1, volume: 0 }),
        closed: bedTarget({ level: 0.9, ambienceLevel: 1, gate: 0 }),
        silentBed: bedTarget({ level: 0.9, ambienceLevel: 0, gate: 1 })
      }
    })
    note(`independence: ` + JSON.stringify(independence))
    t('bedTarget ignores a voice volume and only obeys the mute gate', () => {
      assert(independence.open > 0, 'a fully open bed computed as silent')
      eq(independence.withVoice, independence.open,
        'a `volume: 0` key changed the bed - the voice level is still a bed factor')
      eq(independence.closed, 0, 'gate 0 did not silence the bed')
      eq(independence.silentBed, 0, 'ambienceLevel 0 did not silence the bed')
    })

    // Navigation still answers after everything above. The deep link selects
    // the prayer itself; bare '#/prayer' renders only with a prior selection,
    // which a fresh profile does not have.
    await goView(page, '#/pray/christianity/lords-prayer', '.prayer-stage', 15000)
    await goView(page, '#/', '.view', 15000)
    t('navigation still works after the storm', () => eq(s.settingsOpen, false))
  })
} finally {
  killTree(server)
}
finish()
