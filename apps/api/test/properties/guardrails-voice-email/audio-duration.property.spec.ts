/**
 * Property tests for audio length measurement (the number voice STT is billed
 * on). Title prefixes are explained in injection-detector.property.spec.ts.
 */
import fc from "fast-check";

import {
  MAX_CLIENT_DURATION_MS,
  measureAudioSeconds,
  oggDurationSeconds,
  wavDurationSeconds,
} from "@/modules/voice/utils/audio-duration";

import { RUNS } from "./support";

// --- Builders ----------------------------------------------------------------

function oggPage(
  serial: number,
  granule: bigint,
  payload: Buffer,
  version = 0,
): Buffer {
  const header = Buffer.alloc(28);
  header.write("OggS", 0, "ascii");
  header[4] = version;
  header.writeBigUInt64LE(granule, 6);
  header.writeUInt32LE(serial, 14);
  header[26] = 1; // one segment
  header[27] = Math.min(payload.length, 255);
  return Buffer.concat([header, payload]);
}

function opusHead(preSkip: number): Buffer {
  const head = Buffer.alloc(19);
  head.write("OpusHead", 0, "ascii");
  head[8] = 1;
  head[9] = 1;
  head.writeUInt16LE(preSkip, 10);
  head.writeUInt32LE(48_000, 12);
  return head;
}

function wav(
  byteRate: number,
  dataBytes: number,
  declaredSize = dataBytes,
  extraChunk = 0,
): Buffer {
  const fmt = Buffer.alloc(24);
  fmt.write("fmt ", 0, "ascii");
  fmt.writeUInt32LE(16, 4);
  fmt.writeUInt16LE(1, 8);
  fmt.writeUInt16LE(1, 10);
  fmt.writeUInt32LE(16_000, 12);
  fmt.writeUInt32LE(byteRate, 16);
  const extra = Buffer.alloc(
    extraChunk ? 8 + extraChunk + (extraChunk % 2) : 0,
  );
  if (extraChunk) {
    extra.write("LIST", 0, "ascii");
    extra.writeUInt32LE(extraChunk, 4);
  }
  const dataHeader = Buffer.alloc(8);
  dataHeader.write("data", 0, "ascii");
  dataHeader.writeUInt32LE(declaredSize, 4);
  const riff = Buffer.alloc(12);
  riff.write("RIFF", 0, "ascii");
  riff.write("WAVE", 8, "ascii");
  return Buffer.concat([riff, fmt, extra, dataHeader, Buffer.alloc(dataBytes)]);
}

const round3 = (n: number): number => Math.round(n * 1000) / 1000;

/** Bytes that are not an Ogg or WAV container (a browser WebM/MP4 upload). */
const opaqueAudio = fc
  .uint8Array({ maxLength: 4000 })
  .map((a) =>
    Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from(a)]),
  );

const mime = fc.constantFrom(
  "audio/webm",
  "audio/webm;codecs=opus",
  "audio/mp4",
  "audio/ogg",
  "AUDIO/OGG; codecs=opus",
  "audio/wav",
  "audio/x-wav",
  "application/octet-stream",
  "",
);

