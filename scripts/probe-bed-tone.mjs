// Tone probe for the seven ambient beds: how much energy each one actually
// carries above 777 Hz (the reported "Reiki Drift is too bright, tame it"
// number), what a 777 Hz low-pass would do to it, and a coarse 4-band
// profile per bed so "Forest Stillness and Warming Pad sound the same" can be
// compared in numbers before and after a retune.
//
// Everything renders through the REAL graph (AmbientEngine.buildPreset) in an
// OfflineAudioContext, exactly like the loudness rack in test-audio-ambient -
// the only difference is what is inserted between the preset bus and master,
// and which filter a copy of the render is measured through.
//
// Usage: node scripts/probe-bed-tone.mjs
import { begin, note, withBrowser, startDevServer, bootPage, finish, killTree } from './lib/lifecycle.mjs'

begin()
const server = await startDevServer()
try {
  await withBrowser(async (browser) => {
    const page = await bootPage(browser, {
      initScript: () => {
        try {
          localStorage.setItem('pe-onboarded', '1')
        } catch {}
      }
    })
    const rows = await page.evaluate(async () => {
      const { AmbientEngine } = await import('/src/audio/ambience.js')
      // Deterministic noise walk / detune, same LCG the loudness rack uses.
      let lcg = 42
      const real = Math.random
      Math.random = () => {
        lcg = (lcg * 1664525 + 1013904223) >>> 0
        return lcg / 4294967296
      }
      try {
        const sr = 44100
        const ids = ['reiki', 'ocean', 'temple', 'rain', 'forest', 'space', 'warm']
        // shape: null = as shipped, or a filter inserted between the preset
        // bus and master (the trim lives on the bus, so this sits after it).
        const render = async (id, shape) => {
          const octx = new OfflineAudioContext(2, sr * 6, sr)
          const e = new AmbientEngine()
          e.ctx = octx
          e.master = octx.createGain()
          e.master.gain.value = 1
          e.master.connect(octx.destination)
          e.buildPreset(id)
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
          const skip = Math.floor(sr * 1.1) // past the crossfade, as the rack
          let sum = 0
          let n = 0
          for (let i = skip; i < d.length; i++) {
            sum += d[i] * d[i]
            n++
          }
          return Math.sqrt(sum / n)
        }
        const out = {}
        for (const id of ids) {
          const plain = await render(id, null)
          const lp = await render(id, { type: 'lowpass', freq: 777 })
          const hp = await render(id, { type: 'highpass', freq: 777 })
          const bands = {}
          for (const freq of [120, 300, 700, 1600]) {
            bands[freq] = await render(id, { type: 'bandpass', freq, q: 1 })
          }
          out[id] = {
            plain,
            lp,
            hp,
            bands,
            // Energy share above 777 Hz: (rms_hp / rms_plain)^2.
            above: (hp / plain) ** 2,
            // What the low-pass would take out, in dB (negative = quieter).
            tameDb: 20 * Math.log10(lp / plain),
            // Coarse spectrum shape, each band relative to the plain level.
            profile: Object.fromEntries(
              Object.entries(bands).map(([k, v]) => [k, +(v / plain).toFixed(3)])
            )
          }
        }
        return out
      } finally {
        Math.random = real
      }
    })
    for (const [id, r] of Object.entries(rows)) {
      note(
        `${id.padEnd(7)} above777=${(r.above * 100).toFixed(1)}%  ` +
          `lp777=${r.tameDb.toFixed(2)}dB  ` +
          `profile=${JSON.stringify(r.profile)}`
      )
    }
    // Forest vs warm, in one line: the closer their profiles, the more they
    // sound alike.
    const f = rows.forest.profile
    const w = rows.warm.profile
    const dist = Math.sqrt(
      Object.keys(f).reduce((s, k) => s + (f[k] - w[k]) ** 2, 0)
    )
    note(`forest-vs-warm profile distance=${dist.toFixed(3)} (0 = identical)`)
  })
} finally {
  killTree(server)
}
finish()
