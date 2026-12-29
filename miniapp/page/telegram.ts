type SecureStorage = {
  getItem(key: string, done: (error: string | null, value: string | null) => void): void;
  setItem(key: string, value: string, done: (error: string | null, saved?: boolean) => void): void;
};
type WebApp = {
  platform: string;
  initData: string;
  SecureStorage?: SecureStorage;
  BackButton?: { show(): void; hide(): void; onClick(handler: () => void): void };
  isVersionAtLeast(version: string): boolean;
  ready(): void;
  expand(): void;
  /** Newer versions only. Stops a downward drag from closing the app. */
  disableVerticalSwipes?(): void;
};

const app = (globalThis as { Telegram?: { WebApp?: WebApp } }).Telegram?.WebApp;
/** Undefined in an ordinary browser. */
export const telegram = app?.initData ? app : undefined;

const KEY = "hwc-key-lock";
const toHex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const fromHex = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], (pair) => parseInt(pair, 16));

function ask<T>(run: (done: (error: string | null, value?: T | null) => void) => void): Promise<T | null> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no answer from Telegram")), 8000);
    run((error, value) => {
      clearTimeout(timer);
      if (error) reject(new Error(String(error)));
      else resolve(value ?? null);
    });
  });
}

/**
 * The secret that encrypts the Holochain key at rest. It lives in the phone's
 * own key store where Telegram offers one, and in the page's storage otherwise.
 * `mustExist` means a key already depends on it, so making a new one would lock that key away.
 */
export async function loadKeyLock(mustExist: boolean): Promise<{ secret: Uint8Array; secure: boolean }> {
  // Stay with whichever store holds the existing secret
  const existing = localStorage.getItem(KEY);
  if (existing) return { secret: fromHex(existing), secure: false };

  const fresh = toHex(crypto.getRandomValues(new Uint8Array(32)));
  const store = telegram?.isVersionAtLeast("9.0") ? telegram.SecureStorage : undefined;
  if (store) {
    try {
      const saved = await ask<string>((done) => store.getItem(KEY, done));
      if (saved) return { secret: fromHex(saved), secure: true };
      if (!mustExist) {
        await ask<boolean>((done) => store.setItem(KEY, fresh, done));
        const check = await ask<string>((done) => store.getItem(KEY, done));
        if (check === fresh) return { secret: fromHex(fresh), secure: true };
      }
    } catch (err) {
      if (mustExist)
        throw new Error("Your phone's key store didn't answer. Close the app and open it again.", { cause: err });
    }
  }
  if (mustExist) throw new Error("Your key can't be unlocked on this device. Restore it with your recovery phrase.");
  localStorage.setItem(KEY, fresh);
  return { secret: fromHex(fresh), secure: false };
}
