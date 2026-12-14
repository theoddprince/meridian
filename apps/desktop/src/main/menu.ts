import { app, Menu, shell, type MenuItemConstructorOptions } from 'electron'
import { send } from './ipc'

export const DOCS_URL = 'https://github.com/theoddprince/meridian/blob/main/docs/guide/README.md'

export function buildMenu(actions: { checkForUpdates: () => void }): void {
  const isMac = process.platform === 'darwin'
  const settings: MenuItemConstructorOptions = {
    label: 'Settings…',
    accelerator: 'CmdOrCtrl+,',
    click: () => send('menu:settings')
  }
  const checkUpdates: MenuItemConstructorOptions = {
    label: 'Check for Updates…',
    click: () => {
      actions.checkForUpdates()
      send('menu:settings')
    }
  }
  const template: MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: app.getName(),
            submenu: [
              { label: `About ${app.getName()}`, click: () => send('menu:about') },
              checkUpdates,
              { type: 'separator' },
              settings,
              { type: 'separator' },
              { role: 'services' },
              { type: 'separator' },
              { role: 'hide' },
              { role: 'hideOthers' },
              { role: 'unhide' },
              { type: 'separator' },
              { role: 'quit' }
            ] as MenuItemConstructorOptions[]
          }
        ]
      : []),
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
        ...(isMac ? [] : [{ type: 'separator' } as const, settings]),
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
      submenu: [
        { label: 'Documentation', click: () => void shell.openExternal(DOCS_URL) },
        { type: 'separator' },
        { label: 'License…', click: () => send('menu:license') },
        ...(isMac ? [] : [checkUpdates]),
        { type: 'separator' },
        { label: `About ${app.getName()}`, click: () => send('menu:about') }
      ]
    }
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}
