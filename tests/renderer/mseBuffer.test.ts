// P2.3 (SPEC §5.3 "Buffer-trim requirement", NFR-5, R7): the arithmetic that keeps Protect's `high`
// stream from starving its own video track.
//
// These numbers are the whole fix for the P0.5 finding — upstream VideoRTC's 5 s keep-window against
// Protect's ~5.0 s GOP freezes the picture after ~4.4 s with `DEMUXER_UNDERFLOW` while audio plays
// on (docs/spikes/P0.5-video.md). The `updateend` listener that uses them cannot be tested at all
// here (no jsdom, no MediaSource; vitest.config.mts), which is exactly why the decisions were lifted
// out of it: `MsePlayer.onmse()` does nothing with the buffer that is not decided in `mseBuffer.ts`.
import { describe, expect, it } from 'vitest'
import {
  bufferTrim,
  catchUpRate,
  isCodecMismatchError,
  isCodecPlayable,
  isWebKit,
  mimeHasAudio,
  MSE_KEEP_SECONDS,
  MSE_MAX_LAG_SECONDS,
  MSE_MIN_PLAYBACK_RATE,
  offeredCodecs,
  pickMediaSource,
  playheadTarget,
  resyncTime,
  steppedCatchUpRate,
} from '../../src/renderer/src/player/mseBuffer'

/** Protect's measured `high` keyframe interval (P0.5). The GOP the keep-window has to cover. */
const PROTECT_HIGH_GOP_SECONDS = 5

describe('MSE_KEEP_SECONDS', () => {
  it('keeps at least 2x the longest measured GOP (SPEC §5.3)', () => {
    expect(MSE_KEEP_SECONDS).toBeGreaterThanOrEqual(2 * PROTECT_HIGH_GOP_SECONDS)
  })

  it('is longer than the resync threshold it is often confused with', () => {
    // Conflating the two *is* the upstream bug: 5 s was both the keep-window and the live-edge
    // target, so trimming removed the frames being played.
    expect(MSE_KEEP_SECONDS).toBeGreaterThan(MSE_MAX_LAG_SECONDS)
  })
})

describe('bufferTrim', () => {
  it('keeps the last MSE_KEEP_SECONDS behind the buffered end', () => {
    expect(bufferTrim({ start: 0, end: 40 })).toEqual({ start: 0, end: 40 - MSE_KEEP_SECONDS })
  })

  it('would not have removed the frames P0.5 saw starve the decoder', () => {
    // The stall: 4.4 s in, one keyframe at 0.4 s and the next at 5.5 s. Upstream removed up to
    // end-5 and MSE extended that to the next keyframe, i.e. past `currentTime`.
    const trim = bufferTrim({ start: 0.4, end: 4.4 })
    expect(trim).toBeNull()
  })

  it('returns null while nothing is old enough to drop', () => {
    expect(bufferTrim({ start: 0, end: MSE_KEEP_SECONDS })).toBeNull()
    expect(bufferTrim({ start: 10, end: 20 })).toBeNull()
  })

  it('never asks for an empty or inverted removal', () => {
    // `remove(start, end)` with `end <= start` is a no-op at best and a TypeError at worst, several
    // times a second, per cell.
    for (let end = 0; end <= 40; end += 0.5) {
      const trim = bufferTrim({ start: 5, end })
      if (trim !== null) expect(trim.end).toBeGreaterThan(trim.start)
    }
  })

  it('takes a shorter window when asked, for a camera with a shorter GOP', () => {
    expect(bufferTrim({ start: 0, end: 10 }, 2)).toEqual({ start: 0, end: 8 })
  })
})

