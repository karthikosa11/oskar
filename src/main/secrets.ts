import { app, safeStorage } from 'electron'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { encryptionAvailable } from './crypto'

/**
 * API-key vault. On first run, keys present in the environment (loaded from
 * .env by dotenv) are encrypted with the OS user credential (safeStorage) and
 * written to `secrets.json` in userData. Subsequent runs read from that
 * encrypted store; .env remains a dev-only fallback. Keys are never logged.
 */
const SECRET_NAMES = ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'ELEVENLABS_API_KEY'] as const
type SecretName = (typeof SECRET_NAMES)[number]

const cache = new Map<SecretName, string>()
let storage: 'safeStorage' | 'env-fallback' = 'env-fallback'

function storePath(): string {
  return join(app.getPath('userData'), 'secrets.json')
}

/**
 * Load secrets (must run after app is ready). Returns which backend is in use
 * for the startup security log. Migrates env → encrypted store when possible.
 */
export function initSecrets(): { storage: 'safeStorage' | 'env-fallback' } {
  const available = encryptionAvailable()
  storage = available ? 'safeStorage' : 'env-fallback'

  let store: Record<string, string> = {}
  try {
    if (existsSync(storePath())) {
      store = JSON.parse(readFileSync(storePath(), 'utf-8')) as Record<string, string>
    }
  } catch {
    store = {}
  }

  let mutated = false
  for (const name of SECRET_NAMES) {
    let value: string | undefined

    // 1. Prefer the encrypted store.
    if (available && store[name]) {
      try {
        value = safeStorage.decryptString(Buffer.from(store[name], 'base64'))
      } catch {
        value = undefined
      }
    }

    // 2. Fall back to the environment (.env), and migrate it into the store.
    if (!value && process.env[name]) {
      value = process.env[name]
      if (available && value) {
        try {
          store[name] = safeStorage.encryptString(value).toString('base64')
          mutated = true
        } catch {
          // Migration best-effort; env still serves this session.
        }
      }
    }

    if (value) cache.set(name, value)
  }

  if (mutated) {
    try {
      writeFileSync(storePath(), JSON.stringify(store))
    } catch {
      // Non-fatal — env continues to serve as fallback.
    }
  }

  return { storage }
}

export function getSecret(name: SecretName): string | undefined {
  return cache.get(name)
}

export function secretStorageBackend(): 'safeStorage' | 'env-fallback' {
  return storage
}
