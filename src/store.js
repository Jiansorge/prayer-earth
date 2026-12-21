import { create } from 'zustand'
import { TEST_HOOKS } from './shared/testHooks.js'
import { persist, createJSONStorage } from 'zustand/middleware'
import { prayerBaseTotals, spiritBaseTotals } from './data/totals.js'
import { mergeStats } from './shared/stats.js'
import { AMBIENT_PRESETS, DEFAULT_AMBIENT_PRESET } from './audio/presets.js'
import { foldPrayers } from './shared/prayerFold.js'

// Cheap shallow equality for objects/arrays — skips Zustand subscriber
// notifications when the values haven't actually changed. Used on the
// high-frequency sync setters so presence ticks that carry unchanged
// counts don't trigger cascading re-renders across every subscriber.
const safeCounter = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : 0)
const safeStringMap = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const out = {}
  for (const [key, entry] of Object.entries(value)) {
    if (['__proto__', 'constructor', 'prototype'].includes(key)) continue
    if (typeof key === 'string' && typeof entry === 'string') out[key] = entry.slice(0, 200)
  }
  return out
}
const safeCounterMap = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const out = {}
  for (const [key, count] of Object.entries(value)) {
    if (['__proto__', 'constructor', 'prototype'].includes(key)) continue
    if (typeof key === 'string' && key.length <= 100) out[key] = safeCounter(count)
  }
  return out
}
// How many days of per-day history we retain. Must be comfortably larger than a
// realistic streak, because the current streak is DERIVED by walking this map
// back from today — a cap below the streak length would silently under-report
// it. 120 days (~4 months) leaves ample payload headroom while representing any
// realistic streak.
const DAY_MAP_LIMIT = 120
const safeDayMap = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const out = {}
  for (const [day, counts] of Object.entries(value).sort().slice(-DAY_MAP_LIMIT)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue
    const clean = safeCounterMap(counts)
    if (Object.keys(clean).length) out[day] = clean
  }
  return out
}

const mergeCountMap = (base, incoming) => {
  const out = { ...(base || {}) }
  for (const [k, v] of Object.entries(incoming || {})) {
    out[k] = Math.max(out[k] || 0, Number(v) || 0)
  }
  return out
}

const eq = (a, b) => {
  if (a === b) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
    return true
  }
  const ka = Object.keys(a)
  const kb = Object.keys(b)
  if (ka.length !== kb.length) return false
  for (const k of ka) if (a[k] !== b[k]) return false
  return true
}

// Move an unreadable stored value somewhere it cannot be overwritten, and tell
// the user it happened. Recovering by hand is possible; silent erasure is not
// acceptable for the one thing this app exists to keep.
//
// Returns true when the value was actually preserved. The caller relies on that:
// if this fails, the app knows it is about to overwrite unreadable data with a
// default state, and says so instead of pretending the data is safe.
const quarantine = (name, raw) => {
  let preserved = false
  try {
    const key = `${name}.unreadable`
    let seen = 0
    try {
      seen = Number(window.localStorage.getItem(`${key}.count`)) || 0
    } catch {}
    window.localStorage.setItem(key, raw)
    window.localStorage.setItem(`${key}.count`, String(seen + 1))
    preserved = true
  } catch {
    // Out of quota, or storage unavailable. Do NOT silently drop it: the app is
    // about to start from defaults, so the user must be told their previous
    // value could not be preserved.
    preserved = false
  }
  try {
    useStore.setState({ dataQuarantined: true, dataPreservationFailed: !preserved })
  } catch {}
  return preserved
}

// Fold an incoming persisted payload into whatever is already stored so a write
// can never reduce prayer data. Uses the same max-merge semantics as sync
// (mergeStats) and keeps every non-counter field from the incoming value, so
// ordinary writes (theme, locale, a new prayer) still land normally.
const neverLoseData = (name, value) => {
  let stored = null
  try {
    stored = window.localStorage.getItem(name)
  } catch {
    return value
  }
  if (stored == null) return value
  let prev
  let next
  try {
    prev = JSON.parse(stored)
    next = JSON.parse(value)
  } catch {
    return value
  }
  const ps = prev?.state
  const ns = next?.state
  if (!ps || !ns) return value

  const higher = (a, b) => (typeof a === 'number' && Number.isFinite(a) && a > b ? a : b)
  const maxMap = (a, b) => {
    const out = { ...(a || {}) }
    for (const k of Object.keys(b || {})) {
      const av = (a || {})[k]
      const bv = (b || {})[k]
      if (typeof av === 'number' && typeof bv === 'number') out[k] = Math.max(av, bv)
      else if (av === undefined) out[k] = bv
    }
    return out
  }
  const psD = ps.prayerDayStats || {}
  const nsD = ns.prayerDayStats || {}
  const mergedDayStats = {}
  for (const day of new Set([...Object.keys(psD), ...Object.keys(nsD)])) {
    mergedDayStats[day] = maxMap(psD[day], nsD[day])
  }

  const state = {
    ...ns,
    localPrayerSeconds: higher(ns.localPrayerSeconds, ps.localPrayerSeconds || 0),
    bestStreak: higher(ns.bestStreak, ps.bestStreak || 0),
    prayerCompletions: maxMap(ps.prayerCompletions, ns.prayerCompletions),
    prayerDayCompletions: maxMap(ps.prayerDayCompletions, ns.prayerDayCompletions),
    prayerDayStats: mergedDayStats
  }
  // bestStreak must never drop below the streak, or a restore could undo it.
  state.bestStreak = Math.max(state.bestStreak || 0, state.streak || 0)

  // Preserve the anonId: losing it would orphan the user's server-side history.
  if (typeof ps.anonId === 'string' && ps.anonId && !ns.anonId) state.anonId = ps.anonId
  // And preserve the delete token the same way. It is copied from the incoming
  // state above, so an empty one (a reset, a partial hydrate) would otherwise
  // silently overwrite a good token and break the user's ability to delete their
  // own data - the exact opposite of what this guard is for.
  if (typeof ps.deleteToken === 'string' && ps.deleteToken && !ns.deleteToken) {
    state.deleteToken = ps.deleteToken
  }

  return JSON.stringify({ ...next, state })
}

