import React, { useRef } from 'react'
import { useBackdropCanvas, fitCanvas } from './useBackdropCanvas.js'
import { mulberry } from './mulberry.js'

// A mystical night backdrop, deep indigo space, drifting nebula glows,
// aurora veils, twinkling stars, a soft glowing orb, and rising motes of light.

const NEBULA_HUES = ['214,120,255', '80,220,255', '255,190,110', '150,120,255', '70,255,200']
const VEIL_COLORS = ['rgba(110,255,200,ALPHA)', 'rgba(150,130,255,ALPHA)', 'rgba(255,210,120,ALPHA)']

const rnd = mulberry(777)
const stars = Array.from({ length: 420 }, () => ({
  x: rnd(),
  y: rnd() * 0.72,
  r: rnd() < 0.12 ? 1.8 : 0.7 + rnd() * 0.8,
  tw: 0.3 + rnd() * 1.2,
  ph: rnd() * Math.PI * 2,
  warm: rnd() < 0.18
}))
const nebula = Array.from({ length: 7 }, (_, i) => ({
  x: rnd(),
  y: 0.1 + rnd() * 0.7,
  r: 0.24 + rnd() * 0.34,
  hue: NEBULA_HUES[i % NEBULA_HUES.length],
  // 2026-12-21: the old 0.08-0.18 alphas made every layer read as haze.
  // Raised to 0.16-0.32 so the nebulae have edges without losing the
  // dreamy feel (the aurora veils below stay translucent over them).
  alpha: 0.16 + rnd() * 0.16,
  drift: 0.005 + rnd() * 0.012,
  ph: rnd() * Math.PI * 2
}))
const veils = Array.from({ length: 4 }, (_, i) => ({
  y: 0.1 + i * 0.14,
  amp: 0.05 + rnd() * 0.035,
  freq: 1.8 + rnd() * 1.6,
  speed: 0.05 + rnd() * 0.06,
  ph: rnd() * Math.PI * 2,
  color: VEIL_COLORS[i % VEIL_COLORS.length]
}))
const motes = Array.from({ length: 70 }, () => ({
  x: rnd(),
  y: rnd(),
  r: 0.5 + rnd() * 1.5,
  vy: 0.008 + rnd() * 0.02,
  sway: 0.4 + rnd() * 0.9,
  ph: rnd() * Math.PI * 2
}))
const rnd2 = mulberry(1234)
const gold = Array.from({ length: 5 }, () => ({
  x: rnd2(),
  y: 0.18 + rnd2() * 0.5,
  r: 0.16 + rnd2() * 0.2,
  ph: rnd2() * Math.PI * 2
}))
// 2026-12-21: a focal object. The old single orb was 0.055h and very soft,
// so this theme read as a flat wash next to Space's shaded planets and
// ring. Mystic keeps its own voice - a violet-lit moon over aurora veils,
// no ring - but now has a bright, structured centre of attention.
const moon = { x: 0.78, y: 0.3, r: 0.085 }
// 2026-12-30: a small stand of glowing moon-flowers along the lower edge, so
// the home backdrop has something living to anchor its bottom. Own seed so
// stars/nebulae/veils/motes keep their exact layouts; 9 blooms with bounded
// radial halos and plain ellipses, no extra full-screen blend pass.
const rnd3 = mulberry(5150)
const flowers = Array.from({ length: 9 }, () => ({
  x: 0.06 + rnd3() * 0.88,
  y: 0.84 + rnd3() * 0.13,
  r: 0.012 + rnd3() * 0.012,
  ph: rnd3() * Math.PI * 2,
  warm: rnd3() < 0.4
}))

