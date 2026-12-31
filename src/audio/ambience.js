// A soft, endless ambient bed: warm drone, distant wind, and a singing bowl.
// Built on the Web Audio API so it works offline with no audio files.

import { useStore } from '../store.js'
import { AMBIENT_PRESETS } from './presets.js'
import { TEST_HOOKS } from '../shared/testHooks.js'

// Crossfade duration (seconds) for swapping ambient beds.
const XFADE = 0.85

// A bounded timeline of what the engine actually did, read by the ?diag=1
// panel and by nothing else.
//
// It exists because the ambient complaint is a SEQUENCE, not a state: "glitchy
// sounds from the ambient stop/starting during navigation" describes events
// that happened over the previous seconds, and a snapshot of the master gain
// taken whenever someone manages to open the panel cannot show them. This
// records the moments that can be heard - a start, a stop, a preset rebuild,
// a teardown, every ramp that really scheduled (the skip guard means the
// repeats a re-render produces are already filtered out), every gate change,
// every context state change - stamped with wall-clock time so a note like
// "the click was at 14:22:07" can be matched against the list.
//
// Read-only by construction: nothing in the engine reads it back, it only
// pushes, and `note` cannot throw (a diagnostics helper must never be able to
// take down a ramp). Capped so an hour of navigation cannot grow it.
export const ambientLog = []
const LOG_MAX = 48
function note(what) {
  try {
    ambientLog.push({ t: Date.now(), what })
    if (ambientLog.length > LOG_MAX) ambientLog.shift()
  } catch {}
}

// How loud the bed should be, as a Web Audio gain.
//
// Pulled out of the class so the arithmetic can be tested without an
// AudioContext, which is why this bug survived: the floor that made "Ambient
// sound volume: 0" still audible was a single term in one expression, reachable
// only by actually hearing it.
//
// Three independent factors, and any of them being 0 must be silence:
//   level          the engine's own level (0 stopped, 0.4 settings, 0.9 praying)
//   ambienceLevel  the user's "Ambient sound volume" slider
//   gate           the room mute, 1 open / 0 muted - NOT the voice fader
//
// The gate used to be the prayer-voice volume, shared with the voice engine, so
// turning the voice down turned the room down and a voice at 0 silenced a bed
// at 100%. The two levels are independent now (see audio/volumes.js); all this
// factor still does is let the one true mute reach the bed without the bed
// having to know what "muted" means.
//
// 7.5 is the headroom multiplier: the bed runs loud behind a limiter, because a
// phone speaker rolls off hard below ~200 Hz and the pads alone are nearly
// inaudible on a handset.
export const BED_HEADROOM = 7.5

// Per-preset loudness trim, applied on the preset bus in buildPreset.
//
// The seven builders hand-tune their own pad/air gains, which sets their
// tone but not their level: _pad sums every note under one gain, so a
// five-note stack (Reiki) and a two-note stack (Temple) at the "same" gain
// are not the same loudness, and nothing ever equalized the result. The
// request was simple - "some are louder than others, normalize them" - and
// the honest way to do that is to measure, not to guess: render each preset
// through an OfflineAudioContext and take the RMS past the crossfade.
//
// Measured at master gain 1 (median = Reiki):
//   reiki 0.0714  ocean 0.1070  temple 0.0512  rain 0.0688
//   forest 0.0608  space 0.1176  warm   0.0855
// Each trim is median/rms, so after the table every bed lands on the same
// measured level (test-audio-ambient renders all seven and asserts they stay
// inside a band).
//
// Ocean and Rain were re-measured on 2026-11-29 after their builders were
// retuned for the "too much wind" and "harsh" reports. Both moved the SAME
// way: air gain down, pad gain up. Because _pad sums every note under one
// gain and a sine converts gain to RMS far more efficiently than filtered
// noise does, the pad dominates the measurement - so raising it pushed both
// raws up ~23% (Ocean 0.0872 -> 0.1070, Rain 0.0561 -> 0.0688) even though
// each bed's air layer got quieter. That is the rack working as intended: the
// raw moves, the trim absorbs it, and what actually changes for the listener
// is the air-to-pad BALANCE (Rain's effective air 0.069 -> 0.040, Ocean's
// 0.061 -> 0.030) - which is the part that was complained about.
//
// Reiki's figure was from the 2026-11-27 rebuild (three voices instead of
// five - see the builder) and stayed the anchor the other six scale against
// until 2026-12-21, when the de-rumble voicing (see the builder) dropped its
// raw from 0.0740 to 0.0587 - the 392 Hz voice through the pad's 300 Hz
// low-pass and the 777 Hz notch's skirt is worth less than the gain numbers
// suggest. Trim 1 -> 1.22 puts it back on the rack (0.0716); the other six
// were measured absolute, so they do not move.
//
// Forest was re-measured on 2026-12-20 when it and Warming Pad were pulled
// apart (see the builders): stepping the pad back and leaning on the leaf
// layer moved its raw to 0.0522, so its trim went 1.17 -> 1.37. Warm moved
// too - its slower, deeper swell sits lower inside the 6 s measurement
// window - so 0.83 -> 0.92 puts it back on the rack with headroom (the band
// measured 1.147x at 0.83, too close to the 1.15x line to ship). On
// 2026-12-21 Warm gained its octave partials (see the builder), ~6% more
// raw, so 0.92 -> 0.86 lands it back on the rack. Same rule
// as Ocean/Rain above: the builder sets the tone, the trim sets the level,
// and the band test is what proves the two together.
//
// Kept as one table at the single choke point every bed passes through
// (the bus ramp in buildPreset), so rebuilding a generator can never
// silently re-unbalance the rack, and the values are testable without an
// AudioContext - same pattern as BED_HEADROOM and ceilingCurve.
export const PRESET_TRIM = {
  // 2026-12-30: the owl/cricket beds step their pads back so the wildlife
  // carries them; trims re-measured to land ~1 dB below the other five.
  // 2026-12-31: "lets also turn down warming pad and reiki drift by 50%" -
  // both trims halved again (1.48 -> 0.74, 1.09 -> 0.545) so the two
  // wildlife beds are an intentionally quiet ~half-level tier. The other five
  // keep their 1.15x rack; test-audio-ambient pins the tier explicitly.
  reiki: 0.74,
  ocean: 0.67,
  temple: 1.4,
  rain: 1.04,
  forest: 1.37,
  space: 0.61,
  warm: 0.545
}

export function bedTarget({ level, ambienceLevel, gate }) {
  const l = Math.max(0, Math.min(1, Number(level) || 0))
  const a = Math.max(0, Math.min(1, Number(ambienceLevel) || 0))
  const g = Math.max(0, Math.min(1, Number(gate) || 0))
  return l * BED_HEADROOM * a * g
}