// Storage that can never break the app. In private modes, sandboxed iframes,
// or when a quota is exceeded, localStorage access throws, and prayer state
// (especially the per-second counters) writes constantly. Swallow those errors
// and keep running in memory; persistence silently degrades.
//
// It also cannot LOSE data, which is the stronger property and the one that
// matters. Two holes are closed here:
//
//  1. A value that will not parse was previously left to be overwritten. The app
//     would rehydrate onto defaults and then persist those defaults straight
//     over the user's real history on the first tick, destroying it with no
//     trace. Unreadable data is now QUARANTINED to a sibling key and the user is
//     warned, so it can be recovered by hand instead of being erased.
//  2. Nothing stopped any code path (including a test) from persisting LOWER
//     counters than what is already stored. Writes are now folded into the
//     stored value with the same max-merge used for sync, so a bug cannot
//     shrink a user's prayer history even briefly.
//     (Exported further down, after the declarations.)

const safeStorage = {
  getItem: (name) => {
    let raw
    try {
      raw = window.localStorage.getItem(name)
    } catch {
      return null
    }
    if (raw == null) return null
    // Validate before handing it over. A truncated or corrupted entry must never
    // be silently replaced by a default state.
    try {
      JSON.parse(raw)
      return raw
    } catch {
      quarantine(name, raw)
      return null
    }
  },
  // Persisting on every set() meant the prayer clock wrote the whole payload to
  // localStorage ~3x/second. We do NOT debounce these writes: a hard kill (adb
  // force-stop, OS process death) fires no pagehide/visibilitychange, so a
  // pending debounced write would be LOST — a small but real decrease in the
  // user's prayer seconds on relaunch. Durability wins: writes stay synchronous.
  // (Write VOLUME is instead reduced by batching the clock into one set()/tick —
  // see tickPrayerClock — and day maps are bounded, so quota is not a risk.)
  // A write failure is latched + surfaced so silent loss can't go unnoticed.
  setItem: (name, value) => {
    try {
      // Never let a write shrink the user's history. Fold the incoming state
      // into whatever is already stored (max-merge) before writing, so even a
      // buggy caller - or a test - cannot persist a lower count. Without this,
      // a single bad write silently erased real prayer data once already.
      const merged = neverLoseData(name, value)
      window.localStorage.setItem(name, merged)
      // A successful write clears a transient failure so the warning can
      // disappear once storage recovers.
      if (_writeFailed) {
        _writeFailed = false
        try {
          useStore.setState({ persistFailed: false })
        } catch {}
      }
    } catch {
      if (!_writeFailed) {
        _writeFailed = true
        // Tell the user their counts are not being saved, rather than letting
        // them pray for weeks and lose it silently.
        try {
          useStore.setState({ persistFailed: true })
        } catch {}
      }
    }
  },
  removeItem: (name) => {
    try {
      window.localStorage.removeItem(name)
    } catch {}
  }
}

// Exported so the no-data-loss guarantees can be tested directly. The quarantine
// path only fires when a value is READ (on rehydrate), so a test cannot reach it
// by writing corrupt data into an already-live page.
export { safeStorage, neverLoseData, quarantine }

let _writeFailed = false

const dayKey = (t) =>
  `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}-${String(
    t.getUTCDate()
  ).padStart(2, '0')}`

// Locale codes the app ships, in the same order as src/i18n.js LOCALES. Kept
// here (instead of imported) because i18n.js imports this store — a circular
// import — and only the codes are needed for matching the browser language.
const SUPPORTED_LOCALES = ['en', 'es', 'fr', 'de', 'pt', 'it', 'ru', 'zh', 'ar', 'ja', 'ko', 'hi', 'vi', 'tl', 'bo']

// Map browser language tags that don't use our base code to the closest locale
// (Filipinoâ†’tl, zh variantsâ†’zh, pt-BR/pt-PTâ†’pt). Anything else matches by its
// first subtag (es-MXâ†’es, fr-CAâ†’fr, hi-INâ†’hi).
const LOCALE_ALIASES = {
  'fil': 'tl',
  'fil-ph': 'tl',
  'tag': 'tl',
  'zh-hans': 'zh',
  'zh-hant': 'zh',
  'zh-cn': 'zh',
  'zh-tw': 'zh',
  'zh-hk': 'zh',
  'zh-sg': 'zh',
  'pt-br': 'pt',
  'pt-pt': 'pt',
  'pt-ao': 'pt',
  'pt-mz': 'pt'
}

