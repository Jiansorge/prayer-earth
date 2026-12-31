import React, { useRef } from 'react'
import { useBackdropCanvas, fitCanvas } from './useBackdropCanvas.js'
import { mulberry } from './mulberry.js'

// A deep ocean backdrop, navy-to-teal water, shafts of light from above,
// gentle wave layers, drifting bioluminescent sparks, and rising bubbles.

const rnd = mulberry(888)
const sparks = Array.from({ length: 70 }, () => ({
  x: rnd(),
  y: rnd(),
  r: 0.5 + rnd() * 1.6,
  vy: 0.006 + rnd() * 0.02,
  ph: rnd() * Math.PI * 2
}))
const bubbles = Array.from({ length: 28 }, () => ({
  x: rnd(),
  y: rnd(),
  r: 1 + rnd() * 2.8,
  vy: 0.01 + rnd() * 0.035
}))
const rays = Array.from({ length: 7 }, () => ({
  x: rnd(),
  w: 0.05 + rnd() * 0.08,
  tilt: -0.25 + rnd() * 0.5
}))
const fish = Array.from({ length: 8 }, () => ({
  x: rnd(),
  y: 0.4 + rnd() * 0.4,
  v: 0.006 + rnd() * 0.012,
  s: 0.5 + rnd() * 0.8,
  ph: rnd() * Math.PI * 2
}))
const rnd2 = mulberry(4321)
const deep = Array.from({ length: 5 }, () => ({
  x: rnd2(),
  y: 0.2 + rnd2() * 0.6,
  r: 0.2 + rnd2() * 0.3,
  hue: rnd2() < 0.5 ? '80,200,255' : '60,255,210',
  ph: rnd2() * Math.PI * 2
}))
// 2026-12-30: a few soft sea-fans / kelp along the lower edge so the home
// ocean has a quiet foreground. Own seed keeps deep/rays/bubbles/fish/sparks
// unchanged; bounded to the bottom ~14%, no per-frame allocations.
const rnd3 = mulberry(9761)
const seaFans = Array.from({ length: 7 }, () => ({
  x: 0.04 + rnd3() * 0.92,
  h: 0.06 + rnd3() * 0.08,
  lean: (rnd3() - 0.5) * 0.04,
  ph: rnd3() * Math.PI * 2
}))

