// Thin storage layer. The extension uses chrome.storage.local; tests use memoryStorage().

import { DEFAULT_SETTINGS } from './config.js';

export function chromeStorage() {
  return {
    get: (keys) => chrome.storage.local.get(keys),
    set: (obj) => chrome.storage.local.set(obj),
  };
}

export function memoryStorage(initial = {}) {
  const data = structuredClone(initial);
  return {
    data,
    async get(keys) {
      const list = keys == null ? Object.keys(data) : Array.isArray(keys) ? keys : [keys];
      const out = {};
      for (const k of list) if (k in data) out[k] = structuredClone(data[k]);
      return out;
    },
    async set(obj) {
      for (const [k, v] of Object.entries(obj)) data[k] = structuredClone(v);
    },
  };
}

export async function getSettings(storage) {
  const { settings } = await storage.get('settings');
  return { ...DEFAULT_SETTINGS, ...(settings || {}) };
}

export async function saveSettings(storage, patch) {
  const current = await getSettings(storage);
  const next = { ...current, ...patch };
  await storage.set({ settings: next });
  return next;
}