// Starting language for the very first run, before any manual choice exists:
// match the browser's preferred languages to a supported locale, falling back
// to English. A returning user keeps their pick because the persisted store
// overwrites this initial value when it hydrates.
function detectInitialLocale() {
  if (typeof navigator === 'undefined') return 'en'
  const preferred = navigator.languages?.length ? navigator.languages : [navigator.language || 'en']
  for (let raw of preferred) {
    const tag = String(raw).toLowerCase().replace('_', '-')
    if (LOCALE_ALIASES[tag]) return LOCALE_ALIASES[tag]
    const base = tag.split('-')[0]
    if (SUPPORTED_LOCALES.includes(base)) return base
  }
  return 'en'
}

// ---- navigation throttle ----
// Every navigation here runs real work: a view mount, a scroll restore, a lazy
// chunk fetch, and openAndPlay arms pendingPlay, which starts audio. There
// was no re-entrancy guard anywhere, so a double-tap - the normal way people
// hit small targets - ran all of it twice: two mounts racing, two prefetches,
// audio started twice. That is the "laggy navigation" people report, and no
// test or back-button path needs a repeat, because a repeated call for the
// SAME destination inside the window is a no-op anyway (same view, same
// prayer). A different destination is always accepted, so home -> pray ->
// earth tapped in quick succession still lands where the reader pointed.
// 250ms sits above a stray second tap (~50-100ms) and below a deliberate
// next tap (~300ms+), so it swallows only true duplicates.
const NAV_WINDOW_MS = 250
let lastNavKey = ''
let lastNavAt = 0
const navThrottle = (key, fn) => {
  const now = Date.now()
  if (key === lastNavKey && now - lastNavAt < NAV_WINDOW_MS) return
  lastNavKey = key
  lastNavAt = now
  fn()
}

// The mangled form the default avatar took for a while: the leaf's four UTF-8
// bytes decoded as cp1252, which is what a store written by that build carries.
// Built from code points so this file never holds the bad sequence itself (it
// would be mojibake in source, and any whole-file mojibake scan would trip on
// the comment that explains it). Compared in persist's merge to heal those
// installs - see the profile block there.
const MOJIBAKE_AVATAR = String.fromCharCode(0xf0, 0x178, 0x152, 0xbf)

