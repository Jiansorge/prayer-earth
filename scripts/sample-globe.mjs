// Colour of the bright (land) pixels in a globe screenshot, so the static path
// can be compared with the live one in numbers instead of by squinting at two
// PNGs of different sizes. The threshold is the image's own 70th luma
// percentile, so a dimmer render is not mistaken for "no land".
//
// Usage: node scripts/sample-globe.mjs .shots/globe-ipad-static.png [.shots/globe-ipad-live.png]
import sharp from 'sharp'

for (const file of process.argv.slice(2)) {
  const { data, info } = await sharp(file).raw().toBuffer({ resolveWithObject: true })
  const { width, height, channels } = info
  const lumas = new Uint8Array(width * height)
  for (let i = 0; i < width * height; i++) {
    lumas[i] =
      0.299 * data[i * channels] + 0.587 * data[i * channels + 1] + 0.114 * data[i * channels + 2]
  }
  const sorted = Uint8Array.from(lumas).sort()
  const cut = sorted[Math.floor(sorted.length * 0.7)]
  let n = 0
  const sum = [0, 0, 0]
  for (let i = 0; i < width * height; i++) {
    if (lumas[i] < cut) continue
    sum[0] += data[i * channels]
    sum[1] += data[i * channels + 1]
    sum[2] += data[i * channels + 2]
    n++
  }
  const avg = sum.map((v) => Math.round(v / n))
  const hex = avg.map((v) => v.toString(16).padStart(2, '0')).join('')
  console.log(
    `${file}  ${width}x${height}  cut=${cut}  land avg=(${avg.join(', ')})  #${hex}  ` +
      `green-lead=${avg[1] - avg[0]}  blue-lead=${avg[2] - avg[0]}`
  )
}
