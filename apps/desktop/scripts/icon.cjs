// Renders the Meridian mark to build/icon.png (1024 px), from which electron-builder makes the
// Windows .ico and macOS .icns. Run with: npx electron scripts/icon.cjs
const { app, BrowserWindow } = require('electron')
const { writeFileSync } = require('node:fs')
const { join } = require('node:path')

const SIZE = 1024
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 64 64">
  <defs><linearGradient id="mg" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0" stop-color="#3b82f6"/><stop offset="1" stop-color="#14b8a6"/></linearGradient></defs>
  <circle cx="32" cy="32" r="28" fill="url(#mg)"/>
  <ellipse cx="32" cy="32" rx="12" ry="28" fill="none" stroke="#fff" stroke-opacity=".45" stroke-width="2"/>
  <path d="M4 32h56M8 18h48M8 46h48" stroke="#fff" stroke-opacity=".3" stroke-width="2"/>
  <path d="M32 4v56" stroke="#fff" stroke-width="4" stroke-linecap="round"/>
</svg>`

app.disableHardwareAcceleration()
app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: SIZE,
    height: SIZE,
    show: false,
    frame: false,
    transparent: true,
    useContentSize: true,
    webPreferences: { offscreen: true }
  })
  const html = `<html><body style="margin:0;background:transparent">${svg}</body></html>`
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html))
  await new Promise((r) => setTimeout(r, 300))
  const image = await win.webContents.capturePage({ x: 0, y: 0, width: SIZE, height: SIZE })
  const png = image.resize({ width: SIZE, height: SIZE }).toPNG()
  writeFileSync(join(__dirname, '..', 'build', 'icon.png'), png)
  console.log(`build/icon.png: ${image.getSize().width}x${image.getSize().height}, ${png.length} bytes`)
  app.quit()
})
