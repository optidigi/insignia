/** With third-party cookies blocked, reading Web Storage in the embedded iframe throws, and the App Store requires
 * that mode to work (1.1.1): fall back to memory. */
export function sessionStore(): Storage {
  return resolve('sessionStorage');
}

export function localStore(): Storage {
  return resolve('localStorage');
}

const fallbacks = new Map<string, Storage>();
const probeKey = 'insignia:storage-probe';

function resolve(name: 'sessionStorage' | 'localStorage'): Storage {
  try {
    const storage = window[name];
    storage.setItem(probeKey, '1');
    storage.removeItem(probeKey);
    return storage;
  } catch {
    let fallback = fallbacks.get(name);
    if (!fallback) {
      fallback = memoryStorage();
      fallbacks.set(name, fallback);
    }
    return fallback;
  }
}

export function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key) => values.get(String(key)) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => void values.delete(String(key)),
    setItem: (key, value) => void values.set(String(key), String(value)),
  };
}