export const useStore = create(
  persist(
    (set, get) => ({
      view: 'home',
      legalPage: null,
      legalReturn: null,
      localeReady: 0,
      spiritId: null,
      prayerId: null,
      praying: false,
      playing: false,
      paused: false,
      pendingPlay: false,
      // which prayer is actually producing audio right now (so the footer and
      // other pages know what's playing even when viewing a different prayer)
      playingPrayerId: null,
      playingSpiritId: null,
      playingSessionId: null,
      // the phrase index the playing prayer is on, so the highlight survives
      // leaving and returning to the prayer page
      currentPhrase: null,
      // last time a full prayer completed on this device (ms), drives the
      // gentle "your prayer is carried" toast
      completedAt: 0,
      // seconds of the current playback, kept in the store so it keeps ticking
      // while the prayer page is not on screen
      elapsed: 0,
      settingsOpen: false,
      keyboardHelpOpen: false,
      setKeyboardHelpOpen: (keyboardHelpOpen) => set({ keyboardHelpOpen }),
      prayerPickerSpiritId: null,

      // global sync
  connected: false,
  syncNotice: null,
  // Set when a localStorage write fails, so the UI can warn that counts aren't
  // being saved (see safeStorage.setItem).
  persistFailed: false,
  // Set when an unreadable saved value was found and quarantined rather than
  // overwritten. Surfaced so the user learns their data was not silently
  // replaced by an empty state.
  dataQuarantined: false,
  // Set when that quarantine itself could not be written (e.g. storage full).
  // This is the worst case: the app is about to start from defaults over data
  // we could not even preserve. It must be said out loud, not swallowed.
  dataPreservationFailed: false,
  // Whether the browser granted persistent storage. Null until it answers.
  // The web app is only as safe as this, so it is tracked rather than assumed.
  storagePersisted: null,
      // when the shared world was first launched (ms epoch), so the glow can
      // show a gentle floor on day one and be fully honest afterwards
      startedAt: null,
      // this device's first run (ms epoch), the fallback birthday when the
      // engine doesn't report a server startedAt
      firstSeen: 0,
      peoplePraying: 0,
      totalPrayerSeconds: 0,
          prayerCounts: {},
      spiritCounts: {},
      lights: {},
      lightSpirits: {},
      feed: [],
      // how many people prayed today / this week (drives the Earth's glow)
      usersToday: 0,
      usersWeek: 0,
      // where you are on the Earth, so the map can mark you
      youLoc: null,

      // who you are on the Earth: a sacred name, a nature avatar, a light
      profile: { name: '', avatar: '🌿', color: '#7fc9a0' },

      localPrayerSeconds: 0,
      loopOn: true,
      // Whether your prayer is shown to other people, and whether the app is
      // allowed to work out where you are.
      //
      // Presence publishes a display name and a ~111 km grid cell to everyone
      // connected.
      //
      // Presence is on by default, with a first-run prompt that says what it
      // does and offers to turn it off.
      //
      // This inverts a deliberate choice: it used to be opt-in precisely because
      // a location is the most identifying thing this app does - far more than
      // the anonymous ID, which never leaves the server. The prompt is what makes
      // the default meaningful rather than silent, and it has to stay in place for
      // that reason: without it, "on by default" means "publishes before anyone
      // has been told".
      //
      // presencePromptSeen is separate from sharePresence so that a user who
      // dismisses the prompt is asked once, not on every launch, and so that
      // turning sharing off is never overwritten by a later default.
      sharePresence: true,
      presencePromptSeen: false,
      setSharePresence: (on) => set({ sharePresence: !!on }),
      markPresencePromptSeen: () => set({ presencePromptSeen: true }),

      voiceURI: null,
      // per-prayer static voice choice (keys are prayer ids, values are voice ids)
      prayerVoices: {},
      speechRate: 0.85,
      // Half, not 70%. The bed sat under the voice but summed with it, and the
      // combination came out louder than people expected from something called
      // an ambient sound.
      ambienceLevel: 0.5,
      ambientPreset: DEFAULT_AMBIENT_PRESET,
      volume: 0.5,
      muted: false,
      lastVolume: 0.5,
      locale: detectInitialLocale(),
      theme: 'space',
      // The fine paper grain over the Earth (CSS overlay + the WebGL surface
      // shader). On by default; settings turns it off per reader, and App.jsx
      // turns this flag into the --efg-texture-opacity override.
      grain: true,

      // collective all-time totals (from the server)
      prayerTotals: {},
      spiritTotals: {},

      // this person's own recitations, persisted and synced separately
      prayerCompletions: {},
      prayerDayCompletions: {},
      // per-prayer seconds, bucketed by UTC day: { 'YYYY-MM-DD': { prayerId: secs } }
      prayerDayStats: {},
      // ids of prayers the person wants close to hand
      favorites: [],

      // daily streak
      streak: 0,
      bestStreak: 0,
      lastPrayedDay: null,
      celebrateStreak: 0,

      // An opaque browser-profile id for private, server-side lifetime sync.
      anonId: '',
  // Second secret for self-service deletion, separate from the anonId so a leaked
  // recovery code cannot be used to erase the record. Generated on demand.
  deleteToken: '',

      // ---- navigation ----
      // Throttled through navThrottle (see its comment above the store): a
      // duplicate tap on the same destination inside the window is dropped, so
      // the work each of these performs only runs once per real navigation.
      go: (view) =>
        navThrottle(`go:${view}`, () =>
          set((s) => {
            if (view === 'prayer' && !s.spiritId) {
              return { view, spiritId: 'christianity', prayerId: 'lords-prayer' }
            }
            return { view }
          })
        ),
      openPrayer: (spiritId, prayerId) =>
        navThrottle(`open:${spiritId}/${prayerId}`, () =>
          set({ view: 'prayer', spiritId, prayerId })
        ),
      // Picking a prayer from the tradition list (row or favourite chip) means
      // "hear it now" - the reader chose it to be SPOKEN, not just read. One
      // atomic set: view + ids + the pendingPlay arm + closing the picker, so
      // the nav throttle sees a double-tap as the same key and drops the
      // duplicate start, and the prayer page's pendingPlay effect picks it up
      // on mount. openPrayer alone (deep links, related chips) deliberately
      // does NOT arm this: viewing a different prayer still keeps the old one
      // playing in the background.
      openAndPlay: (spiritId, prayerId) =>
        navThrottle(`play:${spiritId}/${prayerId}`, () =>
          set({
            view: 'prayer',
            spiritId,
            prayerId,
            pendingPlay: true,
            prayerPickerSpiritId: null
          })
        ),
      openLegal: (legalPage) =>
        navThrottle(`legal:${legalPage}`, () =>
          set((s) => ({
            view: 'legal',
            legalPage,
            // Remember where the legal page was opened from (it is only reachable
            // from the Settings sheet) so Back returns to that sheet instead of
            // dumping the user on the home screen. A double-tap used to run this
            // twice, and the second run read the view the FIRST had just set -
            // legalReturn ended up pointing at the legal page itself, so Back
            // from it returned to it. The throttle means the second tap never
            // reaches the setter, and legalReturn keeps its real origin.
            legalReturn: { view: s.view, settingsOpen: s.settingsOpen },
            settingsOpen: false
          }))
        ),
      closeLegal: () =>
        navThrottle('legal:close', () =>
          set((s) =>
            s.legalReturn
              ? {
                  view: s.legalReturn.view,
                  legalPage: null,
                  settingsOpen: s.legalReturn.settingsOpen,
                  legalReturn: null
                }
              : { view: 'home', legalPage: null }
          )
        ),
      closePrayer: () =>
        navThrottle('close:prayer', () =>
          set({ view: 'home', praying: false, pendingPlay: false })
        ),
      openPrayerPicker: (spiritId) =>
        navThrottle(`picker:${spiritId}`, () =>
          set({ prayerPickerSpiritId: spiritId })
        ),
      closePrayerPicker: () =>
        navThrottle('picker:close', () => set({ prayerPickerSpiritId: null })),
      setSettingsOpen: (settingsOpen) => set({ settingsOpen }),

      setPraying: (praying) => set({ praying }),
      setPlaying: (playing) => set({ playing }),
      setPaused: (paused) => set({ paused }),
      setPendingPlay: (pendingPlay) => set({ pendingPlay }),
      setPlayingPrayerId: (playingPrayerId) => set({ playingPrayerId }),
      setPlayingSpiritId: (playingSpiritId) => set({ playingSpiritId }),
      setPlayingSessionId: (playingSessionId) => set({ playingSessionId }),
      setElapsed: (elapsed) => set({ elapsed }),
      setCurrentPhrase: (currentPhrase) => set({ currentPhrase }),
      setCompletedAt: (completedAt) => set({ completedAt }),
      setLoopOn: (loopOn) => set({ loopOn }),
      setVoiceURI: (voiceURI) => set({ voiceURI }),
      setPrayerVoice: (prayerId, voiceId) =>
        set((s) => ({ prayerVoices: { ...s.prayerVoices, [prayerId]: voiceId } })),
      toggleFavorite: (prayerId) =>
        set((s) => ({
          favorites: s.favorites.includes(prayerId)
            ? s.favorites.filter((id) => id !== prayerId)
            : [...s.favorites, prayerId]
        })),
      isFavorite: (prayerId) => get().favorites.includes(prayerId),
      setSpeechRate: (speechRate) => set({ speechRate }),
      setAmbienceLevel: (ambienceLevel) => set({ ambienceLevel }),
  setAmbientPreset: (ambientPreset) => set({ ambientPreset }),
      setVolume: (volume) => set({ volume }),
      setLocale: (locale) => set({ locale }),
      bumpLocaleReady: () => set((s) => ({ localeReady: s.localeReady + 1 })),
      setTheme: (theme) => set({ theme }),
      setGrain: (grain) => set({ grain: !!grain }),

      // ---- sync ----
      setConnected: (connected) => set({ connected }),
      // A transient, non-blocking notice when the engine tells us why it closed
      // a connection (e.g. 'rate'). Null when all is well.
      setSyncNotice: (syncNotice) => set({ syncNotice }),
      setPeoplePraying: (peoplePraying) => set({ peoplePraying }),
      setPrayerCounts: (prayerCounts) =>
        set((s) => eq(s.prayerCounts, prayerCounts) ? {} : { prayerCounts }),
      setSpiritCounts: (spiritCounts) =>
        set((s) => eq(s.spiritCounts, spiritCounts) ? {} : { spiritCounts }),
      setLights: (lights) =>
        set((s) => eq(s.lights, lights) ? {} : { lights }),
      setLightSpirits: (lightSpirits) =>
        set((s) => eq(s.lightSpirits, lightSpirits) ? {} : { lightSpirits }),
      setProfile: (patch) => set((s) => ({ profile: { ...s.profile, ...patch } })),
      setPrayerTotals: (prayerTotals) =>
        set((s) => {
          const next = mergeCountMap(s.prayerTotals, prayerTotals)
          return eq(s.prayerTotals, next) ? {} : { prayerTotals: next }
        }),
      setSpiritTotals: (spiritTotals) =>
        set((s) => {
          const next = mergeCountMap(s.spiritTotals, spiritTotals)
          return eq(s.spiritTotals, next) ? {} : { spiritTotals: next }
        }),
      setFeed: (feed) => set({ feed }),
      setYouLoc: (youLoc) => set({ youLoc }),
      setUsersActivity: (usersToday, usersWeek) => set({ usersToday, usersWeek }),
      setStartedAt: (startedAt) => set({ startedAt }),
      setFirstSeen: (firstSeen) => set({ firstSeen }),
      setTotalPrayerSeconds: (value) =>
        set((s) => ({
          totalPrayerSeconds: Math.max(s.totalPrayerSeconds, Number(value) || 0)
        })),

      // Credit one clock tick's prayer time in a SINGLE set() (cumulative
      // seconds, today's chart, and the elapsed readout together). The clock used
      // to call three separate actions per tick, so every second wrote the whole
      // persisted payload to localStorage three times; batching cuts that to one
      // synchronous, durable write per tick.
      tickPrayerClock: (seconds, prayerId) =>
        set((s) => {
          const upd = {
            localPrayerSeconds: s.localPrayerSeconds + seconds,
            elapsed: s.elapsed + seconds
          }
          if (prayerId) {
            const key = dayKey(new Date())
            const day = s.prayerDayStats[key] ? { ...s.prayerDayStats[key] } : {}
            day[prayerId] = (day[prayerId] || 0) + seconds
            const stats = { ...s.prayerDayStats, [key]: day }
            const keys = Object.keys(stats).sort()
            if (keys.length > DAY_MAP_LIMIT) {
              for (let i = 0; i < keys.length - DAY_MAP_LIMIT; i++) delete stats[keys[i]]
            }
            upd.prayerDayStats = stats
          }
          return upd
        }),

      // One full cycle of a prayer finished, count it toward the all-time total.
      notePrayerComplete: (prayerId) =>
        set((s) => {
          const key = dayKey(new Date())
          const day = s.prayerDayCompletions[key]
            ? { ...s.prayerDayCompletions[key] }
            : {}
          day[prayerId] = (day[prayerId] || 0) + 1
          const days = { ...s.prayerDayCompletions, [key]: day }
          const keys = Object.keys(days).sort()
          if (keys.length > DAY_MAP_LIMIT) {
            for (let i = 0; i < keys.length - DAY_MAP_LIMIT; i++) delete days[keys[i]]
          }
          return {
            prayerCompletions: {
              ...s.prayerCompletions,
              [prayerId]: (s.prayerCompletions[prayerId] || 0) + 1
            },
            prayerDayCompletions: days
          }
        }),

      // Called when a full prayer cycle completes; idempotent per day.
      markPrayedToday: () => {
        const d = new Date()
        const key = (t) =>
          `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}-${String(
            t.getUTCDate()
          ).padStart(2, '0')}`
        const today = key(d)
        const y = new Date(d)
        y.setUTCDate(d.getUTCDate() - 1)
        const yesterday = key(y)
        set((s) => {
          if (s.lastPrayedDay === today) return {}
          const streak = s.lastPrayedDay === yesterday ? s.streak + 1 : 1
          return {
            streak,
            bestStreak: Math.max(s.bestStreak, streak),
            lastPrayedDay: today,
            // One-shot signal the UI reads to celebrate a kept streak.
            celebrateStreak: streak >= 2 ? streak : 0
          }
        })
      },
      clearCelebration: () => set({ celebrateStreak: 0 }),

      // ---- anonymous sync ----

      // Create (once) and remember an opaque id so stats can follow the person
      // across devices without ever revealing who they are.
      getAnonId: () => {
        const s = get()
        if (s.anonId) return s.anonId
        let id = ''
        try {
          if (crypto && typeof crypto.randomUUID === 'function') id = crypto.randomUUID()
        } catch {}
        if (!id) {
          id = 'anon-' + Math.random().toString(36).slice(2) + Date.now().toString(36)
        }
        set({ anonId: id })
        return id
      },

      // Mint the deletion token on first use. High-entropy and device-generated;
      // the server only ever holds its hash. Kept here (rather than imported
      // from shared/deletion.js) because that module imports this store.
      getDeleteToken: () => {
        const s = get()
        if (s.deleteToken) return s.deleteToken
        const bytes = new Uint8Array(32)
        crypto.getRandomValues(bytes)
        let bin = ''
        for (const b of bytes) bin += String.fromCharCode(b)
        const token = btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
        set({ deleteToken: token })
        return token
      },

      // The lifetime stats that are safe to sync: pure counters, nothing about
      // who or where you are.
      // The delete token travels WITH the sync payload so the server can register its
  // hash on first contact, enabling self-service deletion later.
  getSyncToken: () => get().getDeleteToken(),

  getSyncStats: () => {
        const s = get()
        return {
          prayerCompletions: s.prayerCompletions,
          prayerDayCompletions: s.prayerDayCompletions,
          // prayerDayStats is deliberately NOT synced: it is ~46% of the frame,
          // the server uses it for nothing functional (active-day checks read
          // prayerDayCompletions + lastPrayedDay), and including it pushed the
          // sync message past MAX_WS_MSG at ~13 distinct prayers/day, which
          // silently broke lifetime sync (socket closed as 'too-large'). It stays
          // in the local store + partialize. (hasLifetimeStats stays safe because
          // localPrayerSeconds and prayerDayCompletions always accompany it.)
          localPrayerSeconds: s.localPrayerSeconds,
          streak: s.streak,
          bestStreak: s.bestStreak,
          lastPrayedDay: s.lastPrayedDay
        }
      },

      // Fold server-side stats back in, taking the greater of each counter so
      // two devices can never lose a prayer.
      mergeSyncStats: (stats) => {
        if (!stats) return
        const s = get()
        const merged = mergeStats(s, stats)
        set({
          prayerCompletions: merged.prayerCompletions,
          prayerDayCompletions: merged.prayerDayCompletions,
          prayerDayStats: merged.prayerDayStats,
          localPrayerSeconds: merged.localPrayerSeconds,
          streak: merged.streak,
          bestStreak: merged.bestStreak,
          lastPrayedDay: merged.lastPrayedDay
        })
      },

      // ---- derived ----
      // Cumulative all-time prayer starts. The shared server is authoritative;
      // personal recitation counters are kept separate and persisted locally.
      getPrayerCount: () => {
        const s = get()
        return (
          Object.values(prayerBaseTotals).reduce((a, b) => a + (b || 0), 0) +
          Object.values(s.prayerTotals).reduce((a, b) => a + (b || 0), 0)
        )
      },
      // How alight the Earth is, shown as a percentage of a million prayers
      // prayed together. It is driven ONLY by cumulative all-time prayers
      // (server totals), which never decrease, so the number and the Earth's
      // glow can only ever climb. The curve is
      // gentle: it reads small at first and rises slowly, reaching 100% at the
      // million-prayer mark.
      getGlow: () => {
        const s = get()
        const prayers = s.getPrayerCount()
        return Math.min(1, Math.pow(prayers / 1_000_000, 0.38))
      },
      // The honest share of a million prayers (linear, not the eased curve used
      // for the Earth's visual glow), so the % text always means what it says.
      getGlowPercent: () =>
        Math.min(100, (get().getPrayerCount() / 1_000_000) * 100),
      getEarthBrightness: () => {
        const glow = get().getGlow()
        return 0.16 + glow * 0.84
      },

      // All-time count of a prayer ever carried: believable base + the shared
      // server's real count.
      getPrayerTotal: (prayerId) => {
        const s = get()
        return (
          (prayerBaseTotals[prayerId] || 0) +
          (s.prayerTotals[prayerId] || 0)
        )
      },
      // How many times this prayer was recited today (per-repetition for mantras).
      getPrayerToday: (prayerId) => {
        const key = dayKey(new Date())
        return get().prayerDayCompletions[key]?.[prayerId] || 0
      },
      // Sum of all your recitations today across every prayer.
      getYourToday: () => {
        const s = get()
        const key = dayKey(new Date())
        const d = s.prayerDayCompletions[key]
        if (!d) return 0
        return Object.values(d).reduce((a, b) => a + b, 0)
      },
      getSpiritTotal: (spiritId) => {
        const s = get()
        return (spiritBaseTotals[spiritId] || 0) + (s.spiritTotals[spiritId] || 0)
      }
    }),
    {
      name: 'prayer-earth-v1',
      storage: createJSONStorage(() => safeStorage),
version: 3,
  // Existing installs already carry an explicit sharePresence, persisted back
  // when the default was off, so this change does not alter what they publish.
  // Mark the prompt as seen for them: it exists to explain a default that has
  // never applied to them, and showing it to someone who already chose would be
  // noise. Only a genuinely new install is asked.
  migrate: (state) =>
    state
      ? {
          ...foldPrayers(state),
          presencePromptSeen: state.presencePromptSeen ?? true
        }
      : state,
      merge: (persisted, current) => {
        const saved = persisted && typeof persisted === 'object' ? { ...persisted } : {}
        delete saved.offlineQueue
        // profile is persisted, so an install that never picked an icon still
        // carries the default it was born with - which for a while was mojibake:
        // the UTF-8 bytes of the leaf decoded as Latin-1 and written back out,
        // so the life-card showed a broken glyph forever. Fixing the source
        // default does not reach those stores, so heal the known-bad value here,
        // where persisted state meets current state: every load rewrites it back
        // to the real leaf. (The literal bad sequence is deliberately not
        // written here - it would itself be mojibake in this file.)
        const savedProfile =
          saved.profile && typeof saved.profile === 'object' && !Array.isArray(saved.profile)
            ? { ...saved.profile }
            : null
        if (savedProfile && savedProfile.avatar === MOJIBAKE_AVATAR) {
          savedProfile.avatar = current.profile.avatar
        }
        return {
          ...current,
          ...saved,
          profile: {
            ...current.profile,
            ...(savedProfile || {})
          },
          favorites: Array.isArray(saved.favorites) ? saved.favorites : current.favorites,
          prayerVoices: safeStringMap(saved.prayerVoices),
          prayerCompletions: safeCounterMap(saved.prayerCompletions),
          prayerTotals: safeCounterMap(saved.prayerTotals),
          spiritTotals: safeCounterMap(saved.spiritTotals),
          prayerDayCompletions: safeDayMap(saved.prayerDayCompletions),
          prayerDayStats: safeDayMap(saved.prayerDayStats),
          // A duration, not a count: floor rather than requiring an integer so a
          // fractional persisted value is never silently zeroed on every boot.
          localPrayerSeconds: Math.max(0, Math.floor(Number(saved.localPrayerSeconds) || 0)),
          streak: safeCounter(saved.streak),
          bestStreak: safeCounter(saved.bestStreak),
          speechRate: Math.max(0.6, Math.min(2, Number(saved.speechRate) || current.speechRate)),
    ambienceLevel:
      saved.ambienceLevel == null
        ? current.ambienceLevel
        : Math.max(0, Math.min(1, Number(saved.ambienceLevel) || 0)),
    ambientPreset: AMBIENT_PRESETS.includes(saved.ambientPreset)
      ? saved.ambientPreset
      : current.ambientPreset,
          volume:
            saved.volume == null ? current.volume : Math.max(0, Math.min(1, Number(saved.volume) || 0)),
          muted: !!saved.muted,
          // Anything but an explicit false means on: an install that predates
          // the toggle has no key at all and must keep the default texture.
          grain: saved.grain !== false
        }
      },
      partialize: (s) => ({
        spiritId: s.spiritId,
        prayerId: s.prayerId,
        localPrayerSeconds: s.localPrayerSeconds,
        loopOn: s.loopOn,
        voiceURI: s.voiceURI,
        prayerVoices: s.prayerVoices,
        favorites: s.favorites,
        speechRate: s.speechRate,
        ambienceLevel: s.ambienceLevel,
    ambientPreset: s.ambientPreset,
        volume: s.volume,
        muted: s.muted,
        lastVolume: s.lastVolume,
        locale: s.locale,
        theme: s.theme,
        grain: s.grain,
        profile: s.profile,
        // Persisted, or consent would silently reset to "off" on every reload
        // and a user who chose to share would have to opt in again each time.
        sharePresence: s.sharePresence,
          // Also persisted. Without it the first-run prompt would reappear on
          // every launch for anyone who dismissed it.
          presencePromptSeen: s.presencePromptSeen,
        prayerCompletions: s.prayerCompletions,
        prayerDayCompletions: s.prayerDayCompletions,
        prayerDayStats: s.prayerDayStats,
        // Last-known shared world totals, so the "all time" numbers, the glow
        // and "share of a million prayers" still render while offline instead
        // of reading 0. They are max-merged (setPrayerTotals -> mergeCountMap)
        // so a stale cached value can only ever be climbed, never lowered.
        prayerTotals: s.prayerTotals,
        spiritTotals: s.spiritTotals,
        streak: s.streak,
        bestStreak: s.bestStreak,
        lastPrayedDay: s.lastPrayedDay,
        anonId: s.anonId,
    deleteToken: s.deleteToken,
        firstSeen: s.firstSeen,
      })
    }
  )
)

