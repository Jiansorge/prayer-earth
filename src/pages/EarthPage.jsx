import React, { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { useStore } from '../store.js'
import { EarthScene, supportsWebGL2 } from '../three/EarthScene.js'
import { useT } from '../i18n.js'
import StaticEarth from '../components/StaticEarth.jsx'

const WorldFeed = lazy(() => import('../components/WorldFeed.jsx'))

export default function EarthPage() {
  const mountRef = useRef(null)
  const sceneRef = useRef(null)
  const [webglFail, setWebglFail] = useState(false)
  const [ready, setReady] = useState(false)
  const glowPct = useStore((s) => s.getGlowPercent())
  const fmtPct = (p) =>
    p >= 1 ? Math.round(p) : p >= 0.1 ? p.toFixed(1) : p.toFixed(2)
  const people = useStore((s) => s.peoplePraying)
  const totalSeconds = useStore((s) => s.totalPrayerSeconds)
  const connected = useStore((s) => s.connected)
  const lights = useStore((s) => s.lights)
  const lightSpirits = useStore((s) => s.lightSpirits)
  const youLoc = useStore((s) => s.youLoc)
  const grain = useStore((s) => s.grain)
  const t = useT()

  useEffect(() => {
    let scene = null
    // Once we have failed over there is nothing left to create, and re-entering
    // would try again on a canvas that is no longer in the tree.
    if (webglFail) return undefined
    if (!supportsWebGL2()) {
      setWebglFail(true)
      return undefined
    }
    try {
      scene = new EarthScene(mountRef.current, {
        onReady: () => setReady(true),
        onError: () => setWebglFail(true),
        onContextLost: () => setWebglFail(true)
      })
      sceneRef.current = scene
      scene.setGlow(useStore.getState().getGlow())
      scene.setLights(useStore.getState().lights, useStore.getState().lightSpirits)
      scene.setGrain(useStore.getState().grain)
    } catch {
      setWebglFail(true)
      setReady(true)
    }
    return () => {
      if (scene) scene.dispose()
      sceneRef.current = null
    }
    // webglFail is a dep on purpose. When WebGL fails, this effect calls
    // setWebglFail(true), which swaps <EarthScene> for <StaticEarth> - but a
    // state change is not an unmount, so with [] here the cleanup never ran. The
    // scene stayed alive with a detached canvas, a self-rescheduling
    // requestAnimationFrame calling renderer.render() at 60fps, a live GL
    // context and every geometry still uploaded. EarthBackdrop.jsx has always
    // had `failed` in its deps for exactly this reason.
  }, [webglFail])

  useEffect(() => {
    const scene = sceneRef.current
    if (!scene) return
    scene.setGlow(useStore.getState().getGlow())
    scene.setLights(lights, lightSpirits)
    scene.setMood(people, totalSeconds, useStore.getState().getPrayerCount())
    scene.setYouLoc(youLoc)
    scene.setGrain(grain)
  }, [glowPct, lights, lightSpirits, people, totalSeconds, youLoc, grain])

  if (webglFail) {
    return (
      <div className="view earth-view">
        <StaticEarth />
        <div className="earth-vignette" />
        <div className="earth-hud">
          <div className="eh-top fade-in">
            <h1>{t('earth.title')}</h1>
            <p>{t('earth.sub')}</p>
          </div>
          <div className="eh-bottom fade-in">
            <div className="eh-glow-pct">{fmtPct(glowPct)}%</div>
            <div className="eh-glow-label">{t('meter.toMillion')}</div>
            <div className="eh-caption">
              {connected ? t('earth.soulsNow', { n: people }) : t('earth.quietCompany')}
            </div>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="view earth-view">
      <div ref={mountRef} className="earth-canvas" role="img" aria-label={t('earth.title')} />
      {!ready && (
        <div className="earth-loading-overlay">
          <div className="earth-loading-inner">
            <img className="earth-loading-icon" src="/icons/icon-prayer-128.webp" srcSet="/icons/icon-prayer-128.webp 128w, /icons/icon-prayer-256.webp 256w" sizes="104px" alt="" />
            <p className="subtitle">{t('earth.loading')}</p>
          </div>
        </div>
      )}
      <div className="earth-vignette" />
      <div className="earth-hud">
        <div className="eh-top fade-in">
          <h1>{t('earth.title')}</h1>
          <p>{t('earth.sub')}</p>
        </div>
        <div className="eh-bottom fade-in">
          <div className="eh-glow-pct">{fmtPct(glowPct)}%</div>
          <div className="eh-glow-label">{t('meter.toMillion')}</div>
          <div className="eh-caption">
            {connected
              ? people === 1
                ? t('earth.soulNow', { n: people })
                : t('earth.soulsNow', { n: people })
              : t('earth.quietCompany')}          </div>
        </div>
        <Suspense fallback={null}>
          <WorldFeed limit={8} compact />
        </Suspense>
      </div>
    </div>
  )
}
