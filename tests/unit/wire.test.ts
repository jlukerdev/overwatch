// F2.0.0-2: JSON with bytes (src/shared/wire.ts), the body format between an OverWatch Server and its
// browser. What matters: image bytes arrive unchanged as a `Uint8Array`, and nothing else is touched.
import { ipcOk, ipcResultSchema, SnapshotResultSchema } from '@shared/ipc'
import { wireParse, wireStringify } from '@shared/wire'
import { describe, expect, it } from 'vitest'

const roundTrip = (value: unknown): unknown => wireParse(wireStringify(value))

const ALL_BYTES = Uint8Array.from({ length: 256 }, (_, i) => i)

describe('bytes', () => {
  it.each([
    ['every byte value', ALL_BYTES],
    ['no bytes', new Uint8Array(0)],
    ['a view into a larger buffer', ALL_BYTES.subarray(10, 21)],
  ])('keeps a Uint8Array: %s', (_name, bytes) => {
    const back = roundTrip(bytes)
    expect(back).toBeInstanceOf(Uint8Array)
    expect(back).toEqual(Uint8Array.from(bytes))
  })

  it('turns a Node Buffer into a plain Uint8Array, not its toJSON form', () => {
    const text = wireStringify({ bytes: Buffer.from([1, 2, 255]) })
    expect(text).toBe('{"bytes":{"$bytes":"AQL/"}}')
    const { bytes } = wireParse(text) as { bytes: Uint8Array }
    expect(bytes).toEqual(Uint8Array.of(1, 2, 255))
    expect(Buffer.isBuffer(bytes)).toBe(false)
  })

  it('keeps bytes nested in objects and arrays', () => {
    const value = { a: [{ b: ALL_BYTES }, [Uint8Array.of(7)]], c: 'text' }
    expect(roundTrip(value)).toEqual(value)
  })

  it('keeps a 1 MB image, whatever its length modulo the chunk size', () => {
    const bytes = new Uint8Array(1024 * 1024 + 1)
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = (i * 31 + (i >> 8)) & 0xff
    const back = roundTrip({ bytes }) as { bytes: Uint8Array }
    // `equals` and not `toEqual`, which compares a million elements one by one.
    expect(Buffer.from(back.bytes).equals(bytes)).toBe(true)
  })

  it('carries a snapshot reply through its own schema', () => {
    const reply = ipcOk({
      state: 'ok',
      mimeType: 'image/jpeg',
      bytes: Buffer.from(ALL_BYTES),
      capturedAt: 1,
    })
    const parsed = ipcResultSchema(SnapshotResultSchema).parse(roundTrip(reply))
    expect(parsed).toMatchObject({ ok: true, value: { state: 'ok', bytes: ALL_BYTES } })
  })
})

describe('everything else is plain JSON', () => {
  it('keeps primitives, null, arrays and objects', () => {
    for (const value of [null, true, 0, -1.5, '', 'é "quoted" \u{1F4F7}', [], {}, [1, [null]]]) {
      expect(roundTrip(value)).toEqual(value)
    }
  })

  it('leaves out undefined fields', () => {
    expect(wireStringify({ a: undefined, b: 1 })).toBe('{"b":1}')
    expect(Object.keys(roundTrip({ a: undefined, b: 1 }) as object)).toEqual(['b'])
  })

  it('leaves objects that only look like bytes alone', () => {
    for (const value of [
      { $bytes: 1 },
      { $bytes: null },
      { $bytes: ['AQL/'] },
      { $bytes: 'AQL/', more: 1 },
      { bytes: 'AQL/' },
      { $bytes: 'not base64!' },
      { 0: 1, 1: 2 },
    ]) {
      expect(roundTrip(value)).toEqual(value)
    }
  })

  it('throws a SyntaxError on text that is not JSON', () => {
    for (const text of ['', '{', 'undefined', '{"a":1}x']) {
      expect(() => wireParse(text)).toThrow(SyntaxError)
    }
  })
})