// Where the output ceiling starts to bend, and the WaveShaper curve behind it.
//
// Pulled out of the class like bedTarget so the shape can be tested without an
// AudioContext - and it needs testing, because it is the guarantee that nothing
// ever clips.
//
// A DynamicsCompressorNode only starts reducing gain after its attack (6 ms
// here), so transients - a bell, a chant swell, two beds crossfading, the voice
// arriving over the top - punch through it untouched. Its output is also not
// guaranteed to stay inside [-1, 1]. Float samples above 1.0 are squared off
// when the graph is rendered down to 16-bit, and that is the crunch: it gets
// worse exactly when a lot is happening at once, which is why it sounds like it
// follows a burst of activity rather than any single control.
//
// The curve is exactly linear below the knee, so ordinary levels pass through
// untouched and the bed keeps its tone; above it, it saturates smoothly to
// ~0.93 at full scale. Nothing routed through the limiter can leave it above
// 1.0, no matter how many sources sum into it.
export const CEILING_KNEE = 0.7

export function ceilingCurve(size = 4097, knee = CEILING_KNEE) {
  const curve = new Float32Array(size)
  for (let i = 0; i < size; i++) {
    const x = (i / (size - 1)) * 2 - 1
    const a = Math.abs(x)
    const y = a <= knee ? a : knee + (1 - knee) * Math.tanh((a - knee) / (1 - knee))
    curve[i] = x < 0 ? -y : y
  }
  return curve
}

// The 3-second brown-ish noise loop every "air" layer plays. Exported so the
// loop point can be asserted without an AudioContext (the generator only
// needs ctx.createBuffer), because the loop point is where a periodic click
// hides: the walk ends wherever it wandered to, and wrapping back to sample
// 0 used to be a step discontinuity once every three seconds - on every
// preset, all day. The seam is now the walk's own next step: a crossfade
// folds the walk's continuation (samples len..len+xf) back over its head, so
// d[0] equals where d[len-1] was heading and the wrap is just another sample.
export function makeNoiseBuffer(ctx, { seconds = 3, fade = 0.25 } = {}) {
  const sr = ctx.sampleRate
  const len = Math.floor(sr * seconds)
  const xf = Math.min(Math.floor(sr * fade), Math.floor(len / 4))
  // Walk a little past the end; the overrun is what folds back over the head.
  const walk = new Float32Array(len + xf)
  let last = 0
  for (let i = 0; i < walk.length; i++) {
    const white = Math.random() * 2 - 1
    last = (last + 0.02 * white) / 1.02
    walk[i] = last * 3.2
  }
  const buf = ctx.createBuffer(1, len, sr)
  const d = buf.getChannelData(0)
  d.set(walk.subarray(0, len))
  // Equal-power blend: the two independent halves trade places at constant
  // power, so the crossfade region neither dips nor bumps as it passes.
  for (let i = 0; i < xf; i++) {
    const k = i / xf
    const tailWeight = Math.cos((k * Math.PI) / 2) // walk[len+i], 1 -> 0
    const headWeight = Math.sin((k * Math.PI) / 2) // walk[i],     0 -> 1
    d[i] = walk[i] * headWeight + walk[len + i] * tailWeight
  }
  return buf
}

export class AmbientEngine {
  constructor() {
    this.ctx = null
    this.master = null
    // Both are null until ensure() builds the graph. They used to be left
    // undefined, so any caller touching ambient.limiter before a gesture (which
    // is what creates the context) read undefined rather than null.
    this.limiter = null
    this.ceiling = null
    this.voiceBus = null
    this.level = 0
    // The room mute as the engine sees it: 1 playing, 0 muted. Not a loudness
    // slider - that is ambienceLevel, read live in setLevel().
    this.gate = 1
    this.running = false
    this.startedAt = 0
    this.presetId = 'reiki'
    this.presetStops = []
    this.presetBus = null
    // The reiki bed's 777 Hz tone stage (see _tone); null on every other bed.
    this.presetTone = null
    this.chanBus = null
    this._noise = null
    this._stateWatch = false
    this._stateRetry = null
    // Set by _watchState so the idle re-arm can restart the bounded loop after
    // it has given up; _stopTimer is a pending stop-teardown, cancelled by any
    // rebuild that lands first.
    this._tryResume = null
    this._idleRearm = false
    this._stopTimer = null
  }

