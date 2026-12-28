/** Stand-ins for the few browser-extension functions HWC's modules use. Must load before them. */
const prefix = "hwc-ext:";

(globalThis as Record<string, unknown>).chrome = {
  runtime: { getURL: (path: string) => new URL(path, document.baseURI).href },
  storage: {
    local: {
      async get(key: string) {
        const saved = localStorage.getItem(prefix + key);
        return saved === null ? {} : { [key]: JSON.parse(saved) };
      },
      async set(items: Record<string, unknown>) {
        for (const [key, value] of Object.entries(items)) localStorage.setItem(prefix + key, JSON.stringify(value));
      },
      async remove(key: string) {
        localStorage.removeItem(prefix + key);
      },
    },
  },
};

const NativeWorker = globalThis.Worker;
globalThis.Worker = class extends NativeWorker {
  constructor(url: string | URL, options?: WorkerOptions) {
    super(url, options);
    this.addEventListener("message", ({ data }) => {
      if (data?.type === "STORAGE") dispatchEvent(new CustomEvent("hwc-storage", { detail: data.persistent }));
    });
  }
};
export {};
