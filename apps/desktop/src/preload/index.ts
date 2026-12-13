import { contextBridge, ipcRenderer } from 'electron'
import { INVOKE_CHANNELS, type InvokeChannel, type MeridianApi } from '@meridian/ipc-contract'

const allowed = new Set<string>(INVOKE_CHANNELS)

const api: MeridianApi = {
  invoke(channel: InvokeChannel, ...args: unknown[]) {
    if (!allowed.has(channel)) return Promise.reject(new Error(`Blocked IPC channel: ${channel}`))
    return ipcRenderer.invoke(channel, ...args)
  }
} as MeridianApi

contextBridge.exposeInMainWorld('meridian', api)