describe('resyncTime', () => {
  it('jumps forward once playback is more than MSE_MAX_LAG_SECONDS behind live', () => {
    expect(resyncTime(10, 20)).toBe(20 - MSE_MAX_LAG_SECONDS)
  })

  it('does not seek to the live edge, which would starve the next frame', () => {
    const target = resyncTime(0, 30)
    expect(target).not.toBeNull()
    expect(target).toBeLessThan(30)
  })

  it('leaves a healthy ~1 s buffer alone (NFR-5)', () => {
    expect(resyncTime(19, 20)).toBeNull()
    expect(resyncTime(15.1, 20)).toBeNull()
  })
})

describe('catchUpRate', () => {
  it('plays at 1x with the ~1 s buffer the player steers for (NFR-5)', () => {
    expect(catchUpRate(19, 20)).toBe(1)
  })

  it('drains a bigger gap proportionally faster', () => {
    expect(catchUpRate(16, 20)).toBe(4)
  })

  it('never stops the element when the buffer runs dry', () => {
    expect(catchUpRate(20, 20)).toBe(MSE_MIN_PLAYBACK_RATE)
    expect(catchUpRate(21, 20)).toBe(MSE_MIN_PLAYBACK_RATE)
  })
})

describe('isCodecPlayable (SPEC R7)', () => {
  const h264 = 'video/mp4; codecs="avc1.4D4029, mp4a.40.2"'
  const h265 = 'video/mp4; codecs="hvc1.1.6.L153.B0, mp4a.40.2"'
  const chromiumWithoutHevc = (type: string): boolean => !type.includes('hvc1')

  it('accepts the mime go2rtc answered with when this build can decode it', () => {
    expect(isCodecPlayable(h264, chromiumWithoutHevc)).toBe(true)
  })

  it('rejects H.265 where HEVC is missing, instead of leaving a black cell (R1/R7)', () => {
    expect(isCodecPlayable(h265, chromiumWithoutHevc)).toBe(false)
  })

  it('treats an empty handshake answer as unsupported', () => {
    expect(isCodecPlayable('', () => true)).toBe(false)
    expect(isCodecPlayable('   ', () => true)).toBe(false)
  })
})

describe('isCodecMismatchError (SPEC R7)', () => {
  it("recognises go2rtc's codec-mismatch refusal, whatever its prefix, case or codec list", () => {
    expect(isCodecMismatchError('mse: streams: codecs not matched: video:H265 => avc1')).toBe(true)
    expect(isCodecMismatchError('Codecs Not Matched')).toBe(true)
  })

  it('leaves every other refusal a stream error', () => {
    expect(isCodecMismatchError('streams: dial tcp: i/o timeout')).toBe(false)
    expect(isCodecMismatchError('')).toBe(false)
  })

  it('never matches a value that is not a string', () => {
    expect(isCodecMismatchError(undefined)).toBe(false)
    expect(isCodecMismatchError(null)).toBe(false)
    expect(isCodecMismatchError({ message: 'codecs not matched' })).toBe(false)
  })
})

describe('mimeHasAudio (RTSP-4)', () => {
  it('finds an audio codec in go2rtc’s handshake mime', () => {
    expect(mimeHasAudio('video/mp4; codecs="avc1.4D4029, mp4a.40.2"')).toBe(true)
    expect(mimeHasAudio('video/mp4; codecs="hvc1.1.6.L153.B0,opus"')).toBe(true)
    expect(mimeHasAudio('video/mp4; codecs="avc1.640029,flac"')).toBe(true)
    expect(mimeHasAudio('video/mp4; codecs="avc1.640029, mp4a.40.5"')).toBe(true)
  })

  it('knows the other audio codec names go2rtc may give', () => {
    for (const codec of [
      'alaw',
      'ulaw',
      'mulaw',
      'pcma',
      'pcmu',
      'ac-3',
      'ec-3',
      'mp3',
      'vorbis',
    ]) {
      expect(mimeHasAudio(`video/mp4; codecs="avc1.640029,${codec}"`)).toBe(true)
    }
  })

  it('is false for video only', () => {
    expect(mimeHasAudio('video/mp4; codecs="avc1.4D4029"')).toBe(false)
    expect(mimeHasAudio('video/mp4; codecs="hvc1.1.6.L153.B0"')).toBe(false)
    expect(mimeHasAudio('video/mp4')).toBe(false)
  })

  it('ignores case, spaces and missing quotes', () => {
    expect(mimeHasAudio('  VIDEO/MP4; CODECS="AVC1.4D4029,  MP4A.40.2"  ')).toBe(true)
    expect(mimeHasAudio('video/mp4;codecs=avc1.4D4029,mp4a.40.2')).toBe(true)
  })

  it('is false for an empty mime, and true for a bare audio type', () => {
    expect(mimeHasAudio('')).toBe(false)
    expect(mimeHasAudio('   ')).toBe(false)
    expect(mimeHasAudio('audio/mp4')).toBe(true)
  })

  it('does not take a video codec that merely contains an audio name', () => {
    expect(mimeHasAudio('video/mp4; codecs="avc1.mp4a"')).toBe(false)
  })
})