function drawOcean(ctx, dpr, t, reduced, size) {
  const { w, h } = size
  fitCanvas(ctx.canvas, w, h, dpr)
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, w, h)

  const g = ctx.createLinearGradient(0, 0, 0, h)
  g.addColorStop(0, '#041523')
  g.addColorStop(0.45, '#082b42')
  g.addColorStop(1, '#0c3c50')
  ctx.fillStyle = g
  ctx.fillRect(0, 0, w, h)

  // drifting deep-water bioluminescent glows for richness
  ctx.globalCompositeOperation = 'screen'
  for (const d of deep) {
    const dx = (d.x + Math.sin(t * 0.02 + d.ph) * 0.02) * w
    const dy = d.y * h
    const dr = d.r * Math.min(w, h)
    const dg = ctx.createRadialGradient(dx, dy, 0, dx, dy, dr)
    dg.addColorStop(0, `rgba(${d.hue},0.07)`)
    dg.addColorStop(1, 'rgba(0,0,0,0)')
    ctx.fillStyle = dg
    ctx.fillRect(0, 0, w, h)
  }
  ctx.globalCompositeOperation = 'source-over'

  // a soft moon with a wide pale halo above the water
  const mx = w * 0.28
  const my = h * 0.26
  const moonHalo = ctx.createRadialGradient(mx, my, 0, mx, my, w * 0.2)
  moonHalo.addColorStop(0, 'rgba(200,225,255,0.14)')
  moonHalo.addColorStop(1, 'rgba(0,0,0,0)')
  ctx.fillStyle = moonHalo
  ctx.fillRect(mx - w * 0.2, my - w * 0.2, w * 0.4, w * 0.4)
  ctx.fillStyle = 'rgba(225,238,255,0.9)'
  ctx.beginPath()
  ctx.arc(mx, my, w * 0.022, 0, Math.PI * 2)
  ctx.fill()

  ctx.globalCompositeOperation = 'screen'
  for (const r of rays) {
    ctx.save()
    ctx.translate(r.x * w, 0)
    ctx.rotate(r.tilt)
    const lg = ctx.createLinearGradient(0, 0, 0, h)
    lg.addColorStop(0, 'rgba(190,230,255,0.10)')
    lg.addColorStop(1, 'rgba(190,230,255,0)')
    ctx.fillStyle = lg
    ctx.fillRect(-r.w * w * 0.5, 0, r.w * w, h * 1.2)
    ctx.restore()
  }

  for (let layer = 0; layer < 4; layer++) {
    const yy = h * (0.55 + layer * 0.13)
    const amp = (0.008 + layer * 0.003) * h
    const speed = 0.5 + layer * 0.2
    const alpha = 0.05 + layer * 0.02
    ctx.strokeStyle = `rgba(160,220,235,${alpha})`
    ctx.lineWidth = 1.2
    ctx.beginPath()
    for (let x = 0; x <= w; x += 6) {
      const y = yy + Math.sin(x * 0.006 + t * speed + layer) * amp
      if (x === 0) ctx.moveTo(x, y)
      else ctx.lineTo(x, y)
    }
    ctx.stroke()
  }
  ctx.globalCompositeOperation = 'source-over'

  for (const b of bubbles) {
    const yy = ((b.y - t * b.vy) % 1 + 1) % 1
    ctx.strokeStyle = 'rgba(200,235,245,0.25)'
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.arc(b.x * w, yy * h, b.r, 0, Math.PI * 2)
    ctx.stroke()
  }

  // tiny fish silhouettes drifting through the middle water
  ctx.fillStyle = 'rgba(190,235,245,0.22)'
  for (const f of fish) {
    // 2026-12-21: the tail is drawn on the RIGHT of the body, so these fish
    // face left - but `+ t * f.v` moved them right, which is why they looked
    // like they were swimming backwards. They now travel right-to-left, the
    // way they face. JS `%` keeps a negative remainder, so wrap into
    // [0, 1.2) before the -0.1 offscreen offset or they jump at the edge.
    const fx = ((((f.x - t * f.v) % 1.2) + 1.2) % 1.2 - 0.1) * w
    const fy = f.y * h + Math.sin(t * 0.6 + f.ph) * 4
    const s = f.s * w * 0.006
    ctx.beginPath()
    ctx.ellipse(fx, fy, s, s * 0.5, 0, 0, Math.PI * 2)
    ctx.fill()
    ctx.beginPath()
    ctx.moveTo(fx + s, fy)
    ctx.lineTo(fx + s * 1.7, fy - s * 0.5)
    ctx.lineTo(fx + s * 1.7, fy + s * 0.5)
    ctx.closePath()
    ctx.fill()
  }

  // Soft sea-fans along the bottom: a dark silhouette with a faint
  // bioluminescent tip, swaying slowly. Bounded to the lower edge, no new
  // canvases or per-frame arrays.
  for (const f of seaFans) {
    const bx = f.x * w
    const fh = f.h * h
    const sway = Math.sin(t * 0.5 + f.ph) * 6
    const tipX = bx + f.lean * w + sway
    const tipY = h - fh
    ctx.strokeStyle = 'rgba(8, 36, 48, 0.55)'
    ctx.lineWidth = 2
    ctx.beginPath()
    ctx.moveTo(bx, h)
    ctx.quadraticCurveTo(bx + f.lean * w + sway * 0.4, h - fh * 0.6, tipX, tipY)
    ctx.stroke()
    ctx.fillStyle = 'rgba(120, 235, 215, 0.24)'
    ctx.beginPath()
    ctx.arc(tipX, tipY, 2.2, 0, Math.PI * 2)
    ctx.fill()
  }

  ctx.globalCompositeOperation = 'screen'
  for (const s of sparks) {
    const yy = ((s.y - t * s.vy) % 1 + 1) % 1
    const a = reduced ? 0.3 : 0.25 + 0.4 * (0.5 + 0.5 * Math.sin(t * 1.2 + s.ph))
    ctx.fillStyle = `rgba(140,240,220,${a})`
    ctx.beginPath()
    ctx.arc(s.x * w, yy * h, s.r, 0, Math.PI * 2)
    ctx.fill()
  }
  ctx.globalCompositeOperation = 'source-over'
}

export default function OceanBackdrop() {
  const ref = useRef(null)
  useBackdropCanvas(ref, drawOcean)
  return <canvas ref={ref} className="ocean-backdrop" aria-hidden="true" />
}
