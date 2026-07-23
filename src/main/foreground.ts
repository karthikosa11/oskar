import path from 'node:path'
import koffi from 'koffi'

/**
 * Synchronous foreground-window detection via Win32 (user32/kernel32) through
 * koffi FFI — fast, correct Unicode, and reliable, unlike spawning PowerShell
 * per interaction. Returns null only if the native calls genuinely fail.
 */

export interface Foreground {
  process: string // e.g. "chrome", "Code", "WINWORD"
  title: string // raw window title
}

/* eslint-disable @typescript-eslint/no-explicit-any -- FFI glue is untyped */
let initialized = false
let ok = false
let GetForegroundWindow: any
let GetWindowTextW: any
let GetWindowThreadProcessId: any
let OpenProcess: any
let QueryFullProcessImageNameW: any
let CloseHandle: any

const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000

function init(): void {
  if (initialized) return
  initialized = true
  try {
    const user32 = koffi.load('user32.dll')
    const kernel32 = koffi.load('kernel32.dll')
    GetForegroundWindow = user32.func('__stdcall', 'GetForegroundWindow', 'void *', [])
    GetWindowTextW = user32.func('__stdcall', 'GetWindowTextW', 'int', [
      'void *',
      koffi.out('uint16_t *'),
      'int'
    ])
    GetWindowThreadProcessId = user32.func('__stdcall', 'GetWindowThreadProcessId', 'uint32', [
      'void *',
      koffi.out('uint32_t *')
    ])
    OpenProcess = kernel32.func('__stdcall', 'OpenProcess', 'void *', ['uint32', 'bool', 'uint32'])
    QueryFullProcessImageNameW = kernel32.func('__stdcall', 'QueryFullProcessImageNameW', 'bool', [
      'void *',
      'uint32',
      koffi.out('uint16_t *'),
      koffi.inout('uint32 *')
    ])
    CloseHandle = kernel32.func('__stdcall', 'CloseHandle', 'bool', ['void *'])
    ok = true
  } catch (err) {
    console.error('[foreground] koffi init failed — context detection disabled:', err)
    ok = false
  }
}

function decodeUtf16(buf: Uint16Array, max: number): string {
  let s = ''
  for (let i = 0; i < max; i++) {
    const c = buf[i]
    if (c === 0 || c === undefined) break
    s += String.fromCharCode(c)
  }
  return s
}

export function getForeground(): Foreground | null {
  init()
  if (!ok) return null
  try {
    const hwnd = GetForegroundWindow()
    if (!hwnd) return null

    const titleBuf = new Uint16Array(512)
    const titleLen = GetWindowTextW(hwnd, titleBuf, 512)
    const title = decodeUtf16(titleBuf, titleLen)

    const pidBuf = new Uint32Array(1)
    GetWindowThreadProcessId(hwnd, pidBuf)
    const pid = pidBuf[0]

    let proc = ''
    const handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
    if (handle) {
      const pathBuf = new Uint16Array(1024)
      const sizeBuf = new Uint32Array([1024])
      if (QueryFullProcessImageNameW(handle, 0, pathBuf, sizeBuf)) {
        proc = path.win32.basename(decodeUtf16(pathBuf, 1024)).replace(/\.exe$/i, '')
      }
      CloseHandle(handle)
    }
    if (!proc) return null
    return { process: proc, title }
  } catch (err) {
    console.error('[foreground] query failed:', err)
    return null
  }
}