describe('playheadTarget', () => {
  it('is exactly the resync while the playhead is inside a range', () => {
    for (const at of [0, 5, 14.9, 15, 19.9]) {
      expect(playheadTarget(at, [{ start: 0, end: 20 }])).toBe(resyncTime(at, 20))
    }
  })

  it('does nothing with an empty buffer, or while waiting past the end', () => {
    expect(playheadTarget(3, [])).toBeNull()
    expect(playheadTarget(12, [{ start: 0, end: 10 }])).toBeNull()
  })

  it('leaves a hole the browser plays across', () => {
    expect(playheadTarget(0, [{ start: 0.05, end: 2 }])).toBeNull()
  })

  it('jumps out of a hole to the next range', () => {
    const ranges = [
      { start: 0, end: 10 },
      { start: 12, end: 14 },
    ]
    expect(playheadTarget(10, ranges)).toBe(12)
    expect(playheadTarget(9.9, ranges)).toBeNull()
    // Too long for WebKit to play across.
    expect(playheadTarget(10, [{ start: 10.3, end: 12 }])).toBe(10.3)
  })

  it('never resyncs into a hole', () => {
    expect(playheadTarget(0, [{ start: 98, end: 100 }])).toBe(98)
  })
})

describe('steppedCatchUpRate', () => {
  it('has few steps', () => {
    expect([0.2, 1, 2, 3].map((gap) => steppedCatchUpRate(gap, 1))).toEqual([0.9, 1, 1.1, 2])
  })

  it('holds a step while the gap jitters around its threshold', () => {
    expect(steppedCatchUpRate(1.35, 1)).toBe(1)
    expect(steppedCatchUpRate(1.35, 1.1)).toBe(1.1)
    expect(steppedCatchUpRate(2.4, 2)).toBe(2)
    expect(steppedCatchUpRate(0.6, 0.9)).toBe(0.9)
  })

  it('returns to normal speed from every step', () => {
    for (const rate of [0.9, 1.1, 2]) expect(steppedCatchUpRate(0.9, rate)).toBe(1)
  })
})

describe('pickMediaSource', () => {
  it('prefers the plain one, takes the managed one alone, and says when there is neither', () => {
    const both = { MediaSource: 'plain', ManagedMediaSource: 'managed' }
    expect(pickMediaSource(both)).toEqual({ source: 'plain', managed: false })
    expect(pickMediaSource({ ManagedMediaSource: 'managed' })).toEqual({
      source: 'managed',
      managed: true,
    })
    expect(pickMediaSource({})).toBeNull()
  })
})

describe('offeredCodecs', () => {
  it('drops Opus in WebKit only', () => {
    const codecs = ['avc1.640029', 'mp4a.40.2', 'opus']
    expect(isWebKit({ GestureEvent: null })).toBe(true)
    expect(offeredCodecs(codecs, { GestureEvent: null })).toEqual(['avc1.640029', 'mp4a.40.2'])
    expect(offeredCodecs(codecs, {})).toEqual(codecs)
  })
})
