// @peculiar/x509 pulls in tsyringe, which refuses to load without the `Reflect` metadata functions
// (usually the `reflect-metadata` package). These three are all it calls. Import this file first.
const store = new WeakMap<object, Map<unknown, unknown>>()

const api = {
  defineMetadata(key: unknown, value: unknown, target: object): void {
    const metadata = store.get(target) ?? new Map<unknown, unknown>()
    metadata.set(key, value)
    store.set(target, metadata)
  },
  getOwnMetadata(key: unknown, target: object): unknown {
    return store.get(target)?.get(key)
  },
  getMetadata(key: unknown, target: object): unknown {
    let at: object | null = target
    while (at !== null) {
      const metadata = store.get(at)
      if (metadata?.has(key) === true) return metadata.get(key)
      at = Object.getPrototypeOf(at) as object | null
    }
    return undefined
  },
}

for (const [name, value] of Object.entries(api)) {
  if (!(name in Reflect)) Object.defineProperty(Reflect, name, { value, configurable: true })
}
