// Speaks prayers phrase-by-phrase so the UI can highlight exactly the phrase
// being voiced right now. One utterance per phrase = reliable phrase sync.
//
// Hardened for the real world:
//  - waits for voices to load (Chrome returns them asynchronously)
//  - falls back to the transliteration with an English voice when the prayer's
//    language has no installed voice, so mantras are always audible
//  - the highlight moves as each phrase finishes (the onend chain) and re-syncs
//    to the voice via onstart; a per-phrase stall guard keeps things moving if
//    the engine ever drops or freezes an utterance, and a broken engine that
//    errors on several phrases in a row hands off to a timed chant.

import { ambient } from './ambience.js'
import { TEST_HOOKS } from '../shared/testHooks.js'
import { isWebKitEngine } from '../shared/deviceTier.js'
import { stretchChunked } from './stretch.js'
import { useStore } from '../store.js'

// A bounded timeline of what the voice engine did, read by the ?diag=1 panel
// and by nothing else.
//
// The report it was built for is "I had to stop the non-playing prayer to get
// the voice to work" - a state description of an event sequence. A snapshot
// taken later cannot say whether the phrase took the decoded-buffer route or
// the element, whether the context was suspended at that moment, whether
// play() was refused (Safari's autoplay policy, which is exactly "restart it
// and it works" because the restart carries a fresh gesture), or whether the
// line was advanced by its own safety net in silence rather than by an onended
// that never came. Those are the four ways a prayer can look alive and be
// silent, so those are what get recorded, with wall-clock stamps.
//
// Read-only: nothing in the engine reads it back, `note` cannot throw, and the
// ring is capped so an hour of prayer cannot grow it. Not a window handle -
// the panel imports it the way it imports the engines.
export const speechLog = []
const LOG_MAX = 48
function note(what) {
  try {
    speechLog.push({ t: Date.now(), what })
    if (speechLog.length > LOG_MAX) speechLog.shift()
  } catch {}
}

function xhrGet(url) {
  return new Promise((res, rej) => {
    const req = new XMLHttpRequest()
    req.open('GET', url, true)
    try { req.responseType = 'arraybuffer' } catch {}
    req.onload = () => res(req)
    req.onerror = () => rej(req)
    req.send()
  })
}

function xhrGetText(url) {
  return new Promise((res, rej) => {
    const req = new XMLHttpRequest()
    req.open('GET', url, true)
    req.responseType = 'text'
    req.onload = () => res(req)
    req.onerror = () => rej(req)
    req.send()
  })
}

// Sentinel "voice" in the settings picker meaning: no spoken voice, chant only.
export const CHANT_VOICE = '__chant__'
// The voice sits in a small hall. Raised from 0.20 to 0.24 - a fifth more wet -
// so the prayer is heard in a room rather than pressed against the ear. The
// voice still goes through the shared limiter with the ambient bed, so this
// costs headroom rather than clipping. Then +20% (0.288) on request: the tail
// was judged a touch too shy against a full bed. It is also the ONLY wet level,
// and since the convolver is now fed post-fader it scales with the voice fader
// (voice 0 => tail 0, no recitation over the room).
const REVERB_WET_GAIN = 0.288