  // Always returns a Promise. (It used to be `async`; when the ambient rewrite
  // made it a plain function it could return `undefined`, and callers doing
  // `ambient.ensure().catch()` threw synchronously — breaking the nav play
  // button.) Never rejects: a refused resume just falls through.
  ensure() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext
      if (!AC) return Promise.resolve()
      try {
        this.ctx = new AC()
        note('ctx new')
      // The bed is deliberately loud now (~2.5 master) and the
      // recorded voice shares this same AudioContext, so bed + voice (+ chant)
      // can sum past 1.0 and crackle. The compressor keeps the bed from
      // audibly squashing; the WaveShaper after it is the actual ceiling (see
      // ceilingCurve) and is what makes clipping impossible. Everything routed
      // through Web Audio (master, chantBus, the recorded voice) goes through
      // this; the native <audio> element path is OS-mixed.
      this.limiter = this.ctx.createDynamicsCompressor()
      this.limiter.threshold.value = -14
      this.limiter.knee.value = 10
      this.limiter.ratio.value = 18
      this.limiter.attack.value = 0.006
      this.limiter.release.value = 0.32
      this.ceiling = this.ctx.createWaveShaper()
      this.ceiling.curve = ceilingCurve()
      // 2x, not 4x. Oversampling is per-sample work on the audio thread, and
      // this node sits under WebGL, the sparkle loop and every re-render on an
      // older device - where an audio thread competing for time with the UI is
      // exactly how a sound drops out mid-action. The knee is a smooth tanh and
      // is only driven into saturation by transients, so 2x already removes the
      // aliasing that 4x was bought for. Audio must not be the thing that loses.
      this.ceiling.oversample = '2x'
      this.limiter.connect(this.ceiling)
      this.ceiling.connect(this.ctx.destination)
        this.master = this.ctx.createGain()
        this.master.gain.value = 0
        // A new context means the old scheduled target is meaningless; without
        // this the first ramp of the new graph would be skipped.
        this._lastRampTarget = null
        this.master.connect(this.limiter)
        // Chant/bell bus: routed to the limiter (not the bed fader). Gated only
        // by the true mute — so the "soft chant" fallback and welcome bell stay
        // audible even with the ambience slider at 0.
        this.chanBus = this.ctx.createGain()
        this.chanBus.gain.value = this.gate
        this.chanBus.connect(this.limiter)
        // 2026-12-31: the recorded voice used to connect to `limiter` too, so
        // turning up the bed drove 18:1 gain reduction on the shared
        // compressor and made the prayer voice quieter ("turning up ambient
        // sound makes prayer voice more quiet"). Its own bus goes straight to
        // the WaveShaper ceiling: bed and voice stay independent, and their sum
        // still cannot clip. speech.js reads this node via _outNode().
        this.voiceBus = this.ctx.createGain()
        this.voiceBus.gain.value = 1
        this.voiceBus.connect(this.ceiling)
      } catch {
        return Promise.resolve()
      }
      this._watchState()
    }
    if (this.ctx.state === 'suspended') {
      // resume() refuses by rejecting only when the browser has a reason to;
      // with no user activation it stays PENDING forever instead, and start()
      // awaits this - a pending resume used to hang the whole bed build with
      // the graph still suspended. Race a deadline so callers always get an
      // answer; _watchState's bounded retry keeps working the context in the
      // background either way, and a suspended-then-built graph goes audible
      // the moment that resume lands.
      let resumeTimer
      const settled = Promise.race([
        this.ctx.resume().then(
          () => {},
          () => {}
        ),
        new Promise((resolve) => {
          resumeTimer = setTimeout(resolve, 400)
        })
      ])
      return settled.then(() => clearTimeout(resumeTimer))
    }
    return Promise.resolve()
  }

  // Keep the graph running once it exists.
  //
  // Safari INTERRUPTS an AudioContext (a call, Siri, another app taking the
  // audio session) and leaves it in 'interrupted'. Every source routed through
  // this graph - bed, recorded voice, chant - goes silent at once, and nothing
  // else in the app reads ctx.state, so the silence lasts until some unrelated
  // tap happens to call ensure() again. That is the reported "sound cuts out
  // and comes back when I do things": the taps were not causing it, they were
  // reviving it.
  //
  // statechange catches the interruption as it lands. resume() can also be
  // refused outright (no gesture yet, page backgrounded) and a refusal fires
  // no event, so the retry is explicit - bounded, because an interrupted
  // context that will not return must not schedule work forever, and re-armed
  // from scratch by the next statechange or the next ensure().
  _watchState() {
    if (this._stateWatch || !this.ctx) return
    this._stateWatch = true
    const tryResume = (attempt = 0) => {
      const ctx = this.ctx
      if (!ctx || ctx.state === 'running') {
        clearTimeout(this._stateRetry)
        this._stateRetry = null
        return
      }
      if (ctx.state === 'closed') return
      try {
        const p = ctx.resume()
        if (p && typeof p.catch === 'function') p.catch(() => {})
      } catch {}
      if (attempt >= 30) {
        // The bounded loop gives up on a refusal with no further statechange
        // coming, and that is the original bug returning with a longer fuse:
        // silence until some unrelated tap happens to call ensure(). Arm the
        // idle re-arm so the next moment the reader is actually back (visible
        // tab, focused window, a pointer down) restarts the loop from zero.
        this._armIdleRetry()
        return
      }
      clearTimeout(this._stateRetry)
      this._stateRetry = setTimeout(() => tryResume(attempt + 1), 2000)
    }
    this._tryResume = tryResume
    this.ctx.onstatechange = () => {
      // The interruption Safari is famous for lands here, and it is exactly the
      // "everything went quiet then came back" report: record it so a readout
      // can say whether the context was interrupted when the sound vanished.
      note(`ctx ${this.ctx ? this.ctx.state : '?'}`)
      tryResume(0)
    }
    tryResume(0)
  }

  // Recovery after the bounded retry loop has exhausted itself. One cheap
  // listener set, registered once, kept for the life of the graph: while the
  // context is running each kick is a state check and a no-op, and while it is
  // not, each kick restarts the bounded loop (so the bound still holds per
  // interruption - an interruption nobody returns from schedules work exactly
  // as long as it did before, which is not at all).
  _armIdleRetry() {
    if (this._idleRearm || !this._tryResume) return
    this._idleRearm = true
    const kick = () => {
      clearTimeout(this._stateRetry)
      this._stateRetry = null
      this._tryResume(0)
    }
    document.addEventListener('visibilitychange', kick)
    window.addEventListener('focus', kick)
    window.addEventListener('pointerdown', kick, { passive: true })
  }

  // ---- ambient preset synthesis ----
  // A single looping noise buffer, shared by every "air" layer.
  _noiseBuffer() {
    if (this._noise) return this._noise
    this._noise = makeNoiseBuffer(this.ctx)
    return this._noise
  }

  // Warm sustained chord: the body of most presets. Slow-breathing gain keeps
  // it from feeling static.
  _pad(bus, stops, { notes, gain = 0.05, filter = 340, type = 'sine', detune = 6, q = 0.6, breathe = 0.05, pulse = 0, pulseDepth = 0.35 }) {
    const ctx = this.ctx
    const lp = ctx.createBiquadFilter()
    lp.type = 'lowpass'
    lp.frequency.value = filter
    lp.Q.value = q
    const g = ctx.createGain()
    g.gain.value = gain
    for (const f of notes) {
      const o = ctx.createOscillator()
      o.type = type
      o.frequency.value = f
      o.detune.value = (Math.random() - 0.5) * detune
      o.connect(lp)
      o.start()
      stops.push(o)
    }
    const br = ctx.createOscillator()
    br.frequency.value = breathe
    const brG = ctx.createGain()
    brG.gain.value = gain * 0.35
    br.connect(brG)
    brG.connect(g.gain)
    br.start()
    stops.push(br)
    // A rhythmic swell so the bed breathes with a beat instead of sitting as one
    // constant drone. A slow sine LFO gating the pad gain reads as a calm pulse
    // (like a distant tide) at these rates.
    if (pulse > 0) {
      const pl = ctx.createOscillator()
      pl.type = 'sine'
      pl.frequency.value = pulse
      const plG = ctx.createGain()
      plG.gain.value = gain * pulseDepth
      pl.connect(plG)
      plG.connect(g.gain)
      pl.start()
      stops.push(pl)
    }
    lp.connect(g)
    g.connect(bus)
  }

  // Filtered looping noise: wind, rain, surf, leaves.
  _air(bus, stops, { gain = 0.008, filter = 'bandpass', freq = 480, q = 0.7, lfo = 0.06, depth = 220 }) {
    const ctx = this.ctx
    const src = ctx.createBufferSource()
    src.buffer = this._noiseBuffer()
    src.loop = true
    const bq = ctx.createBiquadFilter()
    bq.type = filter
    bq.frequency.value = freq
    bq.Q.value = q
    const g = ctx.createGain()
    g.gain.value = gain
    const lo = ctx.createOscillator()
    lo.frequency.value = lfo
    const loG = ctx.createGain()
    loG.gain.value = depth
    lo.connect(loG)
    loG.connect(bq.frequency)
    lo.start()
    stops.push(lo)
    src.connect(bq)
    bq.connect(g)
    g.connect(bus)
    src.start()
    stops.push(src)
  }

  // 2026-12-30: procedural night wildlife for the two beds that felt "kinda
  // loud and overwhelming". Events are scheduled on the AudioContext timeline
  // (never setInterval / a repeating sample), so:
  //   - every chirp/hoot has randomised count, pitch, gap and stereo pan;
  //   - OfflineAudioContext's 6s loudness render measures the REAL sound, not
  //     a silent pad with timers that never fire;
  //   - every oscillator and gain goes onto `stops`, and a single re-arm timer
  //     (real-time contexts only) is cancelled by teardown via a stop entry.
  _wildlife(bus, stops, kind, horizon = 30) {
    const ctx = this.ctx
    const t0 = ctx.currentTime + 0.35
    let t = t0
    while (t < t0 + horizon) {
      if (kind === 'cricket') {
        // A burst of 2-4 chirps; each chirp is 3-5 short high sine pulses.
        const chirps = 2 + Math.floor(Math.random() * 3)
        const base = 4100 + Math.random() * 700
        const pan = (Math.random() - 0.5) * 1.2
        for (let c = 0; c < chirps; c++) {
          const ct = t + c * (0.09 + Math.random() * 0.05)
          const pulses = 3 + Math.floor(Math.random() * 3)
          const f = base * (0.97 + Math.random() * 0.06)
          let dest = bus
          if (ctx.createStereoPanner) {
            const pn = ctx.createStereoPanner()
            pn.pan.value = pan
            pn.connect(bus)
            dest = pn
            stops.push(pn)
          }
          const osc = ctx.createOscillator()
          osc.type = 'sine'
          osc.frequency.value = f
          const g = ctx.createGain()
          g.gain.setValueAtTime(0.0001, ct)
          const peak = 0.006 + Math.random() * 0.003
          for (let p = 0; p < pulses; p++) {
            const pt = ct + p * 0.014
            g.gain.linearRampToValueAtTime(peak, pt + 0.003)
            g.gain.linearRampToValueAtTime(0.0001, pt + 0.011)
          }
          osc.connect(g)
          g.connect(dest)
          osc.start(ct)
          osc.stop(ct + pulses * 0.014 + 0.02)
          stops.push(osc, g)
        }
        t += 0.7 + Math.random() * 2.1
      } else {
        // Owl: a 2- or 3-note soft hoot with a gentle downward glide,
        // 4-11s between calls so it never settles into a loop.
        const notes = Math.random() < 0.35 ? 3 : 2
        const base = 360 + Math.random() * 70
        const pan = (Math.random() - 0.5) * 0.9
        for (let n = 0; n < notes; n++) {
          const nt = t + n * (0.48 + Math.random() * 0.12)
          const dur = 0.34 + Math.random() * 0.12
          const f0 = base * (n === notes - 1 ? 0.92 : 1)
          let dest = bus
          if (ctx.createStereoPanner) {
            const pn = ctx.createStereoPanner()
            pn.pan.value = pan
            pn.connect(bus)
            dest = pn
            stops.push(pn)
          }
          const osc = ctx.createOscillator()
          osc.type = 'sine'
          osc.frequency.setValueAtTime(f0 * 1.04, nt)
          osc.frequency.exponentialRampToValueAtTime(f0 * 0.94, nt + dur)
          const g = ctx.createGain()
          g.gain.setValueAtTime(0.0001, nt)
          g.gain.linearRampToValueAtTime(0.03, nt + dur * 0.25)
          g.gain.setValueAtTime(0.03, nt + dur * 0.65)
          g.gain.linearRampToValueAtTime(0.0001, nt + dur)
          osc.connect(g)
          g.connect(dest)
          osc.start(nt)
          osc.stop(nt + dur + 0.02)
          stops.push(osc, g)
        }
        t += 4 + Math.random() * 7
      }
    }
    // OfflineAudioContext has no wall clock; re-arm only in a live context.
    if (typeof ctx.startRendering !== 'function') {
      const timer = setTimeout(() => this._wildlife(bus, stops, kind, horizon), (horizon - 6) * 1000)
      stops.push({ disconnect() { clearTimeout(timer) } })
    }
  }

  // One filter the whole bed passes through before its bus: a per-preset tone
  // stage, so a bed's top can be shaped in one place instead of inside every
  // layer. Pushed onto stops like the rest - a BiquadFilter has no stop(), so
  // teardown only disconnects it. Exposed as engine.presetTone for the test.
  _tone(bus, stops, { type = 'lowpass', freq, q = 0.707 }) {
    const f = this.ctx.createBiquadFilter()
    f.type = type
    f.frequency.value = freq
    f.Q.value = q
    f.connect(bus)
    stops.push(f)
    return f
  }

  // Sparse singing-bowl strikes on a slow, jittery interval.
  _bells(bus, stops, { root = 196, gain = 0.05, every = 9 }) {
    const ctx = this.ctx
    const strike = () => {
      const t = ctx.currentTime
      const f = root * (0.97 + Math.random() * 0.06)
      const g = ctx.createGain()
      g.gain.setValueAtTime(0.0001, t)
      g.gain.exponentialRampToValueAtTime(gain, t + 0.02)
      g.gain.exponentialRampToValueAtTime(0.0001, t + 5)
      for (const p of [{ m: 1, g: 1 }, { m: 2.756, g: 0.32 }, { m: 5.4, g: 0.1 }]) {
        const o = ctx.createOscillator()
        o.type = 'sine'
        o.frequency.value = f * p.m
        const og = ctx.createGain()
        og.gain.value = p.g
        o.connect(og)
        og.connect(g)
        o.start(t)
        o.stop(t + 5.2)
      }
      g.connect(bus)
      // Each strike's nodes are transient: disconnect them once the tail ends,
      // otherwise every 11s bell leaves a gain + 3 osc + 3 gains attached to
      // the bus forever.
      setTimeout(() => {
        try { g.disconnect() } catch {}
      }, 5400)
    }
    strike()
    const id = setInterval(strike, every * 1000)
    stops.push({ stop: () => clearInterval(id) })
  }

  // The seven beds. `b` is the preset bus (already connected to master).
  _builders() {
    return {
      // Reiki Drift — the default bed, so it is the first ambient sound anyone
      // hears. Rebuilt 2026-11-27 for "loud and overpowering... can we make it
      // different? calming, relaxing, nature sound or more meditative-ish".
      //
      // The complaint was TIMBRE and DENSITY, not the fader: PRESET_TRIM
      // level-matches all seven beds (test-audio-ambient holds them inside a
      // 1.15x band), so simply turning this builder down would be undone by the
      // trim on the next measurement. What made it overpowering was what it was
      // made of - five stacked voices (C3 G3 C4 E4 B4) under one gain, the top
      // two arriving as bright partials, plus an air layer as loud as the pad,
      // all sitting still. A dense chord at constant level reads as a wall.
      //
      // So: three voices instead of five, an open fifth/octave (C3-G3-C4) with
      // no upper third or seventh to brighten it, a darker lowpass, and the
      // swell slowed from a 5 s pulse to an ~8 s one so the bed ebbs rather
      // than sits (not slower than that: the loudness test renders a
      // 6 s window, and a swell much longer than the window is measured at one
      // arbitrary point in its cycle, which would skew the trim table). The
      // air layer drops in level, narrows and slows into a breeze -
      // nature-ish rather than a second midrange voice, and still present on a
      // phone speaker (which cannot reproduce the 130 Hz fundamental, so the
      // mid layer is load-bearing, not decoration).
      //
      // Tone stage (2026-12-20): the whole bed passes ONE filter before the
      // bus. It began as a 777 Hz low-pass ("add a 777 Hz low-pass to tame
      // it"); measured honestly that removed ~0.33 dB, because only 0.6% of
      // this bed's energy sits above 777 Hz. On 2026-12-21 the reader asked
      // for a notch at 777 Hz instead - a narrow cut at the presence region
      // rather than a ceiling over everything above it - so the stage is a
      // notch now, and the filter-type contract in test-audio-ambient pins
      // that choice rather than letting a later cleanup flip it back.
      //
      // The same report ("kind of rumbly and maybe overpowering") named the
      // other end, which no 777 Hz filter can reach: the probe measured the
      // 120 Hz band at 0.762 of this bed's whole level. The first attempt
      // here (2026-12-21) only rebalanced gains - pad down, air up - and the
      // probe showed it moved the share to 0.752: air noise at these gains
      // is ~2% of pad power, so shares are set by the pad notes themselves.
      // What actually de-rumbles is voicing, measured in two steps: adding
      // G4 (392 Hz) at equal gain only reached 0.725 (the 120 Hz bandpass
      // skirt passes 196/261 Hz substantially), so the root leaves the main
      // pad and carries its own quieter pad instead - C3 at 0.02 under a
      // 220 Hz low-pass, ~5 dB under the G3-C4-G4 pad at 0.036. The root is
      // still there on headphones; it no longer owns the bed. The pulse
      // throb eases (depth 0.32 -> 0.24) and the air layer rises slightly
      // (0.02 at 440 -> 0.024 at 480). One honest limit, recorded so nobody
      // re-litigates it: a sine pad's low-pass barely shapes sines, so the
      // de-rumble here is the voicing, not the filter number.
      //
      // The chord change moves the raw level too, but the rebuilt bed measures
      // 0.0714 against the rack's 0.0707 - within 1% of where the five-note
      // version sat - so PRESET_TRIM is unchanged rather than recomputed. The
      // band itself is re-proven on every run: test-audio-ambient renders all
      // seven through OfflineAudioContext and fails above 1.15x (1.012x here).
      // 2026-12-30, "i dont really like ambient sounds reiki and warm pad...
      // kinda loud and overwhelming ... make one cricket sounds and the other
      // real performant bird sounds, maybe an owl or killdeer ... no repetitive
      // sounds": Reiki becomes an owl-hoot soundscape over a much quieter pad,
      // Warm (below) becomes crickets. Both pads step back (~30%) so the
      // wildlife carries the bed instead of fighting a dense chord, and the
      // trim is re-measured against the rack after the change.
      reiki: (b, s) => {
        const tb = this._tone(b, s, { type: 'notch', freq: 777, q: 1 })
        this.presetTone = tb
        this._pad(tb, s, { notes: [130.81], gain: 0.016, filter: 220, breathe: 0.03, pulse: 0.12, pulseDepth: 0.24 })
        this._pad(tb, s, { notes: [196.0, 261.63, 392.0], gain: 0.026, filter: 300, breathe: 0.03, pulse: 0.12, pulseDepth: 0.24 })
        this._air(tb, s, { gain: 0.018, filter: 'bandpass', freq: 480, q: 0.55, lfo: 0.035, depth: 150 })
        this._wildlife(tb, s, 'owl')
      },
      // Ocean Hush — low pad under a slowly breathing band of surf noise, with
      // a slow tidal swell.
      //
      // The air layer was 0.075 (the loudest of the seven) bandpassed at
      // 500 Hz sweeping +/-260 Hz - which is precisely the band and the motion
      // a listener identifies as WIND, reported as "too much wind" (2026-11-29).
      // Surf is a wash, not a howl: the band moves up out of the low roar, the
      // sweep halves so it breathes instead of gusting, and the level drops so
      // the pad carries the body. Gains move against each other (air down, pad
      // up) rather than together, because PRESET_TRIM equalises the rack - an
      // overall level change would just be undone at the bus.
      ocean: (b, s) => {
        this._pad(b, s, { notes: [65.41, 98.0, 130.81], gain: 0.062, filter: 330, breathe: 0.045, pulse: 0.13, pulseDepth: 0.4 })
        this._air(b, s, { gain: 0.045, filter: 'bandpass', freq: 780, q: 0.6, lfo: 0.04, depth: 150 })
      },
      // Temple Bowl — near-silence under rare, resonant bowl strikes; the slow
      // pad pulse keeps a gentle heartbeat under the rare bells.
      temple: (b, s) => {
        this._pad(b, s, { notes: [65.41, 98.0], gain: 0.035, filter: 240, breathe: 0.03, pulse: 0.1, pulseDepth: 0.3 })
        this._air(b, s, { gain: 0.022, filter: 'bandpass', freq: 700, q: 0.6, lfo: 0.05, depth: 180 })
        this._bells(b, s, { root: 196, gain: 0.06, every: 11 })
      },
      // Night Rain — a soft band of rain over a low pulsing rumble. The hiss
      // used to start at 1400 Hz and sweep +/-400 Hz at 0.2 Hz, which is the
      // top of the bed and the only part a handset reproduces - reported as
      // "night rain is too high pitched" (2026-11-27). The noise underneath is
      // brown-ish (makeNoiseBuffer rolls off ~12 dB/octave), so a highpass up
      // there left only a thin, whistly tail of it. Starting the band at 760 Hz
      // and letting it drift more slowly keeps a rain-like shush with body
      // instead of a hiss.
      //
      // Still reported as "too loud or high pitched, just kind of a harsh
      // sound" (2026-11-29), and the reason is the filter TYPE: a highpass has
      // no upper edge, so 760 Hz was a shelf running all the way to Nyquist -
      // every remaining top octave of the brown noise came through as one thin
      // bright layer, and at 0.055 it was louder than the pad underneath it.
      // A bandpass keeps a shush but puts a ceiling on it (the band tops out
      // near 2.5 kHz and falls away above), the air drops below the pad, and
      // the pad gains the body back - so the bed gets quieter AND darker at
      // once, which is what "less harsh" means here. The overall level is
      // unchanged by design: PRESET_TRIM re-equalises the rack on the bus.
      rain: (b, s) => {
        this._pad(b, s, { notes: [55.0, 82.41], gain: 0.05, filter: 230, breathe: 0.04, pulse: 0.25, pulseDepth: 0.3 })
        this._air(b, s, { gain: 0.038, filter: 'bandpass', freq: 1300, q: 0.55, lfo: 0.06, depth: 200 })
      },
      // Forest Stillness — airy leaves and a distant mid pad, pulsing gently.
      //
      // 2026-12-20, pulled apart from Warming Pad: measured side by side, the
      // two were near-twins - a 4-band profile distance of 0.058 where
      // distinct beds sit at 0.19-0.24 (scripts/probe-bed-tone.mjs) - because
      // both are G-rooted pads at nearly the same pulse rate. Forest takes the
      // airy end of that pair: the body steps back a notch, the leaf layer
      // moves up in level and centre, widens (lower Q) and sweeps faster and
      // further, so it reads as movement rather than as a second chord.
      forest: (b, s) => {
        this._pad(b, s, { notes: [98.0, 146.83, 196.0], gain: 0.03, filter: 380, breathe: 0.05, pulse: 0.14, pulseDepth: 0.35 })
        this._air(b, s, { gain: 0.05, filter: 'bandpass', freq: 1150, q: 0.6, lfo: 0.11, depth: 400 })
      },
      // Deep Space — a very low, warm, wide drone with a slow deep pulse. The
      // old version had a 880/1174 Hz "shimmer" pad that read as tinny and
      // high-pitched; replaced with low-mid fifths and a darker lowpass so it
      // sits as a warm hum instead of a whistle. A gentle midrange air layer
      // keeps it present on a phone speaker.
      space: (b, s) => {
        this._pad(b, s, { notes: [55.0, 82.41, 110.0, 164.81], gain: 0.05, filter: 300, detune: 14, breathe: 0.03, pulse: 0.08, pulseDepth: 0.45 })
        this._air(b, s, { gain: 0.02, filter: 'bandpass', freq: 380, q: 0.5, lfo: 0.04, depth: 120 })
      },
      // Warming Pad — the close, heavy one. 2026-12-20, pulled apart from
      // Forest Stillness (see that bed's note for the measurement): this takes
      // the dark end. The top voice goes, so the chord sits at G2-B2-D3
      // instead of reaching up to G3; the pulse slows from 0.18 to 0.125 Hz
      // (8 s - the floor the 6 s loudness window allows, see the reiki note)
      // and runs deeper, so it swells like something large and near rather
      // than tapping along; the breath steadies. Note that a sine pad has no
      // harmonics, so its lowpass barely moves the sound - the darkness here
      // IS the voicing, not the filter.
      //
      // 2026-12-21, the reader's report: "warming pad doesnt really sound
      // like anything". The probe explains it exactly: at 0.951 of its level
      // in the 120 Hz band, this bed's audible content on a phone or laptop
      // speaker (which cannot reproduce 98-147 Hz) was the trace air layer
      // thinned to 0.012 on 2026-12-20 - the pull-apart removed the one part
      // of the bed a small speaker can play. The pad stays where it is (it
      // is the bed, on headphones); what a small speaker needs is the same
      // chord two octaves up, where it can actually reproduce it. So a quiet
      // sine partial pad carries the chord doubled twice (F4-Ab4-C5 after
      // the 2026-12-21 transpose),
      // breathing and pulsing with the main pad, and the air layer returns
      // at 0.04 centred 640 Hz. Two measured attempts, for the record:
      // restoring the air layer alone moved the probe's 700 Hz band share
      // 0.179 -> 0.181 (band-passed noise at these gains is ~2% of pad
      // power), and partials one octave up (196-294 Hz) worked audibly but
      // pulled this bed's coarse profile onto Forest's (distance 0.184 ->
      // 0.096, under the 0.12 contract) because both beds then live in the
      // 300 Hz band. Two octaves up puts Warm's audible surface in the
      // 700 Hz band instead, where Forest's leaves are not - audibility and
      // distance stop being the same knob. Partials, not noise, are the
      // audible surface; their placement is the separation.
      // The loudness rack only ever measured total RMS, which counts the
      // inaudible sub at full value - test-audio-ambient now also pins this
      // bed's band shares so the next "thinning" cannot re-silence it. The
      // partials add ~6% raw level, so the trim steps 0.92 -> 0.86 to land
      // back on the rack (re-proven by the band test every run).
      //
      // 2026-12-21, "lets lower pitch of warming pad": the whole chord is
      // transposed down two semitones (x 0.8909) - G2-Bb2-D3 -> F2-Ab2-C3
      // and its doubled partials with it. Low enough to read as a drop,
      // still above the 49 Hz that would vanish on a phone speaker. The
      // air layer is noise (no pitch) and stays at 640 Hz, so the audible
      // surface does not go dark with the chord.
      // 2026-12-30: crickets instead of a dense chord. The two pads step back
      // (0.042/0.024 -> 0.03/0.016) and the air thins (0.04 -> 0.028) so
      // irregular chirps are the surface the listener hears.
      warm: (b, s) => {
        this._pad(b, s, { notes: [87.31, 103.83, 130.81], gain: 0.03, filter: 460, breathe: 0.04, pulse: 0.125, pulseDepth: 0.45 })
        this._pad(b, s, { notes: [349.23, 415.3, 523.25], gain: 0.016, filter: 1400, breathe: 0.04, pulse: 0.125, pulseDepth: 0.45 })
        this._air(b, s, { gain: 0.028, filter: 'bandpass', freq: 640, q: 0.7, lfo: 0.05, depth: 150 })
        this._wildlife(b, s, 'cricket')
      }
    }
  }

  // Tear down the current preset's nodes (switching or stopping). Fades the old
  // bus all the way to zero over `XFADE`, then stops every source AND
  // disconnects the bus itself, so repeated switching can't leave a stack of
  // live GainNodes summing into master.
  _teardownPreset() {
    const bus = this.presetBus
    const stops = this.presetStops || []
    this.presetStops = []
    this.presetBus = null
    this.presetTone = null
    if (!this.ctx) return
    const t = this.ctx.currentTime
    if (bus) {
      note('teardown')
      // Fade to silence first, so the source cut below happens at zero rather
      // than mid-waveform.
      //
      // setTargetAtTime, not cancelScheduledValues + setValueAtTime(g.value) +
      // linearRamp. AudioParam.value during active automation is not reliably
      // the instantaneous value across engines, so a ramp resumed from that
      // reading can start at the wrong point and jump - which is the click
      // _rampMaster's comment describes, and rapid bed switching walked
      // straight into it here. This starts from wherever the parameter actually
      // is; with a time constant of XFADE/6 the residual when the sources stop
      // is under 1% of the gap, which is inaudible.
      const g = bus.gain
      g.cancelScheduledValues(t)
      g.setTargetAtTime(0.0001, t, XFADE / 6)
    }
    setTimeout(() => {
      for (const n of stops) {
        try { n.stop ? n.stop() : null } catch {}
        try { n.disconnect && n.disconnect() } catch {}
      }
      // The bus is a live node wired to master until it is disconnected.
      try { bus && bus.disconnect() } catch {}
    }, XFADE * 1000 + 60)
  }

  buildPreset(id) {
    if (!this.ctx) return
    // A pending stop-teardown is void the moment a (re)build lands: this new
    // bus is the bed coming back (start, or a bed picked from a panel), not the
    // one stop scheduled for release.
    clearTimeout(this._stopTimer)
    this._stopTimer = null
    this._teardownPreset()
    const builders = this._builders()
    const build = builders[id] || builders.reiki
    const ctx = this.ctx
    const bus = ctx.createGain()
    // Ramp the new bed in so switching is a crossfade, not a level step.
    // The ramp target is the bed's measured loudness trim (PRESET_TRIM), not
    // unity - the trim IS the level of the bed, applied at the one point all
    // seven pass through.
    const t = ctx.currentTime
    bus.gain.setValueAtTime(0.0001, t)
    bus.gain.linearRampToValueAtTime(PRESET_TRIM[id] ?? 1, t + XFADE)
    bus.connect(this.master)
    this.presetBus = bus
    this.presetStops = []
    // Cleared before the build: only the reiki builder installs a tone stage,
    // and a stale node from the previous bed must not read as the new one's.
    this.presetTone = null
    build(bus, this.presetStops)
    this.presetId = id
    note(`preset ${id}`)
  }

  // Switch the ambient bed with a crossfade. Safe before the context exists.
  setPreset(id) {
    const next = AMBIENT_PRESETS.includes(id) ? id : 'reiki'
    if (!this.ctx) {
      this.presetId = next
      return
    }
    if (next === this.presetId) return
    this.buildPreset(next)
  }

  // Moving the bed up is a slow swell so a prayer arrives gently; moving it down
  // is fast, because waiting several seconds for silence after pressing stop
  // reads as the app being stuck rather than as a fade. That split belongs to
  // LEVEL changes only: `fast` is how the volume path opts out of the swell.
  // The voice tracks its volume in ~0.03 s either way, so a fader-driven bed
  // rise at the arrival constant left voice and bed at visibly different
  // levels for seconds after every upward drag - the reported "vertical fader
  // disproportionately affects voice and ambient". Direction must not decide
  // it either: on the volume path both directions use the short constant, and
  // test-audio-ambient pins both contracts (arrival stays gentle, a fader move
  // stays fast) by recording the time constants actually scheduled.
  //
  // Both directions use setTargetAtTime. The previous fall did
  // cancelScheduledValues + setValueAtTime(gain.value) + linearRamp, which was
  // fast but risked an audible click: AudioParam.value during an active
  // automation is not reliably the instantaneous value across engines, so the
  // ramp could resume from the wrong point and jump. A short exponential
  // constant has no such discontinuity - it starts from wherever the parameter
  // actually is - and ~63% of the gap is gone in 70 ms.
  _rampMaster(target, { fast = false } = {}) {
    if (!this.master || !this.ctx) return
    const rising = target > this.master.gain.value
    // Skip when we are already heading to (or sitting at) this exact target.
    //
    // Re-issuing setTargetAtTime with the SAME value is not a no-op: it restarts
    // the exponential from wherever the parameter currently is, so a stream of
    // identical calls (any re-render that re-applies the level) makes the gain
    // visibly and audibly step toward the target instead of settling. That is
    // the clicking heard while scrolling the settings sheet mid-prayer.
    //
    // Compared against the value we last SCHEDULED, not the live parameter: the
    // live reading is exactly what is mid-ramp and would defeat the check.
    if (this._lastRampTarget === target) return
    this._lastRampTarget = target
    const tau = fast ? 0.07 : rising ? 0.8 : 0.07
    this.master.gain.setTargetAtTime(target, this.ctx.currentTime, tau)
    // Only ever reached when a ramp really was scheduled, so the log shows the
    // moves that happened rather than every re-render that asked for one.
    note(`ramp ${target.toFixed(2)}${fast ? ' fast' : ''}`)
  }

  // `opts.fast` marks the volume path (see _rampMaster): the level itself may
  // not change here, but what a USER fader schedules must never wear the
  // arrival swell.
  setLevel(level, opts) {
    this.level = Math.max(0, Math.min(1, level))
    if (this.master && this.ctx) {
      const user = useStore.getState().ambienceLevel
      // Scales from TRUE SILENCE at 0. The previous forms were
      // `(1.0 + user * 6.5) * level` and then `(0.2 + 0.8 * user) * level`,
      // both of which floored the bed: dragging the slider to 0 left it audible,
      // which reads as the slider being broken. bedTarget() has no floor.
      const target = bedTarget({
        level: this.level,
        ambienceLevel: user,
        gate: this.gate
      })
      this._rampMaster(target, opts)
    }
  }

  // The room mute, as the bed sees it: 1 = play at the ambience slider's level,
  // 0 = silent. This is the only thing the voice engine's state does to the bed.
  //
  // It used to take the prayer-voice volume, which coupled the two: ambient at
  // 100% + prayer voice at 0% was completely silent, and the ambience slider
  // could not bring it back (it only re-ran setLevel with the same zero
  // factor). Re-applies the current level so the change is heard immediately -
  // FAST, in both directions, since mute has to feel instant.
  setVolume(volume) {
    const prev = this.gate
    this.gate = Math.max(0, Math.min(1, volume))
    // Only on a real change: this is re-applied from the store often enough
    // that logging every call would push the interesting events out of the ring.
    if (this.gate !== prev) note(`gate ${this.gate}`)
    this.setLevel(this.level, { fast: true })
    // Keep the chant/bell bus in step with the true mute.
    if (this.chanBus && this.ctx) {
      this.chanBus.gain.setTargetAtTime(this.gate, this.ctx.currentTime, 0.05)
    }
  }

  // A soft, low "ohm" — a vocal-like swell used as a chant cadence when the
  // device has no speech voice.
  hum(intensity = 0.3) {
    if (!this.ctx || !this.master) return
    const ctx = this.ctx
    const t = ctx.currentTime
    const out = ctx.createGain()
    out.gain.value = 0
    out.gain.setTargetAtTime(intensity, t, 0.15)
    out.gain.setTargetAtTime(0.0001, t + 2.0, 0.6)

    const lp = ctx.createBiquadFilter()
    lp.type = 'lowpass'
    lp.frequency.value = 700

    const tones = [
      { f: 130.8, g: 0.7 },
      { f: 196.0, g: 0.35 },
      { f: 261.6, g: 0.16 }
    ]
    tones.forEach(({ f, g }, k) => {
      const o = ctx.createOscillator()
      o.type = k === 0 ? 'sine' : 'triangle'
      o.frequency.setValueAtTime(f, t)
      o.frequency.linearRampToValueAtTime(f * 1.02, t + 1.5)
      const og = ctx.createGain()
      og.gain.value = g
      o.connect(og)
      og.connect(lp)
      o.start(t)
      o.stop(t + 2.2)
    })
    lp.connect(out)
    out.connect(this.chanBus || this.master)
    // Disconnect the one-shot chant/ohm tail once it's done. The oscillators
    // become collectable after stop(), but these gain/filter nodes stay wired
    // into the bus otherwise — and hum() fires once per phrase, so a long
    // chant leaked ~8 nodes per phrase (~4,800 over an hour).
    setTimeout(() => {
      try { out.disconnect() } catch {}
    }, 3000)
  }

  ring(intensity = 1) {
    if (!this.ctx || !this.master) return
    // The bell is part of the room, not of the recitation: it follows the
    // Ambient sound volume slider so a first-visit welcome bell never blasts at
    // 100% while the user has the bed at (say) 5%. The voice fader used to
    // scale it, which meant turning the voice off also silenced the bowl.
    const level = useStore.getState().ambienceLevel
    const ambience = Math.max(0, Math.min(1, Number(level) || 0))
    const ctx = this.ctx
    const t = ctx.currentTime
    const g = ctx.createGain()
    const f = 220 + Math.random() * 40
    const partials = [
      { f, gain: 0.5, dur: 6 },
      { f: f * 2.756, gain: 0.12, dur: 3.5 },
      { f: f * 4.05, gain: 0.05, dur: 2.2 }
    ]
    const out = ctx.createGain()
    out.gain.value = 0.22 * intensity * ambience
    partials.forEach(({ f: pf, gain, dur }) => {
      const o = ctx.createOscillator()
      o.type = 'sine'
      o.frequency.value = pf
      const og = ctx.createGain()
      og.gain.setValueAtTime(0.0001, t)
      og.gain.exponentialRampToValueAtTime(gain, t + 0.02)
      og.gain.exponentialRampToValueAtTime(0.0001, t + dur)
      o.connect(og)
      og.connect(out)
      o.start(t)
      o.stop(t + dur + 0.1)
    })
    out.connect(this.chanBus || this.master)
    // Disconnect the bell's output once its longest partial has rung out —
    // otherwise every ring()/hum() left its gain node permanently wired to the
    // bus (ring() fires per prayer start and per loop cycle).
    setTimeout(() => {
      try { out.disconnect() } catch {}
    }, 7000)
  }

  async start() {
    await this.ensure()
    if (!this.ctx || this.running) return
    this.running = true
    note('start')
    this.startedAt = this.ctx.currentTime
    // Build the ambient bed the user selected (default: Reiki Drift).
    const chosen = useStore.getState().ambientPreset || 'reiki'
    this.buildPreset(AMBIENT_PRESETS.includes(chosen) ? chosen : 'reiki')
    // Re-apply the room mute to the bed. Nothing called setVolume at boot, so a
    // muted app would otherwise play the bed at full; but the old fix forced 1,
    // which meant the bed ignored the mute until something else happened to
    // call applyVolumes(). The bed's own loudness is ambienceLevel, read in
    // setLevel(), so there is no voice level to apply here any more.
    const s = useStore.getState()
    this.setVolume(s.muted ? 0 : 1)
    this.setLevel(this.level)
    // No bell here. start() already ended with one, and the only caller rang
    // its own a moment later, so every prayer began with two bowls struck
    // together - two detuned partial stacks at once, which is both an audible
    // clash and a pile of amplitude summed straight into the chanBus. The call
    // site decides whether starting a prayer should chime.
  }

  stop() {
    const was = this.running
    this.running = false
    // Only a real transition: stop() is called from several unmount paths and
    // logging the repeats would bury the ones that moved the bed.
    if (was) note('stop')
    if (this.master && this.ctx) {
      // Fast linear fade, not the old 0.5s exponential: pressing stop should
      // feel instant, and an exponential tail lingers audibly.
      this._rampMaster(0.0001)
    }
    // Muted is not stopped. The fade above only moves a gain - the oscillators,
    // LFOs, noise loop and (for Temple) its interval kept running at zero from
    // the first prayer onward, forever, on every screen: the silent CPU/memory
    // cost behind "long sessions get staticy/laggy" that no volume move can
    // release. Tear the preset down once the fade is inaudible, using the same
    // teardown preset switching already uses, so an actual stop releases the
    // graph and the next start() rebuilds it from the store's choice. The
    // limiter/master stay (the prayer voice routes through them), and a rebuild
    // inside the window cancels this outright.
    clearTimeout(this._stopTimer)
    if (!this.ctx) return
    this._stopTimer = setTimeout(() => {
      this._stopTimer = null
      if (this.running) return
      this._teardownPreset()
    }, 900)
  }
}

export const ambient = new AmbientEngine()
if (TEST_HOOKS && typeof window !== 'undefined') window.__ambient = ambient
