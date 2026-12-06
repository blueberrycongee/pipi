export interface PersonaAvatarPayload {
  data: string;
  mimeType: string;
}

export type PersonaAvatarReader = (path: string) => Promise<PersonaAvatarPayload | undefined>;

interface Entry {
  promise: Promise<PersonaAvatarPayload | undefined>;
  bytes: number;
}

const DEFAULT_MAX_ENTRIES = 16;
const DEFAULT_MAX_BYTES = 24 * 1024 * 1024;

export function isRemotePersonaAvatarPath(value: string | undefined): value is string {
  if (!value || /^(data|https?):/i.test(value)) return false;
  return value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\");
}

export function remotePersonaAvatarCacheKey(hostId: string, path: string): string {
  return `${hostId}\0${path}`;
}

export class RemoteAvatarCache {
  #entries: Map<string, Entry> = new Map();
  #bytes = 0;
  #maxEntries: number;
  #maxBytes: number;

  constructor(options: { maxEntries?: number; maxBytes?: number } = {}) {
    this.#maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.#maxBytes = Math.max(1, options.maxBytes ?? DEFAULT_MAX_BYTES);
  }

  load(hostId: string, path: string, read: PersonaAvatarReader): Promise<PersonaAvatarPayload | undefined> {
    if (!isRemotePersonaAvatarPath(path)) return Promise.resolve(undefined);
    const key = remotePersonaAvatarCacheKey(hostId, path);
    const existing = this.#entries.get(key);
    if (existing) {
      this.#entries.delete(key);
      this.#entries.set(key, existing);
      return existing.promise;
    }

    const entry = { bytes: 0 } as Entry;
    entry.promise = Promise.resolve()
      .then(() => read(path))
      .then(
        (payload) => {
          if (!payload?.data || !payload.mimeType) {
            this.#drop(key, entry);
            return undefined;
          }
          if (this.#entries.get(key) === entry) {
            entry.bytes = payload.data.length + payload.mimeType.length;
            this.#bytes += entry.bytes;
            this.#evict();
          }
          return payload;
        },
        (error) => {
          this.#drop(key, entry);
          throw error;
        },
      );
    this.#entries.set(key, entry);
    this.#evict();
    return entry.promise;
  }

  clear() {
    this.#entries.clear();
    this.#bytes = 0;
  }

  #drop(key: string, entry: Entry) {
    if (this.#entries.get(key) !== entry) return;
    this.#entries.delete(key);
    this.#bytes -= entry.bytes;
  }

  #evict() {
    while (this.#entries.size > this.#maxEntries || this.#bytes > this.#maxBytes) {
      const oldestKey = this.#entries.keys().next().value;
      if (!oldestKey) break;
      const oldest = this.#entries.get(oldestKey);
      this.#entries.delete(oldestKey);
      this.#bytes -= oldest?.bytes ?? 0;
    }
  }
}

export const sharedRemoteAvatarCache = new RemoteAvatarCache();