function drawMystic(ctx, dpr, t, reduced, size) {
  const { w, h } = size
  fitCanvas(ctx.canvas, w, h, dpr)
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, w, h)

  const g = ctx.createLinearGradient(0, 0, 0, h)
  g.addColorStop(0, '#04050d')
  g.addColorStop(0.35, '#0a0d28')
  g.addColorStop(0.62, '#121249')
  g.addColorStop(0.82, '#1d1550')
  g.addColorStop(1, '#241a45')
  ctx.fillStyle = g
  ctx.fillRect(0, 0, w, h)

  const haze = ctx.createLinearGradient(0, h * 0.4, 0, h)
  haze.addColorStop(0, 'rgba(150,120,255,0)')
  haze.addColorStop(1, 'rgba(150,120,255,0.23)')
  ctx.fillStyle = haze
  ctx.fillRect(0, h * 0.4, w, h * 0.6)

  const eq = ctx.createLinearGradient(0, 0, 0, h)
  eq.addColorStop(0, 'rgba(120,220,255,0.05)')
  eq.addColorStop(0.5, 'rgba(150,120,255,0.04)')
  eq.addColorStop(1, 'rgba(255,190,120,0.06)')
  ctx.fillStyle = eq
  ctx.fillRect(0, 0, w, h)

  ctx.globalCompositeOperation = 'screen'
  for (const nb of nebula) {
    const nx = (nb.x + Math.sin(t * nb.drift + nb.ph) * 0.045) * w
    const ny = nb.y * h
    const nr = nb.r * Math.min(w, h) * 1.2
    const cg = ctx.createRadialGradient(nx, ny, 0, nx, ny, nr)
    cg.addColorStop(0, `rgba(${nb.hue},${nb.alpha})`)
    cg.addColorStop(1, 'rgba(0,0,0,0)')
    ctx.fillStyle = cg
    ctx.fillRect(0, 0, w, h)
  }
  // a soft golden low-glow at the bottom for warmth beneath the deep space
  const lowGlow = ctx.createRadialGradient(w * 0.5, h * 1.05, 0, w * 0.5, h * 1.05, h * 0.7)
  lowGlow.addColorStop(0, 'rgba(255,200,130,0.22)')
  lowGlow.addColorStop(1, 'rgba(0,0,0,0)')
  ctx.fillStyle = lowGlow
  ctx.fillRect(0, 0, w, h)

  for (const v of veils) {
    const base = v.y * h
    const amp = v.amp * h
    ctx.beginPath()
    ctx.moveTo(-10, h)
    const step = 50
    for (let x = -10; x <= w + step; x += step) {
      ctx.lineTo(x, base + Math.sin(x * 0.004 * v.freq + t * v.speed + v.ph) * amp)
    }
    ctx.lineTo(w + 10, h)
    ctx.closePath()
    ctx.fillStyle = v.color.replace('ALPHA', '0.2')
    ctx.fill()
  }
  ctx.globalCompositeOperation = 'source-over'

  for (const s of stars) {
    const tw = reduced ? 0.6 : 0.3 + 0.7 * (0.5 + 0.5 * Math.sin(t * s.tw + s.ph))
    const col = s.warm ? '255,236,200' : '235,240,255'
    ctx.fillStyle = `rgba(${col},${tw * 0.95})`
    ctx.beginPath()
    ctx.arc(s.x * w, s.y * h, s.r, 0, Math.PI * 2)
    ctx.fill()
  }

  // The focal moon: a bright edge and a shaded limb give the eye something
  // to land on, and its halo picks up both the violet nebulae and the warm
  // horizon. Screen for the halo, source-over for the solid body.
  const mx = moon.x * w
  const my = moon.y * h
  const mr = moon.r * Math.min(w, h)
  ctx.globalCompositeOperation = 'screen'
  const halo = ctx.createRadialGradient(mx, my, mr * 0.5, mx, my, mr * 4)
  halo.addColorStop(0, 'rgba(190,160,255,0.55)')
  halo.addColorStop(0.4, 'rgba(255,205,140,0.18)')
  halo.addColorStop(1, 'rgba(0,0,0,0)')
  ctx.fillStyle = halo
  ctx.fillRect(0, 0, w, h)
  ctx.globalCompositeOperation = 'source-over'
  const body = ctx.createRadialGradient(mx - mr * 0.35, my - mr * 0.35, mr * 0.1, mx, my, mr)
  body.addColorStop(0, '#fff6e6')
  body.addColorStop(0.45, '#cdb6ff')
  body.addColorStop(1, '#2b1c55')
  ctx.fillStyle = body
  ctx.beginPath()
  ctx.arc(mx, my, mr, 0, Math.PI * 2)
  ctx.fill()
  ctx.strokeStyle = 'rgba(255,220,160,0.35)'
  ctx.lineWidth = 1.2
  ctx.stroke()

  // soft floating golden glows
  ctx.globalCompositeOperation = 'screen'
  for (const gl of gold) {
    const gx = (gl.x + Math.sin(t * 0.03 + gl.ph) * 0.02) * w
    const gy = gl.y * h
    const gr = gl.r * Math.min(w, h) * 0.7
    const gg = ctx.createRadialGradient(gx, gy, 0, gx, gy, gr)
    gg.addColorStop(0, 'rgba(255,220,160,0.10)')
    gg.addColorStop(1, 'rgba(0,0,0,0)')
    ctx.fillStyle = gg
    ctx.fillRect(0, 0, w, h)
  }
  ctx.globalCompositeOperation = 'source-over'

  const ox = w * 0.3
  const oy = h * 0.2
  const or = h * 0.055
  ctx.globalCompositeOperation = 'screen'
  const og = ctx.createRadialGradient(ox, oy, 0, ox, oy, or * 7)
  og.addColorStop(0, 'rgba(235,225,205,0.8)')
  og.addColorStop(0.35, 'rgba(205,190,255,0.18)')
  og.addColorStop(1, 'rgba(255,255,255,0)')
  ctx.fillStyle = og
  ctx.fillRect(0, 0, w, h)
  ctx.globalCompositeOperation = 'source-over'
  const core = ctx.createRadialGradient(ox - or * 0.25, oy - or * 0.25, 0, ox, oy, or)
  core.addColorStop(0, '#fff6e0')
  core.addColorStop(1, 'rgba(220,210,255,0.5)')
  ctx.fillStyle = core
  ctx.beginPath()
  ctx.arc(ox, oy, or, 0, Math.PI * 2)
  ctx.fill()

  // Moon-flowers at the bottom: a soft glow, a curved stem and five petals
  // per bloom. Sway is one sin() each; all drawing is bounded to the lower
  // ~20% of the canvas and the composite is restored before the motes.
  for (const f of flowers) {
    const fx = f.x * w + Math.sin(t * 0.4 + f.ph) * 3
    const fy = f.y * h
    const fr = f.r * Math.min(w, h)
    const tint = f.warm ? '255,225,170' : '205,185,255'
    ctx.globalCompositeOperation = 'screen'
    const halo = ctx.createRadialGradient(fx, fy, 0, fx, fy, fr * 3.2)
    halo.addColorStop(0, `rgba(${tint},0.26)`)
    halo.addColorStop(1, `rgba(${tint},0)`)
    ctx.fillStyle = halo
    ctx.fillRect(fx - fr * 3.2, fy - fr * 3.2, fr * 6.4, fr * 6.4)
    ctx.globalCompositeOperation = 'source-over'
    ctx.strokeStyle = 'rgba(120, 150, 130, 0.28)'
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(fx, fy + fr * 0.3)
    ctx.quadraticCurveTo(fx + fr * 0.2, fy + fr * 1.8, fx - fr * 0.1, h)
    ctx.stroke()
    ctx.fillStyle = `rgba(${tint},${reduced ? 0.28 : 0.2 + 0.1 * (0.5 + 0.5 * Math.sin(t * 0.9 + f.ph))})`
    for (let p = 0; p < 5; p++) {
      const a = (p / 5) * Math.PI * 2 + t * 0.08
      ctx.beginPath()
      ctx.ellipse(fx + Math.cos(a) * fr * 0.55, fy + Math.sin(a) * fr * 0.55, fr * 0.65, fr * 0.32, a, 0, Math.PI * 2)
      ctx.fill()
    }
    ctx.fillStyle = 'rgba(255, 250, 230, 0.55)'
    ctx.beginPath()
    ctx.arc(fx, fy, fr * 0.24, 0, Math.PI * 2)
    ctx.fill()
  }

  for (const m of motes) {
    const yy = ((m.y - t * m.vy) % 1 + 1) % 1
    const xx = m.x + Math.sin(t * m.sway + m.ph) * 0.012
    const a = reduced ? 0.3 : 0.25 + 0.4 * (0.5 + 0.5 * Math.sin(t * 1.4 + m.ph * 3))
    ctx.fillStyle = `rgba(230,220,255,${a})`
    ctx.beginPath()
    ctx.arc(xx * w, yy * h, m.r, 0, Math.PI * 2)
    ctx.fill()
  }
}

export default function MysticBackdrop() {
  const ref = useRef(null)
  useBackdropCanvas(ref, drawMystic)
  return <canvas ref={ref} className="mystic-backdrop" aria-hidden="true" />
}
