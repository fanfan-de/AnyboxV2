import type { BrowserWindowConstructorOptions } from 'electron'

/** Keep native controls and let each application's surface reach the top of the window. */
export function desktopWindowAppearance(platform: NodeJS.Platform = process.platform): Pick<BrowserWindowConstructorOptions,
  'titleBarStyle' | 'titleBarOverlay' | 'trafficLightPosition' | 'backgroundColor'> {
  return platform === 'darwin' ? {
    titleBarStyle: 'hiddenInset', titleBarOverlay: { height: 40 },
    trafficLightPosition: { x: 12, y: 14 }, backgroundColor: '#f2f2f2',
  } : {}
}
