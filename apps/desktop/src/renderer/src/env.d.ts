/// <reference types="vite/client" />
import type { MeridianApi } from '@meridian/ipc-contract'

declare global {
  interface Window {
    meridian: MeridianApi
  }
}
