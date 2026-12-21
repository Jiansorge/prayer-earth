import React, { startTransition } from 'react'
import { useStore } from '../store.js'
import { useT } from '../i18n.js'
import LocaleSelect from './LocaleSelect.jsx'

export default function SettingsLook({ theme, setTheme, locale, setLocale }) {
  const t = useT()
  const grain = useStore((s) => s.grain)
  const setGrain = useStore((s) => s.setGrain)
  return (
    <>
          <label className="field-label section">{t('settings.secLook')}</label>
  
          <label className="field-label">{t('settings.theme')}</label>
          <div className="field-hint">{t('settings.themeHint')}</div>
          <div className="theme-pick">
            {[
              { id: 'mystic', emoji: '🌌', label: t('theme.mystic') },
              { id: 'nature', emoji: '🌲', label: t('theme.nature') },
              { id: 'space', emoji: '🚀', label: t('theme.space') },
              { id: 'temple', emoji: '🏛️', label: t('theme.temple') },
              { id: 'ocean', emoji: '🌊', label: t('theme.ocean') },
              { id: 'dawn', emoji: '🌅', label: t('theme.dawn') }
            ].map((th) => (
              <button
                key={th.id}
                type="button"
                className={`theme-opt ${theme === th.id ? 'on' : ''}`}
                onClick={() => startTransition(() => setTheme(th.id))}
                aria-pressed={theme === th.id}
              >
                <span className="theme-emoji">{th.emoji}</span>
                <span>{th.label}</span>
              </button>
            ))}
          </div>
  
          {/* The grain is a preference now, not a fixed look: same row shape
              as the presence switch in Privacy so the two read as the same
              kind of control. No startTransition - flipping a CSS var is not
              the work theme swap is. Sits with the theme, before language:
              it changes what the background looks like, not what the app says. */}
          <div className="presence-row">
            <input
              id="grain-toggle"
              type="checkbox"
              className="presence-toggle"
              checked={!!grain}
              onChange={(e) => setGrain(e.target.checked)}
              data-testid="look-grain-toggle"
            />
            <label htmlFor="grain-toggle" className="presence-label">
              <span className="presence-title">{t('settings.grain')}</span>
              <span className="field-hint">{t('settings.grainHint')}</span>
            </label>
          </div>

          <label className="field-label" htmlFor="locale-picker">{t('settings.languageLabel')}</label>
          <LocaleSelect id="locale-picker" locale={locale} setLocale={setLocale} />
    </>
  )
}