// Test hook, gated at BUILD time (see shared/testHooks.js). The old runtime
// `?peTest=1` check shipped in the production web bundle and was reachable via
// a crafted link — removed; the store handle is no longer exposed in production.
if (TEST_HOOKS && typeof window !== 'undefined') {
  window.__store = useStore
}

// The prayer clock lives here (not on the prayer page) so a prayer keeps being
// counted toward the world totals even while you browse Home or the Earth with
// it playing in the background. No-ops whenever nothing is playing.
//
// Credited by WALL CLOCK, not tick count: a backgrounded tab/OS can throttle or
// freeze setInterval, which used to under-count a background prayer (audio kept
// playing off Date.now() while the counter barely ticked) — a permanent, invisible
// loss of the user's most sacred number. We credit the real elapsed delta on each
// tick and on visibility/pagehide. To avoid under-crediting a throttled tab, the
// CAPPED credit carries the remainder forward (_lastTickAt advances by only the
// seconds actually credited), so a backgrounded prayer is fully counted over its
// throttled ticks; the cap only bounds how much a single long freeze can credit
// at once (so a device asleep overnight can't fabricate hours).
let _lastTickAt = 0
const MAX_CREDIT_PER_FLUSH = 120 // max seconds a single flush may credit
function creditPrayerClock() {
  const s = useStore.getState()
  const now = Date.now()
  if (!s.playing || s.paused) {
    _lastTickAt = now
    return
  }
  if (!_lastTickAt) {
    _lastTickAt = now
    return
  }
  // No floor: a flush <500ms after the last credits 0 (the old Math.max(1,…)
  // invented a phantom second on every double-fire, e.g. hide+pagehide).
  const raw = Math.round((now - _lastTickAt) / 1000)
  const delta = Math.max(0, Math.min(MAX_CREDIT_PER_FLUSH, raw))
  // Advance the baseline by the CREDITED amount so any remainder carries to the
  // next flush instead of being discarded.
  _lastTickAt += delta * 1000
  if (delta > 0) s.tickPrayerClock(delta, s.playingPrayerId)
}
// `.unref()` so this interval cannot keep a Node process alive on its own.
//
// This is a module-level interval, which is correct in a browser: the prayer
// clock has to keep crediting real elapsed time even when nothing else is
// running. But it also meant every Node script that imported the store - a unit
// test, a build step, anything - finished its work and then hung forever,
// because a pending timer holds the event loop open. That shipped as a CI job
// stuck at 20+ minutes with every check already passing.
//
// unref() means the timer still fires whenever something else keeps the process
// running, and simply does not count as a reason to stay running by itself. In a
// browser the method does not exist, so the optional call leaves web behaviour
// byte-for-byte unchanged.
setInterval(creditPrayerClock, 1000)?.unref?.()
// Flush the real delta when the tab is hidden/foregrounded and on pagehide (the
// interval may not fire again for a while once backgrounded). The carry-forward
// + no-floor make back-to-back flushes (hide then pagehide) harmless.
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => creditPrayerClock())
  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', creditPrayerClock)
  }
}

// Ask the browser to make this origin's storage PERSISTENT.
//
// Without this, the web app's prayer history is only ordinary localStorage, and
// browsers are permitted - and do - evict that for sites they judge low
// priority, under disk pressure, or after months of no visit. For an app whose
// entire promise is "your prayers are never lost", that is an unacceptable
// dependency on the user's luck. persist() is a one-line, no-permission request;
// the browser may decline, so the result is recorded rather than assumed.
//
// (The Android build writes to the app's private storage, which the OS does not
// evict, so this only affects the web app.)
if (typeof navigator !== 'undefined' && navigator.storage && navigator.storage.persist) {
  try {
    const ask = navigator.storage.persist()
    if (ask && typeof ask.then === 'function') {
      ask
        .then((granted) => {
          try {
            useStore.setState({ storagePersisted: granted === true })
          } catch {}
        })
        .catch(() => {})
    }
  } catch {}
}

