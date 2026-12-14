import { app, Menu, type MenuItemConstructorOptions } from 'electron'
import { send } from './ipc'

export function buildMenu(): void {
  const isMac = process.platform === 'darwin'
  const template: MenuItemConstructorOptions[] = [
    ...(isMac ? [{ role: 'appMenu' as const }] : []),
    {
      label: 'File',
      submenu: [
        { label: 'New Connection…', accelerator: 'CmdOrCtrl+Shift+N', click: () => send('menu:new-connection') },
        { label: 'New SQL Editor', accelerator: 'CmdOrCtrl+N', click: () => send('menu:new-editor') },
        { type: 'separator' },
        { label: 'Open SQL File…', accelerator: 'CmdOrCtrl+O', click: () => send('menu:open-file') },
        { label: 'Save', accelerator: 'CmdOrCtrl+S', click: () => send('menu:save-file') },
        { label: 'Save As…', accelerator: 'CmdOrCtrl+Shift+S', click: () => send('menu:save-file-as') },
        { type: 'separator' },
        { label: 'Import Data…', click: () => send('menu:import') },
        { label: 'Compare Schemas…', click: () => send('menu:compare') },
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit' }
      ]
    },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' }
      ]
    },
    { role: 'windowMenu' },
    {
      role: 'help',
      submenu: [{ label: `About ${app.getName()}`, role: 'about' }]
    }
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}
