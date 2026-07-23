import { safeStorage } from 'electron'

/**
 * Field-level encryption backed by the OS credential store (Windows DPAPI via
 * Electron's safeStorage). Encrypted values are stored as `SB1:` + base64 so
 * legacy plaintext rows are trivially distinguishable and migratable.
 *
 * If encryption is unavailable (rare — headless/misconfigured OS), fields are
 * stored as plaintext and the caller logs a downgrade. Decryption is always
 * tolerant: legacy plaintext passes through unchanged.
 */
const PREFIX = 'SB1:'
let cached: boolean | null = null

export function encryptionAvailable(): boolean {
  if (cached === null) {
    try {
      cached = safeStorage.isEncryptionAvailable()
    } catch {
      cached = false
    }
  }
  return cached
}

export function isEncrypted(value: string): boolean {
  return typeof value === 'string' && value.startsWith(PREFIX)
}

/** Encrypt a string for at-rest storage; returns plaintext if unavailable. */
export function encryptField(plaintext: string): string {
  if (!plaintext || !encryptionAvailable() || isEncrypted(plaintext)) return plaintext
  try {
    return PREFIX + safeStorage.encryptString(plaintext).toString('base64')
  } catch {
    return plaintext
  }
}

/** Decrypt a stored value; legacy plaintext (no prefix) passes through. */
export function decryptField(stored: string | null): string {
  if (!stored) return stored ?? ''
  if (!stored.startsWith(PREFIX)) return stored
  try {
    return safeStorage.decryptString(Buffer.from(stored.slice(PREFIX.length), 'base64'))
  } catch {
    return '' // key rotated / unreadable — fail closed to empty, never crash
  }
}
