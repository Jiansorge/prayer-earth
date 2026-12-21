// Shared list of selectable ambient beds. Kept in its own module so both the
// store (which validates the persisted value) and the audio engine (which
// builds it) can import it without a cycle. This is also the order both
// pickers render (SoundControls maps it directly), so reorder here changes
// every menu at once.
//
// 2026-12-21, requested order: the four "somewhere" beds first (temple,
// space, ocean, forest), Night Rain next, then the two personal beds
// (Reiki Drift, Warming Pad) last. Temple stays the default bed for a new
// user and is now the first chip, which matches that story.
export const AMBIENT_PRESETS = [
  'temple',
  'space',
  'ocean',
  'forest',
  'rain',
  'reiki',
  'warm'
]

// Temple Bowl: near-silence under rare, resonant strikes. It is the quietest of
// the seven and the one people reach for when the others feel like too much, so
// it is what a new user gets before they have found the slider.
export const DEFAULT_AMBIENT_PRESET = 'temple'
