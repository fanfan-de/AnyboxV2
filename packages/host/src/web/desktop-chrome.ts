interface WindowControlsOverlay extends EventTarget {
  readonly visible: boolean
  getTitlebarAreaRect(): DOMRect
}

/** This browser capability supplies geometry only; it grants no native or business access. */
export function setupDesktopChrome(signal: AbortSignal) {
  const overlay = typeof navigator === 'undefined' ? undefined
    : (navigator as Navigator & { windowControlsOverlay?: WindowControlsOverlay }).windowControlsOverlay
  const enabled = typeof location !== 'undefined' && location.protocol === 'anybox-app:' && overlay && !signal.aborted
  let controls = { width: 0, height: 0 }
  if (enabled) {
    const root = document.documentElement
    const update = () => {
      const rect = overlay.getTitlebarAreaRect()
      controls = overlay.visible ? { width: Math.max(0, rect.x), height: Math.max(0, rect.y + rect.height) } : { width: 0, height: 0 }
      root.toggleAttribute('data-window-controls-overlay', overlay.visible)
      root.style.setProperty('--anybox-window-controls-width', `${controls.width}px`)
      root.style.setProperty('--anybox-window-controls-height', `${controls.height}px`)
    }
    update()
    overlay.addEventListener('geometrychange', update)
    signal.addEventListener('abort', () => {
      overlay.removeEventListener('geometrychange', update)
      root.removeAttribute('data-window-controls-overlay')
      root.style.removeProperty('--anybox-window-controls-width')
      root.style.removeProperty('--anybox-window-controls-height')
      controls = { width: 0, height: 0 }
    }, { once: true })
  }
  return { reservedArea: () => controls, geometryChanges: enabled ? overlay : undefined }
}
