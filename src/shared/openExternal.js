// Open a link outside the app.
//
// A plain <a target="_blank"> is DEAD in the Android WebView: the WebView does
// not create a second window, so the tap does nothing at all. That silently
// broke the report-a-re-upload link, the delete-data link and the manual
// deletion link - every route off the device. That is why every off-device
// link is a button calling this helper instead of an anchor.
//
// Capacitor's Browser plugin hands the URL to the system browser instead, so
// the user lands in Chrome and the app keeps its own state. Falls back to
// window.open on the web.
//
// The web path must NOT pass 'noopener' in the features string: per the HTML
// spec that flag makes window.open RETURN NULL even when the tab opened
// successfully (Chrome, Edge and Safari all do this). The old code then read
// every success as a popup block and ran its navigate-in-place fallback, so a
// single click both opened a new tab and threw the current one away - the
// reported "opens new tab and also navigates already open tab". The opener is
// severed by hand below instead, which is the same protection noopener gives.

const BRIDGE_ORIGINS = ['capacitor://localhost', 'https://localhost', 'http://localhost']

export const isAppShell = () => {
  if (typeof window === 'undefined') return false
  const href = window.location?.href || ''
  return (
    !!window.Capacitor?.isNativePlatform?.() ||
    BRIDGE_ORIGINS.some((o) => href.startsWith(o)) ||
    window.matchMedia?.('(display-mode: standalone)')?.matches === true
  )
}

export async function openExternal(url) {
  const target = String(url || '').trim()
  if (!target) return false

  // Resolve the plugin through the live registry rather than a static import:
  // a static import would pull the web shim into every bundle, and the app
  // shell is the only place it is ever needed.
  const plugin = window.Capacitor?.Plugins?.Browser
  if (isAppShell() && plugin?.open) {
    try {
      await plugin.open({ url: target })
      return true
    } catch {
      // fall through to the web path
    }
  }

  let w = null
  try {
    w = window.open(target, '_blank')
  } catch {
    // a frame or policy that forbids opening: fall through to the guard below
  }
  if (!w) {
    // Nothing opened at all: genuinely blocked, or an iOS standalone PWA,
    // which cannot open a second window in any way. Navigate in place as a
    // last resort rather than leaving the reader with a dead tap - this runs
    // only when there is no new tab to land in.
    window.location.assign(target)
    return true
  }
  // A tab opened. Cut the opener so the new page cannot script back into the
  // app (what 'noopener' would have done, if it had not broken the return
  // value), then leave the current tab exactly where it is.
  try {
    w.opener = null
  } catch {}
  return true
}
