// Split `git diff` output into one patch per topic, so three unrelated fixes
// that share two files can land as three commits instead of one lump.
//
// Usage: node scripts/split-diff.mjs <file> <width|stars|backdrop>
// Prints the patch for that topic on stdout (nothing if it has no hunks).
//
// Topic is decided per hunk, in priority order: the scroll-gate work is
// recognised first because its own comments quote `.is-scrolling
// .prayer-stage`, which would otherwise read as the arrow-gate topic.
import { execFileSync } from 'node:child_process'

const [, , file, topic] = process.argv
if (!file || !topic) {
  console.error('usage: split-diff.mjs <file> <width|stars|backdrop>')
  process.exit(2)
}

const diff = execFileSync('git', ['diff', '--', file], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
const lines = diff.split('\n')
const firstHunk = lines.findIndex((l) => l.startsWith('@@'))
if (firstHunk < 0) process.exit(0)

const header = lines.slice(0, firstHunk)
const chunks = []
let cur = null
for (const l of lines.slice(firstHunk)) {
  if (l.startsWith('@@')) {
    if (cur) chunks.push(cur)
    cur = [l]
  } else if (cur) {
    cur.push(l)
  }
}
if (cur) chunks.push(cur)

const topicOf = (chunk) => {
  const body = chunk.join('\n')
  if (/is-scrolling|pausedRule|animation-play-state|sparkles pause|screen-blended sky|glow field stops|fireflies pause/.test(body)) {
    return 'stars'
  }
  if (/SIL_FRAG|CLOUD_FRAG|uHasMask|uMaskTex|buildLandMaskCanvas|cloud shell|0\.003 ghost|_publishMask|mask it samples/.test(body)) {
    return 'backdrop'
  }
  if (/prayer-edge|prayer-stage|min-width: 1080px|100% - 144px|margin arrows|iPad in landscape|disc it holds|real target|chooser-arrow/.test(body)) {
    return 'width'
  }
  return null
}

const kept = chunks.filter((c) => topicOf(c) === topic)
if (!kept.length) process.exit(0)
process.stdout.write(header.join('\n') + '\n' + kept.map((c) => c.join('\n')).join('\n') + '\n')