// Flatten sacred transliterations into something a fallback English voice can
// read sensibly: strip diacritics, map the special consonants used in these
// texts, and drop glottal marks — far closer to the real sound than the raw
// diacritic-heavy text.
function phoneticForSpeech(text) {
  if (!text) return text
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/á¸/g, 'd')
    .replace(/á¹­/g, 't')
    .replace(/á¹£/g, 's')
    .replace(/á¸¥/g, 'h')
    .replace(/Ä¡/g, 'g')
    .replace(/á¹›/g, 'r')
    .replace(/á¹…/g, 'ng')
    .replace(/Ã±/g, 'ny')
    .replace(/á¹/g, 'm')
    .replace(/á¹ƒ/g, 'm')
    .replace(/[Ê¼Ê¿Ê”']/g, '')
    .replace(/\s+/g, ' ')
}

// The user can hear what a real voice will sound like, quietly.
const SAMPLE_TEXT = 'May peace be with you.'

class SpeechEngine {
  constructor() {
    this.synth = window.speechSynthesis
    this.job = null
    // Android background-audio bracket (see _fgs): whether the media
    // foreground service is currently running, and the cached native face.
    this._fgsOn = false
    this._fgsPlugin = null
    this.kicker = null
    this.voices = []
    this.primed = false
    this.lastCancel = 0
    this.voiceDead = false
    // The deployed worker exposes no /api/tts proxy (static audio + browser
    // voices cover every prayer), so keep the cloud path off to avoid probing a
    // URL that 404s on every load.
    this.cloud = false
    // Whether probeCloud has actually run. `this.cloud` alone cannot say: it is
    // false both before we have asked and after the answer was no, and those
    // two need different treatment - the first is "unknown", the second is
    // "do not ask again". Confusing them is what let a prayer with no recording
    // keep calling a proxy the deploy does not expose.
    this.cloudProbed = false
    this.cloudCache = new Map()
    this.cloudAudio = null
    // The pending fade-then-pause on the shared element, and the watchdog's
    // consecutive stalled observations (one stale read is not evidence).
    this._elSilence = null
    this._stallHits = 0
    this.reverbWetGain = REVERB_WET_GAIN
    // Decoded copies of each recorded phrase (Web Audio route) so a WebView
    // whose <audio> element stalls at 0:00 can still speak. Loaded on demand.
    this._bufferByUrl = new Map()
    // Stretched copies keyed (url, rate), for the WebKit buffer route (see
    // _stretchedFor). Deliberately tiny: each entry is a full phrase of
    // float32, and a speed change mid-prayer simply re-stretches the line it
    // needs rather than keeping every rate anyone has ever touched alive.
    this._stretchCache = new Map()
    this.cloudSource = null
    this.cloudGain = null
    this.cloudNodes = []

    if (this.synth) {
      this.refreshVoices()
      if (window.speechSynthesis.addEventListener) {
        window.speechSynthesis.addEventListener('voiceschanged', () =>
          this.refreshVoices()
        )
      }
    }
    // Switching views INSIDE the app (prayer -> Home -> Earth) never pauses.
    // Hiding the app itself does - playback.js's hidden-pause takes the pause
    // button's own path so a minimized app never talks over another video
    // (Oct 20). If the machine sleeps anyway and the audio engine dies
    // silently, the kicker watchdog revives it with a fresh phrase the moment
    // the tab is visible again (see primeKicker).
  }

  // Ask the server whether the Google TTS proxy is available (once).
  async probeCloud() {
    this.cloudProbed = true
    try {
      const res = await xhrGetText('/api/tts?text=hi&lang=en')
      this.cloud = res.status === 200
    } catch {
      this.cloud = false
    }
    if (!this.cloud) {
      try {
        this.synth.cancel()
      } catch {}
    }
  }

  cloudText(phrase, lang) {
    return phrase.t || ''
  }

  // Load the static audio manifest once; caches the promise so it's fetched a
  // single time for the whole session.
  loadAudioManifest() {
    if (this._manifestPromise) return this._manifestPromise
    this._manifestPromise = xhrGetText('/audio/manifest.json')
      .then((r) => r.status === 200 ? JSON.parse(r.responseText) : null)
      .then((m) => {
        this._manifestData = m
        return m
      })
      .catch(() => null)
    return this._manifestPromise
  }

  // Whether this prayer has pre-rendered audio. While the manifest is still
  // loading, assume it might, so speakCloud gets a chance to use it.
  hasStaticFor(job) {
    const m = this._manifestData
    if (!m) return true
    const p = m.prayers && m.prayers[job.prayerId]
    return !!(p && p.voices && p.voices.length)
  }

  // A gentle, warm space for the spoken prayer — a soft hall tail with a
  // slight warmth curve and a whisper of echo. Subtle by design: the voice
  // stays clear and front, the room just softens the edges.
  buildReverb(ctx) {
    try {
      const seconds = 0.5
      const len = Math.floor(ctx.sampleRate * seconds)
      const ir = ctx.createBuffer(2, len, ctx.sampleRate)
      for (let ch = 0; ch < 2; ch++) {
        const data = ir.getChannelData(ch)
        for (let i = 0; i < len; i++) {
          data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 4)
        }
      }
      const convolver = ctx.createConvolver()
      convolver.buffer = ir
      this._revConvolver = convolver
      // The convolverâ†’wetâ†’destination tail is built ONCE and reused. Per-phrase
      // we only connect a source into the convolver. (Previously each phrase
      // created its own wet node and connected the shared convolver to it;
      // disconnecting a wet node removes its *outputs* but not the
      // convolverâ†’wet edge, so those nodes leaked onto the convolver forever.)
      const wet = ctx.createGain()
      wet.gain.value = this.reverbWetGain
      // Route through the shared limiter (ambience.limiter) rather than
      // ctx.destination so the voice + loud bed + chant can't sum past 1.0 and
      // crackle. Falls back to destination if the limiter isn't built yet.
      const out = this._outNode(ctx)
      try { convolver.connect(wet); wet.connect(out) } catch {}
      this._revWet = wet
    } catch {}
  }

  // Fully release the current phrase's audio from the graph and pause it, so
  // nothing keeps playing after advance, stop, or finish.
  teardownReverb() {
    if (this._revSource) {
      try {
        this._revSource.disconnect()
      } catch {}
      this._revSource = null
    }
    if (this._revAudio) {
      try {
        this._revAudio.pause()
      } catch {}
      this._revAudio = null
    }
  }

  async staticAudioUrl(job, i) {
    try {
      const m = await this.loadAudioManifest()
      const p = m && m.prayers ? m.prayers[job.prayerId] : null
      if (!p || !p.voices || !p.voices.length) return null
      const prefs = useStore.getState().prayerVoices || {}
      const chosen = prefs[job.prayerId]
      const voice = p.voices.indexOf(chosen) >= 0 ? chosen : p.voices[0]
      return `/audio/${job.prayerId}/${i}-${voice}.mp3`
    } catch {
      return null
    }
  }

  // Fetch + decode a recorded phrase once, cached for repeats (mantras say the
  // same line many times). Returns null if the graph or the decode is missing.
  //
  // The cache is deliberately small. decodeAudioData returns float32 samples:
  // a 10-second line at 44.1 kHz is ~1.7 MB, so the old 128-entry cap was up to
  // ~200 MB of live audio for one long prayer - on a phone that is the memory
  // pressure that makes the AudioContext start dropping buffers, heard as the
  // bed clicking under load. A handful of entries covers what playback actually
  // re-enters (a looping mantra, the next line prefetched ahead of time); the
  // rest is a decode we can afford to do again.
  async _bufferFor(url) {
    const cached = this._bufferByUrl.get(url)
    // The map holds the in-flight request, not just the finished one. The
    // prefetch in speakCloud() starts loading the next line while this one is
    // still speaking; with a finished-only cache a line that arrives before the
    // prefetch lands fires a second request for the same file. A failed load is
    // evicted, so a transient error is retried instead of poisoning the entry.
    if (cached) return await cached
    const ctx = ambient.ctx
    if (!ctx) {
      note('decode skipped: no context')
      return null
    }
    if (this._bufferByUrl.size >= 8) {
      const oldest = this._bufferByUrl.keys().next().value
      this._bufferByUrl.delete(oldest)
    }
    const load = (async () => {
      try {
        const r = await xhrGet(url)
        if (r.status !== 200) return null
        let data = r.response
        if (typeof data === 'string') data = new TextEncoder().encode(data).buffer
        const buf = await ctx.decodeAudioData(data)
        this._bufferByUrl.set(url, buf)
        return buf
      } catch {
        // A fetch or decode that failed: the line falls back to the element
        // route (or to silence if that one is refused too), and the readout
        // needs to be able to say which it was.
        note('decode failed')
        this._bufferByUrl.delete(url)
        return null
      }
    })()
    this._bufferByUrl.set(url, load)
    return await load
  }

  // A pitch-preserved copy of a decoded phrase at `rate`, for engines whose
  // buffer route would otherwise resample (chipmunk at 1.5x). WSOLA runs in
  // stretch.js; this wraps it in an AudioContext buffer plus a small cache.
  //
  // Returns null whenever stretching is not available or failed (no context,
  // DSP error), and the caller then plays the ORIGINAL at src.playbackRate -
  // the pre-stretcher behavior, pitch shift and all. An audible line at the
  // wrong pitch beats a missing line: the stretch is an improvement, never a
  // dependency. In-flight promises live in the cache, so a line warming in the
  // prefetch and the line being asked for share one run.
  async _stretchedFor(url, buffer, rate) {
    if (!buffer || Math.abs(rate - 1) < 0.01) return null
    const ctx = ambient.ctx
    if (!ctx) return null
    const key = `${url}|${rate.toFixed(3)}`
    const hit = this._stretchCache.get(key)
    if (hit) return await hit
    const load = (async () => {
      try {
        const channels = []
        for (let c = 0; c < buffer.numberOfChannels; c++) channels.push(buffer.getChannelData(c))
        const out = await stretchChunked(channels, buffer.sampleRate, rate)
        const stretched = ctx.createBuffer(out.length, out[0].length, buffer.sampleRate)
        for (let c = 0; c < out.length; c++) stretched.getChannelData(c).set(out[c])
        if (this._stretchCache.size >= 4) {
          const oldest = this._stretchCache.keys().next().value
          this._stretchCache.delete(oldest)
        }
        note(`stretched ${rate}x`)
        return stretched
      } catch {
        // Fall back to playbackRate on the original (see caller), and forget
        // the failed entry so a later line can try again - a transient failure
        // must not poison this rate forever (same rule as _bufferFor).
        note('stretch failed')
        if (this._stretchCache.get(key) === load) this._stretchCache.delete(key)
        return null
      }
    })()
    this._stretchCache.set(key, load)
    return await load
  }

  // The recorded voice's own output stage: the ambience engine's voiceBus
  // (straight to the WaveShaper ceiling) when available. It must NOT use the
  // bed's limiter - an 18:1 compressor there made turning up the ambient bed
  // duck the prayer voice (2026-12-31 report). The ceiling still guarantees
  // bed + voice cannot clip.
  _outNode(ctx) {
    return ambient.voiceBus || ambient.ceiling || ambient.limiter || ctx.destination
  }

  // Hands a decoded phrase to the shared WebAudio graph with the same gentle
  // warmth the old element reverb used: a soft low-pass plus the hall tail.
  voiceConnect(src, gain) {
    const ctx = src.context
    if (!ctx || ctx.state !== 'running') return
    try {
      const lowpass = ctx.createBiquadFilter()
      lowpass.type = 'lowpass'
      lowpass.frequency.value = 2600
      lowpass.Q.value = 0.2
      src.connect(gain)
      gain.connect(lowpass)
      lowpass.connect(this._outNode(ctx))
      // Reverb tail is persistent (see buildReverb): just feed this phrase's
      // POST-FADER gain into the shared convolver. It used to hang off `src`
      // (pre-fader), so the tail was sent the phrase's full level no matter
      // where the voice fader sat - prayer voice at 0 with the room full, and
      // the wet tail still recited over the bed. Sending post-fader makes the
      // tail follow the same level as the dry voice, and the fade-in envelope
      // shapes it too (no reverb burst at phrase start). Teardown only needs to
      // disconnect the gain (in cloudNodes), so no per-phrase node leaks.
      if (this._revConvolver) {
        try { gain.connect(this._revConvolver) } catch {}
      }
      this.cloudNodes.push(gain, lowpass)
    } catch {}
  }

  // Stop the currently-speaking decoded phrase so a new phrase (or a stop/pause)
  // can never overlap it audibly.
  //
  // It fades first. A recorded phrase cut at full amplitude starts and ends
  // mid-waveform, and that discontinuity is a click - on pause, on stop, on a
  // voice change, on a loop toggle, and on every watchdog restart, which is
  // where a busy main thread turns into audible crackle. The fade reaches
  // under 1% inside 60 ms, so the next phrase barely overlaps it at all.
  //
  // The nodes are torn down in the same timer rather than immediately:
  // disconnecting the gain here would cut the fade we just scheduled, and the
  // next phrase replaces this.cloudGain/cloudNodes before the timer runs, so
  // the old ones are held locally.
  stopCloudSource() {
    const src = this.cloudSource
    const gain = this.cloudGain
    const nodes = this.cloudNodes || []
    this.cloudSource = null
    this.cloudNodes = []
    this.cloudGain = null
    // The element's volume ramp owns _volTimer/_volDone and is ended only by
    // finishing it or by a newer ramp superseding it (which resolves the
    // promise first). Clearing the timer here killed a running cut's last
    // tick without settling it, and the next phrase's await
    // _silenceElement() then waited forever on a fade that could no longer
    // finish - stop mid-phrase, press play, no recording ever started.

    if (src) {
      try {
        src.onended = null
        let t = 0
        try {
          t = src.context.currentTime
        } catch {}
        try {
          if (gain && gain.gain) gain.gain.setTargetAtTime(0.0001, t, 0.012)
        } catch {}
        try {
          src.stop(t + 0.06)
        } catch {}
        setTimeout(() => {
          try {
            src.disconnect()
          } catch {}
          for (const n of nodes) {
            try {
              n.disconnect()
            } catch {}
          }
        }, 260)
      } catch {}
    } else {
      for (const n of nodes) {
        try {
          n.disconnect()
        } catch {}
      }
    }

    // Fade to silence, then pause. A plain pause at full amplitude cuts the
    // waveform mid-sample - a step to digital silence, one click per cut -
    // and on the phone every boundary, supersede, pause and watchdog restart
    // lands here. One pending cut per element: a second caller joins the
    // fade already running instead of racing it.
    if (this.cloudAudio) {
      this._cutElement()
    }
  }

  // The pending cut, for a caller about to reuse the element.
  _silenceElement() {
    return this._elSilence || Promise.resolve()
  }

  _cutElement(ms = 35) {
    const el = this.cloudAudio
    if (!el) return Promise.resolve()
    if (this._elSilence) return this._elSilence
    let audible = false
    try {
      // Under the graph the element sits at 1 for its whole life, so the
      // audibility of the phrase is the gain's target, not el.volume.
      audible = !el.paused && !el.ended &&
        (this._elGain ? this._elTarget > 0.002 : el.volume > 0.002)
    } catch {}
    if (!audible) {
      // Already silent (a phrase that really ended, or never started): the
      // pause is a no-op and there is no step to hide.
      try { el.pause() } catch {}
      return Promise.resolve()
    }
    if (this._elGain) {
      // Audio-thread fade: continuous under any main-thread load, where the
      // stepped el.volume writes bunched into audible jumps on the phone.
      try {
        this._elGain.gain.setTargetAtTime(0.0001, this._elGain.context.currentTime, 0.012)
      } catch {}
      this._elTarget = 0.0001
      let self
      self = new Promise((resolve) => {
        setTimeout(() => {
          if (this._elSilence === self) this._elSilence = null
          try { el.pause() } catch {}
          resolve()
        }, Math.max(ms, 60))
      })
      this._elSilence = self
      return self
    }
    this._elSilence = this._rampElementVolume(el, 0.001, ms).then(() => {
      try { el.pause() } catch {}
      this._elSilence = null
    })
    return this._elSilence
  }

  // One shared, hidden <audio> element attached to the document. Attached media
  // owns the platform's audio track — an orphan element cannot — which is what
  // hardened WebViews need to actually produce sound.
  _elementEl() {
    if (this._el) return this._el
    let el = document.getElementById('__speechAudio')
    if (!el) {
      el = new Audio()
      el.id = '__speechAudio'
      el.style.display = 'none'
      el.preload = 'auto'
      document.body.appendChild(el)
    }
    this._el = el
    return el
  }

  // Wire the shared <audio> element into the WebAudio graph, once per context.
  //
  // On native the element plays every phrase, and its fades were writes to
  // el.volume on a 15ms timer: four big steps per fade-in, and under a busy
  // main thread fewer and larger ones - the intermittent static/clicky sound
  // reported on the phone. A MediaElementAudioSourceNode hands the same audio
  // to the audio thread, so both fades become the continuous ramps the decoded
  // path already uses, and the phrase joins the shared limiter it used to
  // bypass. Returns null whenever the graph cannot take it - no context, a
  // suspended one (the element still sounds without the graph, so a fallback
  // phrase must stay on the hardware route), or an element already bound to a
  // dead context - and every caller then falls back to the stepped ramp.
  _phraseOut() {
    const el = this._elementEl()
    const ctx = ambient.ctx
    if (!ctx || ctx.state !== 'running') return null
    try {
      if (
        this._elSource && this._elSource.context === ctx &&
        this._elGain && this._elGain.context === ctx
      ) {
        return this._elGain
      }
      // End a fallback-era volume ramp the same way a superseding ramp would,
      // so no stale timer keeps writing el.volume under the graph.
      if (this._volTimer) {
        clearTimeout(this._volTimer)
        this._volTimer = null
      }
      if (this._volDone) {
        const done = this._volDone
        this._volDone = null
        done()
      }
      const source = ctx.createMediaElementSource(el)
      const gain = ctx.createGain()
      gain.gain.setValueAtTime(0.0001, ctx.currentTime)
      source.connect(gain)
      gain.connect(this._outNode(ctx))
      if (TEST_HOOKS) {
        // Audibility probe for the device suite: an analyser behind the gain
        // so the phone can prove sound really crosses the graph - a
        // MediaElementSource that outputs silence would pass every state check.
        try {
          const an = ctx.createAnalyser()
          an.fftSize = 2048
          gain.connect(an)
          this._elAnalyser = an
        } catch {}
      }
      this._elSource = source
      this._elGain = gain
      this._elTarget = 0.0001
      try { el.volume = 1 } catch {}
      return gain
    } catch {
      return null
    }
  }

  // The watchdog for a phrase played by the shared <audio> element.
  //
  // A recording's own length is the only trustworthy bound on when it ends, but
  // `duration / playbackRate` assumes the element is really playing at the rate
  // we set. When a browser does not honour it (WebKit can report 1.8x while
  // running at 1x), the timer fires early on every line long enough for the
  // fixed margin to run out - the line is cut mid-word and the highlight jumps
  // ahead. So at the deadline, ask the element: if it is still making progress,
  // wait out what it has left at the rate it is actually reporting; if it has
  // stopped moving, the phrase is over and the normal finish path applies. A
  // dead element only costs a couple of extra timeouts before the stall guard
  // takes over, and the re-arms are bounded.
  _armPhraseDeadline(job, el, finish, isCurrent) {
    let tries = 0
    const arm = () => {
      clearTimeout(job.advTimer)
      const rate = Math.max(0.25, Number(el.playbackRate) || 1)
      const left = Math.max(0, (el.duration || 0) - (el.currentTime || 0))
      job.advTimer = setTimeout(() => {
        if (!isCurrent()) return
        const moving =
          !el.paused && !el.ended && el.currentTime < (el.duration || 0) - 0.15
        if (!moving) return finish()
        if (++tries > 6) return finish()
        arm()
      }, (left / rate) * 1000 + 2500)
    }
    arm()
  }

  async speakCloud(i) {
    const job = this.job
    if (!job || !job.active || job.mode !== 'tts') return false
    const phrase = job.phrases[i]
    if (!phrase) {
      this.finishJob()
      return true
    }
    try {
      const text = this.cloudText(phrase, job.lang)
      const staticUrl = await this.staticAudioUrl(job, i)
      // Static pre-rendered audio is used when it exists; otherwise fall back
      // to the live cloud proxy. The cache key is the URL itself so a prayer
      // with static audio is shared across every playback rate.
      const key = staticUrl || `${job.lang}:${text}`
      let url = this.cloudCache.get(key)
      if (!url) {
        if (staticUrl) {
          url = staticUrl
        } else {
          // Ask once whether a proxy exists before spending a request on it.
          // Without this the first phrase of any prayer that has no recording
          // calls /api/tts blind; where the deploy exposes no such proxy that
          // is a guaranteed failure, and speakIndex retried it, so the prayer
          // raced ahead through two dead round-trips per phrase with an audible
          // blip each time. Probing turns that into a single known answer.
          if (!this.cloudProbed) await this.probeCloud()
          if (!this.cloud) return false
          const res = await xhrGet(`/api/tts?text=${encodeURIComponent(text)}&lang=${encodeURIComponent(job.lang)}`)
          if (res.status !== 200) return false
          const blob = new Blob([res.response])
          url = URL.createObjectURL(blob)
        }
        this.cloudCache.set(key, url)
        if (this.cloudCache.size > 128) {
          const oldest = this.cloudCache.keys().next().value
          const oldestUrl = this.cloudCache.get(oldest)
          if (typeof oldestUrl === 'string' && oldestUrl.startsWith('blob:')) {
            URL.revokeObjectURL(oldestUrl)
          }
          this.cloudCache.delete(oldest)
        }
      }
      clearTimeout(job.guard)
      clearTimeout(job.advTimer)
      job.index = i
      job.phraseStart = Date.now()
      job.phraseHold = this.estimateMs(phrase)
      // Whether the recording for THIS line has actually been handed to an
      // output yet. The safety net below reads it, so it has to be reset on
      // every attempt: "still on the wire" and "has stalled" are only
      // distinguishable against the attempt that is current.
      job.phraseStarted = false
      const rate = Math.max(0.6, Math.min(2, Number(job.rate) || 1))
      job.rate = rate
      const token = ++job.token
      const isCurrent = () =>
        this.job === job &&
        job.active &&
        job.mode === 'tts' &&
        job.index === i &&
        job.token === token
      if (job.onPhrase) job.onPhrase(i, phrase)
      const finish = () => {
        const j = this.job
        if (!j || !j.active || j !== job || j.mode !== 'tts') return
        if (job.done.has(token)) return
        job.done.add(token)
        this.advance(i, true)
      }
      // Safety net set BEFORE playback so a stalled file or a muted environment
      // can never hang a prayer — the phrase always advances.
      //
      // But the estimate prices a line that is READY to speak, and a first load
      // has nothing cached: the recording can still be on the wire when this
      // deadline lands, and advancing then is silent. That is the reported
      // glitch — the highlight jumps to the next line while the first is still
      // arriving, that line plays late and cut short, and the one after it is
      // skipped entirely — so while the phrase has not been handed an output it
      // waits instead of advancing. Bounded, so a file that never arrives still
      // cannot hang a prayer, and one that is merely slow gets heard whole
      // instead of stepped over.
      //
      // The bound is per PHRASE, not per attempt: the stall watchdog restarts a
      // stuck phrase every few seconds, and a fresh clock (or an attempt count)
      // on each re-entry would push the deadline out forever — a request that
      // never returns would then sit on one line for good, which is the exact
      // hang this net exists to prevent. Keying it on the index means it is
      // refilled when the line really does change, and only then.
      const FETCH_GRACE_MS = 15000
      if (job.gracePhrase !== i) {
        job.gracePhrase = i
        job.graceDeadline = Date.now() + FETCH_GRACE_MS
        job.recordingWaitNoted = false
      }
      const armNet = () => {
        clearTimeout(job.advTimer)
        job.advTimer = setTimeout(() => {
          if (this.job !== job || !job.active) return
          if (!job.phraseStarted && Date.now() < job.graceDeadline) {
            // Note once per phrase: this fires on a loop while waiting, and the
            // diagnostics ring is small enough that every pass would push the
            // four events that actually explain a silent prayer back out of it.
            if (!job.recordingWaitNoted) {
              job.recordingWaitNoted = true
              note('waiting for recording')
            }
            armNet()
            return
          }
          // Distinguish the two ways a line can end: a real onended, or this
          // timer firing into silence. "It advanced but nothing was ever heard"
          // is the whole non-playing-prayer report, and only this line tells the
          // two apart.
          note('safety-net advance')
          finish()
        }, job.phraseHold * 2 + 1200)
      }
      armNet()
      const ctx = ambient.ctx
      // Which route plays this line.
      //
      // A decoded AudioBufferSourceNode is Web Audio's own node, so it honours
      // playbackRate. A media element connected to the graph does not on WebKit
      // (bugs.webkit.org 240405): it keeps REPORTING the rate it was handed while
      // rendering at 1x, so the speed control looks inert and every deadline
      // priced at the chosen rate cuts the line off early - the reported Safari
      // pair, "the speed still doesn't work" and "it just cuts off earlier".
      // So on a WebKit engine the recordings are decoded for every rate, not
      // just 1x. The element stays on the hardware route there: iOS makes
      // HTMLMediaElement.volume read-only (always 1), so the Web Audio gain is
      // the only volume control available when a decode fails and this path
      // falls back to the element.
      //
      // A buffer source resamples rather than time-stretching, so a sped-up
      // line is pitch-shifted on Safari. That is a conscious trade: an audible
      // rate beats a speed control that reports a number and does nothing.
      // Native keeps the element (Capacitor's WebView is Chromium, where the
      // element rate works and pitch is preserved).
      const webkit = isWebKitEngine()
      const preferElement = !!window.Capacitor?.isNativePlatform?.()
      const buffer = !preferElement && (rate === 1 || webkit) ? await this._bufferFor(url) : null
      // A newer attempt now owns this phrase (or the job moved on): report it
      // as handled (true), NOT as a failure — the caller's recovery path counts
      // a `false` as a cloud failure and would permanently disable recorded
      // audio after two harmless supersedes.
      if (!isCurrent()) return true
      if (ctx && ctx.state === 'suspended') {
        note('ctx suspended')
        // A user-tap call stack can resume the ambient graph; a refused resume
        // (headless/background) just falls through to the element backup.
        //
        // But a refusal is only half the story: without a user activation the
        // browser does not REJECT resume(), it leaves the promise PENDING
        // forever, and awaiting it alone hung the phrase right here - no
        // element assigned, no source started, only the safety net advancing
        // through silence, which reads as "the voices stopped". Race it against
        // a short deadline so both a refusal and a pend fall through, and
        // latch a pending one so every later phrase of the same suspension
        // skips the wait instead of paying the deadline again. The latch
        // clears the moment that resume eventually settles (the next real
        // tap), returning a recovered graph to the buffer path.
        try {
          if (!this._resumeHung) {
            let resumeTimer
            const won = await Promise.race([
              ctx.resume().then(() => 'done', () => 'refused'),
              new Promise((resolve) => {
                resumeTimer = setTimeout(() => resolve('pending'), 400)
              })
            ])
            clearTimeout(resumeTimer)
            if (won === 'pending') {
              this._resumeHung = true
              const clear = () => {
                this._resumeHung = false
              }
              ctx.resume().then(clear, clear)
            }
          }
        } catch {}
      }
      if (!isCurrent()) return true
      if (buffer && ctx && ctx.state === 'running' && !job.noCloud) {
        note(`buffer ${rate}x`)
        // Speed WITHOUT the chipmunk. A buffer source's playbackRate
        // resamples, so before this stretch every Safari speed change bent the
        // pitch (Safari plays this route at every rate - an element joined to
        // the graph ignores playbackRate there, bugs.webkit.org 240405, and
        // the 2014 iPad can never receive the fix). On a WebKit engine at a
        // non-1x rate, stretch the samples instead and hand the source a 1x
        // buffer: same pace, real pitch. Any failure (no context, DSP error)
        // falls through to the original behavior below - the line still
        // speaks, at the old pitch-shifted rate. Stretching happens BEFORE
        // stopCloudSource so the previous line keeps sounding underneath the
        // work instead of leaving a hole.
        let playBuf = buffer
        let playRate = rate
        if (webkit && rate !== 1) {
          const stretched = await this._stretchedFor(url, buffer, rate)
          if (!isCurrent()) return true
          if (stretched) {
            playBuf = stretched
            playRate = 1
          } else {
            note(`stretch off ${rate}x`)
          }
        }
        this.stopCloudSource()
        if (!this._revConvolver) this.buildReverb(ctx)
        const src = ctx.createBufferSource()
        src.buffer = playBuf
        // The stretched WebKit line plays at 1 (pitch and pace come from the
        // buffer itself); an engine without a stretch keeps the resample.
        src.playbackRate.value = playRate
        const gain = ctx.createGain()
        // Fade in over 20ms. The first sample of a decoded phrase is only
        // zero by luck: starting at full gain turns whatever it happens to
        // be into a step - a click at every phrase start, and a transient
        // the shared limiter ducks the bed behind, heard as the room
        // clicking. setValueAtTime + linearRamp starts from silence and
        // reaches the true level exactly, with no discontinuity.
        const target = Math.max(0.001, Math.min(1, (useStore.getState().volume ?? 0.8) * 1))
        gain.gain.setValueAtTime(0.0001, ctx.currentTime)
        gain.gain.linearRampToValueAtTime(target, ctx.currentTime + 0.02)
        this.voiceConnect(src, gain)
        this.cloudSource = src
        this.cloudGain = gain
        src.onended = finish
        try {
          src.start(0, 0)
        } catch {
          src.onended = finish
        }
        // A decoded buffer only exists once the recording has been fetched in
        // full, so the safety net's waiting window is over for this line.
        job.phraseStarted = true
      } else {
        // One shared hidden <audio> element attached to the document. Attached
        // media owns the platform's audio track (an orphan element cannot), so
        // it really plays here; swapping src keeps it registered as the active
        // media across every phrase.
        note(`element ${rate}x`)
        this.stopCloudSource()
        // A cut fades the previous phrase out before pausing; the swap must
        // wait for that fade or the new src starts under a ramp still aimed
        // at the old phrase's element (the same element, reused).
        await this._silenceElement()
        // The await above is a real gap - a pending cut fade - and it is the
        // LAST await before this branch writes to the shared element. A voice
        // switch mid-phrase tears the job down (stop() + a fresh start()) right
        // inside that gap; without this check the stale continuation lands
        // afterwards and repoints el.src at the old recording, replaces the new
        // job's onended/onerror with an inert closure (j !== job), and re-arms
        // this.cloudAudio after stop() nulled it - the shared element is then
        // owned by a dead job, and the live one's phrase never advances. That
        // is "voices stopped working completely" after swarea -> madhur.
        if (!isCurrent()) return true
        const el = this._elementEl()
        // Graph route when the context is running; otherwise the element keeps
        // the hardware route (a suspended context would silence it) and the
        // stepped ramp below.
        const out = this._phraseOut()
        el.preservesPitch = true
        el.mozPreservesPitch = true
        el.webkitPreservesPitch = true
        // The rate must survive the load, not just the assignment below.
        // `defaultPlaybackRate` is the rate a freshly loaded resource starts at;
        // WebKit can drop a `playbackRate` written before a new src takes over,
        // which left the audio at 1x while the deadline below was priced at the
        // 1.8x the element claimed - the reported Safari pair, "the speed
        // control does nothing" and "it skips words mid-line".
        el.defaultPlaybackRate = rate
        el.src = url
        // A recording's own length is the only trustworthy bound on when it
        // ends. The deadline already set above is seeded from an estimate that
        // is deliberately generous, but it still prices text by word and only
        // charges script without spaces once a line passes a length threshold.
        // A long Chinese verse came out at 4.9s against a 12.3s recording and
        // was cut by its own safety net - seven of twelve verses in the High
        // King sutra, heard as "it skips every line". Once metadata lands, the
        // guessed deadline is replaced with the real one; until then the
        // estimate stands, so a file that never loads still cannot hang a
        // prayer.
        el.onloadedmetadata = () => {
          if (!isCurrent() || !isFinite(el.duration) || el.duration <= 0) return
          // Metadata cannot land until the response has, so the recording is in
          // hand: this is where the safety net stops waiting and starts pricing
          // the line against what the element reports below.
          job.phraseStarted = true
          // Re-assert the rate now that the resource is loaded (see above) and
          // price the deadline off what the element is actually reporting.
          try {
            el.defaultPlaybackRate = rate
            if (el.playbackRate !== rate) el.playbackRate = rate
          } catch {}
          this._armPhraseDeadline(job, el, finish, isCurrent)
        }
        // Start silent and ramp up - the same click class the buffer path
        // already fades out of with its 20ms ramp: an mp3's first sample is
        // only zero by luck, and at full volume it lands as a step on every
        // phrase start (on native the element route plays every phrase, so
        // that step was the recorded-prayer click). The shared ramp helper
        // also cancels itself if the user moves the volume slider mid-phrase.
        const target = Math.max(0.001, Math.min(1, (useStore.getState().volume ?? 0.8) * 1))
        // Silent before the first sample either way: under the graph the gain
        // owns loudness and the element sits at 1 (also overwriting any low
        // volume a fallback-era ramp left behind); without the graph the
        // element itself starts silent for the stepped ramp below.
        el.volume = out ? 1 : 0.001
        el.playbackRate = rate
        el.currentTime = 0
        el.onended = finish
        el.onerror = finish
        this.cloudAudio = el
        try {
          await el.play()
        } catch (err) {
          // Safari's autoplay policy refuses a play() that arrives after the
          // phrase's several awaits if the gesture has gone stale, and the
          // element then never sounds while the safety net walks the prayer
          // forward in silence - the reported "non-playing prayer I had to
          // stop and start again", because the restart carries a fresh gesture.
          // The reason is the one number that distinguishes this from a
          // decode that never arrived.
          note(`play rejected ${err && err.name ? err.name : '?'}`)
        }
        // play() is the second await in this branch; if the job was superseded
        // while it settled (stop() nulled cloudAudio), ramping now would
        // re-volume an element the new job has already taken over.
        if (!isCurrent()) return true
        if (out) {
          // Audio-thread fade-in: continuous whatever the main thread is
          // doing, the same class of ramp the decoded path uses.
          try {
            const g = out.gain
            const t = ctx.currentTime
            g.cancelScheduledValues(t)
            g.setValueAtTime(0.0001, t)
            g.linearRampToValueAtTime(target, t + 0.06)
            this._elTarget = target
          } catch {}
        } else {
          this._rampElementVolume(el, target)
        }
      }
      const next = i + 1
      const np = job.phrases[next]
      if (next < job.phrases.length && np && np.t) {
        const ns = await this.staticAudioUrl(job, next)
        // Warm the next line's audio while this line is still playing. Without
        // it the very first pass pays the fetch (and the decode) after the
        // current line ends - inside the only gap the reader can hear, which is
        // the reported pause between lines. Every rate that will decode has to
        // prefetch a decoded buffer (WebKit decodes at every rate now), or
        // Safari at speed pays a fresh decode between lines; the element routes
        // warm the HTTP cache instead. Both are best-effort and never block the
        // line that is playing.
        if (ns) {
          if (!preferElement && (rate === 1 || webkit)) {
            // Decode AND, on WebKit at speed, stretch the next line while this
            // one still plays - otherwise the line that needs a fresh stretch
            // opens its phrase with the work (hundreds of ms on the iPad)
            // instead of a cache hit. Both best-effort, neither blocks the
            // line playing now.
            this._bufferFor(ns)
              .then((buf) => {
                if (webkit && rate !== 1 && buf) {
                  this._stretchedFor(ns, buf, rate).catch(() => {})
                }
              })
              .catch(() => {})
          } else {
            fetch(ns, { cache: 'force-cache' }).catch(() => {})
          }
        }
        const nk = ns || `${job.lang}:${np.t}`
        if (!this.cloudCache.has(nk)) {
          if (this.cloudCache.size >= 100) {
            const fk = this.cloudCache.keys().next().value
            const fv = this.cloudCache.get(fk)
            if (typeof fv === 'string' && fv.startsWith('blob:')) URL.revokeObjectURL(fv)
            this.cloudCache.delete(fk)
          }
          if (ns) {
            this.cloudCache.set(nk, ns)
          } else {
            xhrGet(`/api/tts?text=${encodeURIComponent(np.t)}&lang=${encodeURIComponent(job.lang)}`)
              .then((r) => r.status === 200 ? new Blob([r.response]) : null)
              .then((b) => {
                if (b) {
                  if (this.cloudCache.size >= 100) {
                    const fk = this.cloudCache.keys().next().value
                    const fv = this.cloudCache.get(fk)
                    if (typeof fv === 'string' && fv.startsWith('blob:')) URL.revokeObjectURL(fv)
                    this.cloudCache.delete(fk)
                  }
                  const nu = URL.createObjectURL(b)
                  this.cloudCache.set(nk, nu)
                }
              })
              .catch(() => {})
          }
        }
      }
      return true
    } catch {
      return false
    }
  }

  refreshVoices() {
    try {
      this.voices = this.synth.getVoices() || []
    } catch {
      this.voices = []
    }
    // If voices ever come back (a device that loads them late), the platform is
    // alive again and we should re-probe before falling back to the chant.
    if (this.voices.length) this.voiceDead = false
  }

  waitForVoices() {
    return new Promise((res) => {
      if (this.voices.length) return res()
      const t = Date.now()
      const check = () => {
        this.refreshVoices()
        if (this.voices.length || Date.now() - t > 2500) {
          if (!this.voices.length) this.voiceDead = true
          return res()
        }
        setTimeout(check, 120)
      }
      check()
    })
  }

  pickVoice(lang) {
    const preferred = useStore.getState().voiceURI
    if (preferred) {
      const p = this.voices.find((v) => v.voiceURI === preferred)
      if (p) return p
    }
    const base = lang.split('-')[0]
    const exact = this.voices.find((v) => v.lang && v.lang.toLowerCase() === lang.toLowerCase())
    if (exact) return exact
    return (
      this.voices.find((v) => v.lang && v.lang.split('-')[0].toLowerCase() === base) ||
      null
    )
  }

  // Chrome sometimes drops the very first utterance — speak a tiny pause first.
  prime() {
    if (this.primed || !this.synth) return
    this.primed = true
    try {
      const u = new SpeechSynthesisUtterance(' ')
      u.volume = 0
      u.rate = 2
      this.synth.speak(u)
    } catch {}
  }

  // Android 17 mutes an app's audio the moment it is backgrounded unless a
  // mediaPlayback foreground service is running (background audio hardening:
  // "visible activity or a non-SHORT foreground service", enforced through the
  // CONTROL_AUDIO app op - observed as mutedState=opControlAudio a few seconds
  // after HOME, and as failed focus requests from the background). The mute is
  // what made the ambient bed "disconnect" whenever the app left the screen.
  // The service therefore brackets a job's whole life: armed in start(), where
  // the user's tap still has the app in the foreground (the only moment such a
  // service may be started), released in finishJob() and stop(), and kept
  // across pause so a resume never needs a background start. Web builds skip
  // it entirely.
  _fgs(on) {
    try {
      const cap = typeof window !== 'undefined' ? window.Capacitor : null
      if (!cap?.isNativePlatform?.()) return
      if (on === !!this._fgsOn) return
      this._fgsOn = !!on
      if (!this._fgsPlugin) this._fgsPlugin = cap.registerPlugin('PrayerAudio')
      // The two native calls used to be issued fire-and-forget, and a voice
      // switch fires stop then start within ONE tap (stop() in start()'s
      // prologue, then _fgs(true)): if stopPlayback landed on the native
      // side after startPlayback, the mediaPlayback service ended up dead
      // while _fgsOn above insisted it was up - so every later _fgs(true)
      // no-opped on the latch and Android kept the audio muted until reload
      // ("i changed voices mid prayer and now voices stopped completely").
      // Chain them through _fgsSeq so they always run in issue order.
      this._fgsSeq = Promise.resolve(this._fgsSeq)
        .catch(() => {})
        .then(() => {
          const call = on ? this._fgsPlugin.startPlayback() : this._fgsPlugin.stopPlayback()
          if (call && call.catch) call.catch(() => {})
        })
    } catch {}
  }

  // Starts a job. opts: { phrases, lang, rate, loop, gapMs, index, onPhrase,
  // onCycle, onEnd }. `index` lets a resumed job start at the current phrase
  // instead of the top (e.g. after switching voices mid-prayer).
  async start(opts) {
    this.stop()
    note(`job ${opts.prayerId || '?'} ${opts.index || 0}`)
    this.job = {
      ...opts,
      index: opts.index || 0,
      active: true,
      warm: false,
      mode: 'tts',
      token: 0,
      done: new Set(),
      advTimer: null
    }
    this._fgs(true)

    if (!this.synth) {
      // No TTS engine (e.g. a de-Googled device without speechSynthesis): the
      // recorded phrase files still speak, so say those instead of the chant.
      if (this.hasStaticFor(this.job)) {
        this.primeKicker()
        this.speakIndex(opts.index || 0)
        return
      }
      // Same handoff the empty-voice-list path below makes: say why, so the UI
      // can tell the user the prayer is being chanted rather than spoken.
      this.job.chantReason = 'no-voices'
      this.notifyFallback('no-voices')
      this.timedLoop(opts, true)
      return
    }

    // The user can pick "Soft chant" as their voice — no spoken voice at all.
    if (useStore.getState().voiceURI === CHANT_VOICE) {
      this.job.chantReason = 'chosen'
      this.notifyFallback('chosen')
      this.timedLoop(this.job, true)
      return
    }

    // Prefer authentic server-proxied neural voices (Google Cloud TTS).
    if (this.cloud === null) await this.probeCloud()
    if (this.cloud) {
      this.speakIndex(opts.index || 0)
      return
    }

    // We already probed once and the platform reported no voices (Firefox's
    // Fingerprinting Protection blanks them, or the device has no TTS) — go
    // straight to the chant instead of waiting the probe window every play.
    if (!this.voiceDead) {
      await this.waitForVoices()
      if (!this.job || !this.job.active) return
    }

    // No voices at all means the platform can't talk: Firefox's Fingerprinting
    // Protection blanks the voice list and speak() then hangs forever silently,
    // and some devices have no TTS voices. Skip the dead engine entirely and go
    // straight to the audible chant so prayer is still heard in the room.
    if (!this.voices.length) {
      // Voices missing would silence speechSynthesis, but the recordings still
      // speak — the de-Googled-device case again (no TTS, static audio present).
      if (this.hasStaticFor(this.job)) {
        this.primeKicker()
        this.speakIndex(this.job ? this.job.index || 0 : 0)
        return
      }
      this.job.chantReason = 'no-voices'
      this.notifyFallback('no-voices')
      this.timedLoop(this.job, true)
      return
    }

    this.prime()
    this.primeKicker()
    this.speakIndex(this.job ? this.job.index || 0 : 0)
  }

  // Lets the UI know speech gave up and the audible chant took over.
  notifyFallback(reason) {
    const j = this.job
    if (j && j.onFallback) {
      try {
        j.onFallback(reason)
      } catch {}
    }
  }

  // Adjusts whether a prayer repeats while it is underway; both the spoken
  // advance and the chant/timeout loop read the flag at the moment they need
  // it, so the change lands on the phrase in flight. Safe to call when idle.
  //
  // This has to be a live write rather than a stop-and-restart: restarting to
  // change one flag re-speaks the current line from its top, and the restart
  // was scheduled through a closure built before the switch was pressed, so
  // the new job was born holding the OLD flag - the switch read "on" while the
  // prayer was already set to end.
  setLoop(on) {
    if (this.job) this.job.loop = !!on
  }

  // Adjusts the speaking rate while a prayer is underway; the next phrase (and
  // the chant pacing) picks it up. Safe to call when idle too.
  setRate(rate) {
    const value = Math.max(0.6, Math.min(2, Number(rate) || 1))
    if (this.job) this.job.rate = value
    // The phrase in flight is deliberately NOT retimed when it is a decoded
    // buffer: its source's playbackRate resamples, so steering it live bent the
    // pitch the moment the slider moved - the reported "pitch changes with
    // speed" (a stretched WebKit line plays at 1, so there is nothing to steer
    // there either). The line finishes at the rate it started and the NEXT
    // line picks this one up. The element route still moves live: the platform
    // time-stretches it with pitch preserved (and the WebKit graph ignores the
    // write anyway), so the slider feels immediate without a pitch swoop.
    if (this.cloudAudio) {
      try {
        this.cloudAudio.preservesPitch = true
        this.cloudAudio.mozPreservesPitch = true
        this.cloudAudio.webkitPreservesPitch = true
        // defaultPlaybackRate as well as playbackRate: it is the rate a newly
        // loaded resource starts at, and WebKit can drop a bare playbackRate
        // when the element's src changes (it reassigns it per phrase here).
        this.cloudAudio.defaultPlaybackRate = value
        this.cloudAudio.playbackRate = value
      } catch {}
    }
  }

  // Re-tune loudness immediately, even mid-phrase. The cloud voice is an Audio
  // element, so its volume can change live; speechSynthesis has no live control
  // (the next utterance picks it up).
  //
  // Both paths move rather than step. Assigning a gain (or an element volume)
  // while a phrase is sounding changes the waveform amplitude from one sample to
  // the next, and that discontinuity is heard as a click - so dragging the
  // volume slider, muting, or any burst of calls that ends in applyVolumes()
  // crackled the voice instead of turning it down.
  setVolume(volume) {
    const vol = Math.max(0, Math.min(1, volume ?? 0.8))
    if (this.cloudAudio) {
      if (this._elGain) {
        // Graph route: the same audio-thread ramp as the buffer path, from
        // wherever the gain actually is.
        try {
          this._elTarget = vol
          this._elGain.gain.setTargetAtTime(Math.max(0.001, vol), this._elGain.context.currentTime, 0.03)
        } catch {}
      } else {
        this._rampElementVolume(this.cloudAudio, vol)
      }
    }
    if (this.cloudGain) {
      try {
        // Starts from wherever the gain actually is, so it cannot jump in.
        this.cloudGain.gain.setTargetAtTime(Math.max(0.001, vol), this.cloudGain.context.currentTime, 0.03)
      } catch {}
    }
  }

  // The <audio> element's volume is a plain number rather than an AudioParam,
  // so it has to be moved by hand. One ramp at a time, cancelled when a new
  // target arrives: without that, a drag across the slider leaves several
  // loops running that each write the same field and fight to the end.
  //
  // Timers, not frames. A 60ms ramp on requestAnimationFrame looked fine on a
  // 60fps desktop, but on a phone idling near 10fps frames it collapses to a
  // single write - the exact step the ramp exists to remove - so every phrase
  // start clicked on the device that plays every phrase through this element.
  // setTimeout keeps the step count tied to wall-clock time whatever the
  // compositor is doing. Resolves when the ramp is done (immediately on an
  // instant write), so a cut can pause only after the fade it scheduled.
  _rampElementVolume(el, target, ms = 60) {
    if (!el) return Promise.resolve()
    if (this._volTimer) {
      clearTimeout(this._volTimer)
      this._volTimer = null
    }
    // A ramp superseded mid-flight must still resolve: _cutElement's pause
    // hangs off this promise, so a slider drag during a 35ms fade would
    // otherwise leave the element fading with no end - and the prayer's own
    // line advance waits on that promise before the next phrase can start.
    if (this._volDone) {
      const done = this._volDone
      this._volDone = null
      done()
    }
    let from = 0
    try {
      from = Number.isFinite(el.volume) ? el.volume : target
    } catch {
      from = target
    }
    const write = (v) => {
      try {
        el.volume = Math.max(0, Math.min(1, v))
      } catch {}
    }
    // A hidden page may skip straight to a real volume - nobody is listening
    // for a step. A cut (target below audible) must always step down, hidden
    // or not: the service keeps playing behind the app.
    if (Math.abs(from - target) < 0.002 || (document.hidden && target > 0.002)) {
      write(target)
      return Promise.resolve()
    }
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now()
    return new Promise((resolve) => {
      this._volDone = resolve
      const step = () => {
        // Superseded while queued: the newer ramp owns the element and has
        // already resolved this one - neither write nor bookkeeping here.
        if (this._volDone !== resolve) return
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
        const k = Math.min(1, (now - t0) / ms)
        write(from + (target - from) * k)
        if (k < 1) {
          this._volTimer = setTimeout(step, 15)
        } else {
          this._volTimer = null
          this._volDone = null
          resolve()
        }
      }
      step()
    })
  }

  // Plays a short spoken sample of the currently-chosen voice so the user can
  // hear it before committing. Falls back to a soft chime for the chant option
  // or when the platform has no voices (e.g. Fingerprinting Protection).
  preview() {
    const chosen = useStore.getState().voiceURI
    if (chosen === CHANT_VOICE || !this.synth) {
      ambient.ring(0.7)
      return
    }
    // Prefer the authentic cloud voice for the sample.
    if (this.cloud !== false) {
      xhrGet(`/api/tts?text=${encodeURIComponent(SAMPLE_TEXT)}&lang=en`)
        .then((r) => r.status === 200 ? new Blob([r.response]) : null)
        .then((b) => {
          if (!b) return
          const url = URL.createObjectURL(b)
          if (this.cloudAudio) {
            try { this.cloudAudio.pause() } catch {}
          }
          // One preview at a time. Every call built a fresh Audio element and
          // kept no handle on the previous one, so auditioning voices in quick
          // succession stacked them: several samples playing at once at full
          // volume, which clips for real rather than merely sounding busy. The
          // object URL is released with the element, or it is held for the life
          // of the page.
          if (this._previewAudio) {
            try {
              this._previewAudio.onended = null
              this._previewAudio.onerror = null
              this._previewAudio.pause()
            } catch {}
            if (this._previewUrl) {
              try { URL.revokeObjectURL(this._previewUrl) } catch {}
            }
          }
          const audio = new Audio(url)
          this._previewAudio = audio
          this._previewUrl = url
          const release = () => {
            if (this._previewAudio !== audio) return
            this._previewAudio = null
            this._previewUrl = null
            try { URL.revokeObjectURL(url) } catch {}
          }
          audio.onended = release
          audio.onerror = release
          const rate = useStore.getState().speechRate || 1
          audio.preservesPitch = true
          audio.mozPreservesPitch = true
          audio.webkitPreservesPitch = true
          audio.playbackRate = rate
          audio.volume = Math.min(1, (useStore.getState().volume ?? 0.8) * 1)
          audio.play()
        })
        .catch(() => {})
      return
    }
    if (!this.voices.length) {
      ambient.ring(0.7)
      return
    }
    const voice = this.voices.find((v) => v.voiceURI === chosen) || this.voices[0]
    if (!voice) {
      ambient.ring(0.7)
      return
    }
    try {
      // Don't cancel an active prayer's voice — the sample will follow it.
      if (!this.job?.active) this.synth.cancel()
      const u = new SpeechSynthesisUtterance(SAMPLE_TEXT)
      u.lang = voice.lang
      u.voice = voice
      u.volume = Math.min(1, (useStore.getState().volume ?? 0.8) * 1)
      u.rate = useStore.getState().speechRate || 1
      u.pitch = 1
      this.synth.speak(u)
    } catch {}
  }

  // How long a phrase should at least stay on screen (and in the timed loop).
  // Scaled by the speaking-rate setting so a fast voice doesn't outrun the
  // highlight and a slow one isn't clipped.
  estimateMs(phrase) {
    // Estimate from the PRIMARY text (t) — the line that is displayed and, for
    // every language except bo, the one that is actually spoken/recorded. Never
    // drive the length from `s` (the transliteration): it is a different script
    // (e.g. Tibetan Wylie vs. the 21-Taras underlay), so a verse's `s` can look
    // like a single word and the estimate would collapse to the floor. A verse
    // written without spaces (Tibetan tsheg, CJK) is charged per-character so a
    // long line is never mistaken for one word. Over-estimating is harmless — the
    // recorded element's real `ended` ends the phrase; only an under-estimate
    // would let the stall-watchdog cut a verse off early.
    // When the prayer is being recited in a second language, price the text
    // that is actually spoken: an English rendering of a Chinese line runs
    // longer than the line itself, and under-pricing it would let the same
    // watchdog cut the verse off.
    const recite = this.reciteLang(this.job)
    const text = (recite && (phrase.e || phrase.s || phrase.t)) || phrase.t || phrase.s || phrase.e || ''
    const trimmed = text.trim()
    let units = trimmed ? trimmed.split(/\s+/).filter(Boolean).length : 0
    // Script with no spaces between words cannot be counted by splitting on
    // whitespace — the whole line reads as a single word. The length threshold
    // below only catches that once a line is long, so a short Chinese or
    // Tibetan line still priced as one word and advanced faster than it could
    // be read. Detect it directly instead: CJK, kana, hangul and Tibetan are
    // all charged per character regardless of length.
    const wordless =
      trimmed &&
      /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af\u0f00-\u0fff]/.test(trimmed)
    if (wordless) units = Math.max(units, Math.ceil(trimmed.length / 3))
    else if (units <= 2 && trimmed.length > 12) units = Math.ceil(trimmed.length / 3)
    const base = Math.max(1200, units * 320 + 450)
    const rate = this.job?.rate ?? 1
    return Math.max(900, base / rate)
  }

  // Which language this prayer is currently being recited in, or null for "its
  // own script". The listener's chosen voice decides, because that is the
  // control they already have: an English voice on a Chinese prayer asks for
  // the English recitation, a Chinese voice asks for the original. Without a
  // matching choice the prayer's own speakLang stands, so a device with no
  // voice for the script still hears the rendering rather than a
  // transliteration read back by the wrong engine.
  reciteLang(job) {
    if (!job) return null
    const preferred = useStore.getState().prayerVoices?.[job.prayerId]
    const base = preferred ? String(preferred).split('-')[0] : null
    if (base) {
      if (job.altLang && base === String(job.altLang).split('-')[0]) return job.altLang
      if (job.lang && base === String(job.lang).split('-')[0]) return null
    }
    return job.speakLang || null
  }

  // text: { t, s, e } phrase; choose the speakable form for this device's voices.
  utteranceText(phrase, lang) {
    const recite = this.reciteLang(this.job)
    if (recite) {
      const voice = this.pickVoice(recite) || null
      const text = phrase.e || phrase.s || phrase.t
      // Tag the utterance with the RECITATION language, not the voice's own
      // locale: the attached voice already decides how it is spoken, and the
      // tag is what says which of this prayer's texts is being read.
      return { text, lang: voice ? recite : lang, voice }
    }
    const voice = this.pickVoice(lang)
    if (voice) return { text: phrase.t, lang, voice }
    if (phrase.s) return { text: phoneticForSpeech(phrase.s), lang: 'en-US', voice: null }
    return { text: phrase.t, lang, voice: null }
  }

  speakIndex(i) {
    const job = this.job
    if (!job || !job.active || job.mode !== 'tts') return
    const phrase = job.phrases[i]
    if (!phrase) {
      this.finishJob()
      return
    }
    // Prefer recorded audio — it needs no server or API key. The live Google
    // proxy is a fallback inside speakCloud for prayers without a recording.
    // `job.noCloud` is set after repeated cloud/static failures so a dead audio
    // element (e.g. after a long sleep the element can no longer play) hands
    // off to browser voices instead of re-entering the cloud path forever.
    if ((this.cloud || this.hasStaticFor(job)) && !job.noCloud) {
      this.speakCloud(i).then((ok) => {
        const j = this.job
        if (!ok && j && j.active && j === job && j.mode === 'tts' && j.index === i) {
          j.cloudFails = (j.cloudFails || 0) + 1
          if (j.cloudFails >= 2) {
            // The recorded/proxy audio keeps failing — never spin on it. Block
            // this job's cloud path so the next call uses browser voices (which
            // have their own stall/error fallbacks down to the timed chant).
            j.noCloud = true
            this.cloud = false
          }
          this.speakIndex(i)
        }
      })
      return
    }
    clearTimeout(job.guard)
    clearTimeout(job.advTimer)
    if (!this.synth) {
      job.mode = 'timed'
      job.chantReason = 'no-voices'
      this.notifyFallback('no-voices')
      this.timedLoop(job, true)
      return
    }
    const { text, lang, voice } = this.utteranceText(phrase, job.lang)
    const u = new SpeechSynthesisUtterance(text)
    u.lang = lang
    u.rate = job.rate ?? 1
    // Speech sits gently under the ambient bed rather than shouting over it.
    u.volume = Math.min(1, (useStore.getState().volume ?? 0.8) * 1)
    u.pitch = 1.0
    if (voice) u.voice = voice

    job.index = i
    const est = this.estimateMs(phrase)
    job.phraseStart = Date.now()
    job.phraseHold = est
    const token = ++job.token
    // Highlight right away so the on-screen phrase always advances; onstart
    // re-confirms it the moment the voice truly begins (no visual change).
    if (job.onPhrase) job.onPhrase(i, phrase)

    u.onstart = () => {
      const j = this.job
      if (!j || !j.active || j !== job || j.mode !== 'tts') return
      j.errors = 0
      j.warm = true
    }
    u.onend = () => {
      const j = this.job
      if (!j || !j.active || j !== job || j.mode !== 'tts') return
      if (job.done.has(token)) return
      job.done.add(token)
      // Completed far faster than it could possibly be spoken — the engine is
      // not actually voicing (no usable voice / instant completion). Fall back
      // to the paced, audible chant so prayer still sounds in the room.
      if (Date.now() - job.phraseStart < 400) {
        j.mode = 'timed'
        j.chantReason = 'instant'
        this.notifyFallback('instant')
        try {
          this.synth.cancel()
        } catch {}
        this.timedLoop(j, true)
        return
      }
      this.advance(i, true)
    }
    u.onerror = () => {
      const j = this.job
      if (!j || !j.active || j !== job || j.mode !== 'tts') return
      if (job.done.has(token)) return
      job.done.add(token)
      j.errors = (j.errors || 0) + 1
      // An engine that errors on several phrases in a row without ever
      // starting one can't talk, so hand off to the timed chant. Three strikes
      // is the general rule, but a short prayer can never reach three: the last
      // phrase would just finish in silence. So the final phrase of a prayer
      // that never got warm ends in the chant too, unless some earlier phrase
      // really did speak.
      const lastPhrase = i + 1 >= job.phrases.length
      if (j.errors >= 3 || (lastPhrase && !j.warm)) {
        j.mode = 'timed'
        j.chantReason = 'errors'
        this.notifyFallback('errors')
        try {
          this.synth.cancel()
        } catch {}
        this.timedLoop(j, true)
        return
      }
      this.advance(i, true)
    }
    // A dead or swapped-out engine can throw straight out of speak(). Count it
    // as a failed phrase like any other error so the three-strike handoff above
    // still applies, instead of rejecting start() with the job stranded in tts
    // mode and only the 6s kicker to rescue it.
    try {
      this.synth.speak(u)
    } catch {
      if (u.onerror) u.onerror(new Event('error'))
    }

    // Stall guard: if this utterance never actually starts (Chrome can drop
    // or stall one), hand off to the timer so the highlight keeps moving
    // instead of freezing on a single phrase. A voice that has never produced
    // sound yet (cold start, real machines can take several seconds) gets a
    // few long chances first — canceling a slow-but-fine voice is exactly the
    // bug that made playback appear to stop after a couple of seconds.
    const takeover = () => {
      const j = this.job
      if (!j || !j.active || j !== job) return
      if (job.index !== i) return
      // The phrase has been on screen far longer than its estimate. A healthy
      // voice advances via onend/advTimer near `phraseHold`, so anything past
      // ~2x means the engine is silent — speechSynthesis can report
      // speaking=true while actually dead after a sleep/hibernation, so we must
      // not trust that flag. Hand off to the timed chant so prayer is still
      // heard.
      const elapsed = Date.now() - (j.phraseStart || 0)
      if (elapsed < (j.phraseHold || 4000) * 2 + 3000) {
        job.guard = setTimeout(takeover, 3000)
        return
      }
      // Same evidence rule as the watchdog below: if the phrase is audibly
      // still going, the clock ran ahead of the engine rather than the engine
      // dying, and handing the prayer over to the chant mid-sentence would be
      // its own interruption. Keep waiting; a genuinely dead voice is caught on
      // a later pass.
      if (this.voiceHealth() === 'ok') {
        job.guard = setTimeout(takeover, 3000)
        return
      }
      j.mode = 'timed'
      j.chantReason = 'stall'
      this.notifyFallback('stall')
      try {
        this.synth.cancel()
      } catch {}
      this.timedLoop(j, true)
    }
    // `j` is scoped to the callbacks above; out here the job is `job`. Reading `j`
    // threw a ReferenceError on every browser-voice phrase, so the stall guard
    // never armed and the error escaped into the caller.
    job.guard = setTimeout(takeover, (job.phraseHold || 4000) * 2 + 3000)
  }

  // Moves on to the next phrase (or loops / finishes). Shared by onend and
  // onerror so a real voice and the timer always share one clock. Each phrase
  // stays on screen at least its estimated duration, so a fast or silent
  // engine can never make the highlight blaze through the prayer.
  advance(i, fromEnd) {
    const job = this.job
    if (!job || !job.active || job.paused) return
    const since = Date.now() - (job.phraseStart || 0)
    const hold = job.phraseHold || 0
    // A line that really ended has ended: go straight on. The floor below is a
    // guard against an engine reporting "done" before the line could plausibly
    // have finished - it is not a pause between verses. But phraseHold is an
    // estimate that is deliberately generous (the watchdogs need it that way),
    // so paying the remainder of the estimate after every onended stacked up to
    // seconds of dead air after EVERY line, and it grew at higher rates: the
    // recording finishes in half the time while the estimate does not scale, so
    // the floor was longest exactly when the reader asked to go fastest.
    if (!fromEnd && since < hold) {
      clearTimeout(job.advTimer)
      job.advTimer = setTimeout(() => {
        const j = this.job
        if (!j || !j.active) return
        this.advance(i)
      }, hold - since)
      return
    }
    const next = i + 1
    if (next < job.phrases.length) {
      this.speakIndex(next)
    } else if (job.loop) {
      if (job.onCycle) job.onCycle()
      this.gap(() => this.speakIndex(0))
    } else {
      this.finishJob()
    }
  }

  gap(fn) {
    const j = this.job
    // The breath between cycles scales with the rate. A flat 900ms is over a
    // second and a half of speech-time at 1.6x and reads as a stall at the end
    // of every loop - the same complaint as the pause between lines.
    const rate = j ? Math.max(0.6, Math.min(2, Number(j.rate) || 1)) : 1
    const delay = ((j && j.gapMs) || 900) / rate
    setTimeout(() => {
      if (this.job === j && j.active) fn()
    }, delay)
  }

  // Is the voice actually sounding right now?
  //
  // The watchdogs are wall-clock, because a dead engine has no other state to
  // read. But a busy main thread does the same thing to that clock: scrolling
  // re-renders, a burst of taps queues work, the 1 Hz prayer write lands — and
  // Date.now() keeps moving while the phrase is perfectly healthy. Acting on
  // elapsed time alone is what makes crackle follow activity, because the
  // "restart" it performs is a hard cut followed by the same phrase from the
  // top, every six seconds for as long as the app is busy.
  //
  // 'ok'      we can see it sounding — never restart this
  // 'stalled' it claims to be playing and its position is not moving — restart
  // 'unknown' no position to read (speechSynthesis, which reports speaking=true
  //           long after it has died, so its flags cannot be trusted) — fall
  //           back to the elapsed-time rule
  voiceHealth() {
    const el = this.cloudAudio
    if (el && !el.paused && !el.ended) {
      const now = el.currentTime
      const seen = this._lastMediaTime
      this._lastMediaTime = now
      // First observation gets the benefit of the doubt; from then on only a
      // moving position counts as healthy.
      if (seen === undefined || now > seen) return 'ok'
      return 'stalled'
    }
    this._lastMediaTime = undefined
    // A decoded phrase is a started buffer source: while this is set it is
    // still sounding and will end on its own.
    if (this.cloudSource) return 'ok'
    if (!this.synth) return 'stalled'
    return 'unknown'
  }

  // iOS sometimes pauses synthesis; a gentle resume keeps the voice going. A
  // mobile OS can also suspend the shared AudioContext in the background — if
  // it is still suspended while a prayer is meant to be audible, resume it and
  // re-kick the current phrase so sound always comes back.
  primeKicker() {
    clearInterval(this.kicker)
    this.kicker = setInterval(() => {
      const j = this.job
      if (!j || !j.active) return
      try {
        if (this.synth.paused) this.synth.resume()
      } catch {}
      try {
        const ctx = ambient.ctx
        if (ctx && ctx.state === 'suspended' && !document.hidden && !j.paused) {
          ctx.resume().then(() => {
            const k = this.job
            if (k && k.active && !k.paused) this.speakIndex(k.index)
          }).catch(() => {})
        }
      } catch {}
      // Watchdog: if a phrase has been on screen far past its estimate with no
      // advance (speechSynthesis died after sleep but reports speaking=true),
      // restart the current phrase so the prayer never sits silently dead. This
      // also covers a foreground sleep that never fires visibilitychange/focus.
      //
      // Elapsed time alone is not enough evidence — see voiceHealth(). A burst
      // of activity pushes the clock past this limit while the phrase is still
      // sounding, and the restart is a hard cut plus the phrase from the top;
      // that repeated is the crackle that follows fast scrolling. So ask the
      // engine whether it is producing anything before cutting it off.
      if (j.mode === 'tts' && !j.paused && !document.hidden) {
        const elapsed = Date.now() - (j.phraseStart || 0)
        const health = this.voiceHealth()
        if (health === 'ok') {
          this._stallHits = 0
        } else if (this._stallHits < 2) {
          this._stallHits = (this._stallHits || 0) + 1
        }
        // Two consecutive non-ok reads, 6s apart, before cutting. One stale
        // currentTime under a busy frame loop is a false one, and the cut is
        // a hard restart from the phrase top - the crackle that follows
        // activity. A genuinely dead engine costs one extra tick (12s) to
        // prove itself dead, which the elapsed floor above already dominates.
        if (elapsed > (j.phraseHold || 4000) * 2 + 4000 && health !== 'ok' && this._stallHits >= 2) {
          try {
            this.synth.cancel()
          } catch {}
          // No hard pause here: stopCloudSource fades the element out and the
          // restart's phrase start awaits that fade.
          this.stopCloudSource()
          this.speakIndex(j.index)
        }
      }
    }, 6000)
  }

  // No speech engine (or one that stalled) — highlight by estimated reading
  // time, and keep an audible cadence with a soft chant so prayer can still be
  // heard. Resumes from the phrase currently on screen so it never jumps back.
  timedLoop(opts, chant) {
    const j = this.job
    if (!j) return
    j.mode = 'timed'
    clearInterval(this.kicker)
    clearTimeout(j.guard)
    clearTimeout(j.advTimer)
    let i = j.index || 0
    // Everything in this loop is wall-clock pacing, so the chosen rate has to
    // reach it: an unscaled estimate keeps the timed/chant fallback walking the
    // lines at plain reading pace no matter what the reader selected, and the
    // breath between loops stayed a flat 900ms at any rate.
    const rate = Math.max(0.6, Math.min(2, Number(j.rate) || 1))
    const step = () => {
      if (!j.active || this.job !== j) return
      if (j.paused) {
        j.timer = setTimeout(step, 300)
        return
      }
      if (chant) ambient.hum(0.65)
      j.onPhrase(i, opts.phrases[i])
      const dur = this.estimateMs(opts.phrases[i]) / rate
      if (i < opts.phrases.length - 1) {
        i += 1
        j.timer = setTimeout(step, dur)
      } else if (j.loop) {
        if (opts.onCycle) opts.onCycle()
        i = 0
        j.timer = setTimeout(step, (opts.gapMs || 900) / rate)
      } else {
        this.finishJob()
      }
    }
    step()
  }

  finishJob() {
    const j = this.job
    this.job = null
    this._fgs(false)
    clearInterval(this.kicker)
    this.teardownReverb()
    this.stopCloudSource()
    if (j) {
      clearTimeout(j.guard)
      clearTimeout(j.advTimer)
      if (j.onEnd) j.onEnd()
    }
  }

  // Which phrase the active job is on, so a caller can resume from here.
  currentIndex() {
    return this.job ? this.job.index || 0 : 0
  }

  // Gracefully pause mid-utterance. The job survives so it can be resumed.
  pause() {
    // stopCloudSource fades the element out before pausing it; a pause at
    // full amplitude is a cut, and this button is pressed mid-phrase.
    this.stopCloudSource()
    if (this.job) {
      this.job.paused = true
      // Drop any pending stall/advance timers so a paused job can't be revived
      // by the takeover guard while it's meant to be silent.
      clearTimeout(this.job.guard)
      clearTimeout(this.job.advTimer)
    }
    try {
      this.synth.pause()
    } catch {}
  }

  // Resume a paused job, or report that there is nothing left to resume.
  resume() {
    const j = this.job
    if (!j || !j.active) return false
    j.paused = false
    // A dead engine (after sleep/hibernation, or a backgrounded tab) can report
    // speaking=true while silent, so speechSynthesis.resume() is unreliable.
    // Always restart the current phrase fresh under this user gesture so sound
    // always comes back — the safest resume after switching away.
    if (j.mode === 'tts') {
      try {
        this.synth.cancel()
      } catch {}
      this.stopCloudSource()
      clearTimeout(j.guard)
      clearTimeout(j.advTimer)
      try {
        this.speakIndex(j.index)
      } catch {}
      return true
    }
    if (this.cloudAudio) {
      try {
        const p = this.cloudAudio.play()
        // If the tab switch interrupted the element (mobile browsers suspend
        // audio), play() rejects — re-speak the current phrase so a fresh
        // element starts under this user gesture.
        if (p && p.catch) p.catch(() => this.speakIndex(j.index))
      } catch {
        try {
          this.speakIndex(j.index)
        } catch {}
      }
    }
    try {
      this.synth.resume()
    } catch {}
    return true
  }

  stop() {
    this.lastCancel = Date.now()
    if (this.job) {
      // A real teardown: start() calls stop() first, and only a job that was
      // actually running is worth a line in the log.
      note('stop')
      clearTimeout(this.job.guard)
      clearTimeout(this.job.advTimer)
    }
    this.job = null
    this._fgs(false)
    clearInterval(this.kicker)
    clearTimeout(this.timer)
    this.teardownReverb()
    this.stopCloudSource()
    // stopCloudSource's cut fades and pauses; drop the handle so a late
    // volume write from the dying ramp cannot find its way back.
    this.cloudAudio = null
    if (this._bufferByUrl) this._bufferByUrl.clear()
    try {
      this.synth.cancel()
      // cancel() clears the queue but not every engine's paused flag, and
      // pause() sets that flag (user paused, or a visibility pause). Left
      // latched, the next job's speak() queues behind a paused synth and
      // never fires onstart/onend - voices dead with a job that looks alive.
      // resume() after cancel is a no-op when not paused, and is the only
      // thing here that unblocks the queue for the job start() is about to
      // create (a voice switch is exactly stop-then-start).
      this.synth.resume()
    } catch {}
  }
}

export const speech = new SpeechEngine()
if (TEST_HOOKS && typeof window !== 'undefined') window.__speech = speech