describe("audio-duration properties", () => {
  it("[invariant] arbitrary bytes never throw and always give a finite, non-negative length", () => {
    const magic = fc.constantFrom(
      "OggS",
      "RIFF",
      "WAVE",
      "OpusHead",
      "\x01vorbis",
      "fmt ",
      "data",
    );
    const bytes = fc
      .array(
        fc.oneof(
          fc.uint8Array({ maxLength: 40 }).map((a) => Buffer.from(a)),
          magic.map((m) => Buffer.from(m, "latin1")),
          fc.constantFrom(
            Buffer.alloc(8, 0xff),
            Buffer.alloc(4, 0),
            Buffer.from([0, 0, 0, 0x80]),
          ),
        ),
        { maxLength: 14 },
      )
      .map((parts) => Buffer.concat(parts));
    fc.assert(
      fc.property(
        bytes,
        mime,
        fc.option(fc.oneof(fc.double(), fc.integer()), { nil: undefined }),
        (audio, mimeType, client) => {
          const measured = measureAudioSeconds(audio, mimeType, client);
          expect(Number.isFinite(measured.seconds)).toBe(true);
          expect(measured.seconds).toBeGreaterThanOrEqual(0);
          expect(["MEASURED", "ESTIMATED"]).toContain(measured.source);
          for (const direct of [
            oggDurationSeconds(audio),
            wavDurationSeconds(audio),
          ]) {
            if (direct !== null) {
              expect(Number.isFinite(direct)).toBe(true);
              expect(direct).toBeGreaterThanOrEqual(0);
            }
          }
        },
      ),
      { numRuns: RUNS * 3 },
    );
  });

  it("[invariant] a client-reported length is clamped to 0..60 s and is used exactly when it is a positive finite number", () => {
    fc.assert(
      fc.property(
        opaqueAudio,
        mime,
        fc.oneof(
          fc.double({ noNaN: false }),
          fc.integer({ min: -100_000, max: 10_000_000 }),
          fc.constantFrom(
            0,
            -0,
            NaN,
            Infinity,
            -Infinity,
            59_999,
            60_000,
            60_001,
          ),
          fc.constant(null),
          fc.constant(undefined),
        ),
        (audio, mimeType, client) => {
          const measured = measureAudioSeconds(audio, mimeType, client);
          const usable =
            typeof client === "number" && Number.isFinite(client) && client > 0;
          if (usable) {
            expect(measured.source).toBe("MEASURED");
            expect(measured.seconds).toBe(
              round3(Math.min(client, MAX_CLIENT_DURATION_MS) / 1000),
            );
            expect(measured.seconds).toBeLessThanOrEqual(
              MAX_CLIENT_DURATION_MS / 1000,
            );
          } else {
            expect(measured.source).toBe("ESTIMATED");
            expect(measured.seconds).toBe(round3(audio.length / 8000));
          }
        },
      ),
      { numRuns: RUNS },
    );
  });

  it("[invariant] the size-based estimate never shrinks when the upload grows", () => {
    fc.assert(
      fc.property(
        opaqueAudio,
        fc.uint8Array({ maxLength: 2000 }),
        mime,
        (audio, more, mimeType) => {
          const longer = Buffer.concat([audio, Buffer.from(more)]);
          expect(
            measureAudioSeconds(longer, mimeType).seconds,
          ).toBeGreaterThanOrEqual(
            measureAudioSeconds(audio, mimeType).seconds,
          );
        },
      ),
      { numRuns: RUNS },
    );
  });

  it("[invariant] a WAV file is measured as data bytes over byte rate, and a placeholder data size is capped at the bytes present", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 384_000 }),
        fc.integer({ min: 0, max: 20_000 }),
        fc.constantFrom("exact", "placeholder", "short"),
        fc.integer({ min: 0, max: 9 }),
        mime,
        (byteRate, dataBytes, sizeKind, extraChunk, mimeType) => {
          const declared =
            sizeKind === "exact"
              ? dataBytes
              : sizeKind === "placeholder"
                ? 0xffffffff
                : Math.floor(dataBytes / 2);
          const file = wav(byteRate, dataBytes, declared, extraChunk);
          const expected = Math.min(declared, dataBytes) / byteRate;
          expect(wavDurationSeconds(file)).toBeCloseTo(expected, 9);
          // The container wins over anything the client claims, for any label
          // except one that says Ogg.
          fc.pre(!mimeType.toLowerCase().includes("ogg"));
          expect(measureAudioSeconds(file, mimeType, 12_345)).toEqual({
            seconds: round3(expected),
            source: "MEASURED",
          });
        },
      ),
      { numRuns: RUNS },
    );
  });

  it("[invariant] an Ogg Opus file is measured from its last page: (granule - pre-skip) / 48000, never negative", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 0xffffffff }),
        fc.integer({ min: 0, max: 0xffff }),
        fc.array(fc.integer({ min: 0, max: 48_000 * 120 }), {
          minLength: 1,
          maxLength: 5,
        }),
        fc.boolean(),
        fc.boolean(),
        (serial, preSkip, steps, trailingEmptyPage, foreignStream) => {
          const pages = [oggPage(serial, 0n, opusHead(preSkip))];
          let granule = 0;
          for (const step of steps) {
            granule += step;
            pages.push(oggPage(serial, BigInt(granule), Buffer.alloc(20, 1)));
          }
          // A page on which no packet ends carries granule -1 and is skipped.
          if (trailingEmptyPage) {
            pages.push(
              oggPage(serial, 0xffffffffffffffffn, Buffer.alloc(5, 2)),
            );
          }
          // A page of another logical stream must not be read as ours.
          if (foreignStream) {
            pages.push(
              oggPage((serial + 1) >>> 0, 999_999_999n, Buffer.alloc(5, 3)),
            );
          }
          const file = Buffer.concat(pages);
          const expected = Math.max(0, granule - preSkip) / 48_000;
          expect(oggDurationSeconds(file)).toBeCloseTo(expected, 9);
          expect(measureAudioSeconds(file, "audio/ogg", 1)).toEqual({
            seconds: round3(expected),
            source: "MEASURED",
          });
        },
      ),
      { numRuns: RUNS },
    );
  });
});
