import type { OskarAPI } from './index'

declare global {
  interface Window {
    oskar: OskarAPI
  }
}

export {}
