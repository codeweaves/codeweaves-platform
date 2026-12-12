import fc from "fast-check";
import {
  isValidIanaTimezone,
  startOfDayUtc,
  startOfNextDayUtc,
} from "@/utils/date-range";
import { createTimestampFormatter, resolveTimeZone } from "@/utils/datetime";

const NUM_RUNS = 200;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const ALL_ZONES: string[] = Intl.supportedValuesOf("timeZone");

/** Independent of the code under test: the zone's own calendar via ICU. */
const partsFormatters = new Map<string, Intl.DateTimeFormat>();
function localParts(instant: number, timeZone: string) {
  let fmt = partsFormatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    partsFormatters.set(timeZone, fmt);
  }
  const p: Record<string, string> = {};
  for (const part of fmt.formatToParts(new Date(instant)))
    p[part.type] = part.value;
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    time: `${p.hour}:${p.minute}:${p.second}`,
  };
}

/** The zone's UTC offset at an instant, in ms. */
function offsetAt(instant: number, timeZone: string): number {
  const { date, time } = localParts(instant, timeZone);
  return Date.parse(`${date}T${time}Z`) - Math.floor(instant / 1000) * 1000;
}

/** No UTC-offset change within a day and a half either side of the instant. */
function awayFromTransition(instant: number, timeZone: string): boolean {
  const here = offsetAt(instant, timeZone);
  return [-36, -24, -12, 12, 24, 36].every(
    (h) => offsetAt(instant + h * HOUR, timeZone) === here,
  );
}

const zone = fc.constantFrom(...ALL_ZONES);
const instant = fc.integer({
  min: Date.UTC(2015, 0, 1),
  max: Date.UTC(2035, 0, 1),
});
const isoDay = fc
  .integer({ min: 0, max: 20 * 366 })
  .map((n) =>
    new Date(Date.UTC(2015, 0, 1) + n * DAY).toISOString().slice(0, 10),
  );

/** Zones whose clock changes never fall near local midnight (or never happen). */
const MIDNIGHT_SAFE_ZONES = [
  "UTC",
  "Asia/Kolkata",
  "Asia/Kathmandu",
  "Asia/Dubai",
  "Asia/Singapore",
  "Asia/Tokyo",
  "Europe/London",
  "Europe/Berlin",
  "Europe/Paris",
  "America/New_York",
  "America/Chicago",
  "America/Los_Angeles",
  "America/Toronto",
  "Africa/Johannesburg",
  "Africa/Lagos",
] as const;

describe("date-range properties", () => {
  it("[fix 99743f0] away from a clock change, any event lies inside the UTC range of its own local day, in every IANA zone (today's events are never dropped)", () => {
    fc.assert(
      fc.property(zone, instant, (tz, t) => {
        fc.pre(awayFromTransition(t, tz));
        const day = localParts(t, tz).date;
        expect(startOfDayUtc(day, tz).getTime()).toBeLessThanOrEqual(t);
        expect(startOfNextDayUtc(day, tz).getTime()).toBeGreaterThan(t);
      }),
      { numRuns: NUM_RUNS * 2 },
    );
  });

  it("[fix 99743f0] away from a clock change, the day starts at local 00:00:00 of that date and lasts exactly 24 hours", () => {
    fc.assert(
      fc.property(zone, isoDay, (tz, day) => {
        const start = startOfDayUtc(day, tz).getTime();
        fc.pre(awayFromTransition(start, tz));
        expect(localParts(start, tz)).toEqual({ date: day, time: "00:00:00" });
        expect(startOfNextDayUtc(day, tz).getTime() - start).toBe(DAY);
      }),
      { numRuns: NUM_RUNS * 2 },
    );
  });

  it("[invariant] consecutive days tile with no gap and no overlap: the end of a day is the start of the next, in every zone on every date", () => {
    fc.assert(
      fc.property(zone, isoDay, (tz, day) => {
        const next = new Date(Date.parse(`${day}T00:00:00Z`) + DAY)
          .toISOString()
          .slice(0, 10);
        expect(startOfNextDayUtc(day, tz).getTime()).toBe(
          startOfDayUtc(next, tz).getTime(),
        );
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("[invariant] start is strictly before end, and a day is never shorter than 21 hours or longer than 27, in every zone on every date", () => {
    fc.assert(
      fc.property(zone, isoDay, (tz, day) => {
        const length =
          startOfNextDayUtc(day, tz).getTime() -
          startOfDayUtc(day, tz).getTime();
        expect(length).toBeGreaterThanOrEqual(21 * HOUR);
        expect(length).toBeLessThanOrEqual(27 * HOUR);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("[invariant] a range of N calendar days away from clock changes covers exactly N x 24 hours", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("UTC", "Asia/Kolkata", "Asia/Tokyo", "Asia/Dubai"),
        isoDay,
        fc.integer({ min: 0, max: 400 }),
        (tz, startDay, extraDays) => {
          const endDay = new Date(
            Date.parse(`${startDay}T00:00:00Z`) + extraDays * DAY,
          )
            .toISOString()
            .slice(0, 10);
          expect(
            startOfNextDayUtc(endDay, tz).getTime() -
              startOfDayUtc(startDay, tz).getTime(),
          ).toBe((extraDays + 1) * DAY);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("[proved: exhaustive] for every day of 2025 through 2028 in 15 major zones (DST days included), the day starts at local 00:00:00 of that date and the previous millisecond is the previous date", () => {
    for (const tz of MIDNIGHT_SAFE_ZONES) {
      for (let d = Date.UTC(2025, 0, 1); d < Date.UTC(2029, 0, 1); d += DAY) {
        const day = new Date(d).toISOString().slice(0, 10);
        const start = startOfDayUtc(day, tz).getTime();
        const at = localParts(start, tz);
        if (at.date !== day || at.time !== "00:00:00")
          throw new Error(`${tz} ${day}: starts at ${at.date} ${at.time}`);
        if (localParts(start - 1, tz).date === day)
          throw new Error(`${tz} ${day}: starts late`);
      }
    }
  });

  /*
   * COUNTEREXAMPLES. fromZonedComponents reads the zone's offset once, at
   * "the wall-clock time as if it were UTC", and assumes the same offset holds
   * at the real instant. When a clock change falls between those two instants
   * the result is off by the size of the change. That happens on every
   * clock-change day in zones far east of UTC (Australia, New Zealand, Fiji),
   * and in zones that change clocks at midnight (Egypt, Lebanon, Israel,
   * Chile, Palestine). A full scan of 2015-2030 found 51 zones affected.
   * The module documents the opposite ("handles DST correctly").
   */
  it.failing(
    "[counterexample] Australia/Sydney 2026-10-04 (clocks go forward): the day should start at local midnight, 2026-10-03T14:00Z, but starts an hour early inside 3 October",
    () => {
      // Expected 2026-10-03T14:00:00.000Z (00:00 AEST). Actual 13:00Z, which
      // is 23:00 on 3 October, so that hour is counted in both the 4 October
      // range filter and the 3 October daily bucket.
      expect(
        startOfDayUtc("2026-10-04", "Australia/Sydney").toISOString(),
      ).toBe("2026-10-03T14:00:00.000Z");
    },
  );

  it.failing(
    "[counterexample] Australia/Sydney 2026-04-05 (clocks go back): an event at 00:30 local on 5 April is left out of 5 April's range",
    () => {
      // 2026-04-04T13:30Z is 00:30 AEDT on 5 April. Expected: inside the
      // range for 2026-04-05. Actual: the range starts at 14:00Z (01:00 local).
      const event = Date.parse("2026-04-04T13:30:00Z");
      expect(localParts(event, "Australia/Sydney").date).toBe("2026-04-05");
      expect(
        startOfDayUtc("2026-04-05", "Australia/Sydney").getTime(),
      ).toBeLessThanOrEqual(event);
    },
  );

  it.failing(
    "[counterexample] Africa/Cairo 2026-04-24 (midnight does not exist): the day should start at the first instant of 24 April, but starts at 23:00 on 23 April",
    () => {
      // Expected 2026-04-23T21:00Z + 1h = 22:00Z (01:00 EEST, first instant of
      // the 24th; the module's own comment promises the post-transition
      // instant). Actual 21:00Z, which is 23:00 on the 23rd.
      const start = startOfDayUtc("2026-04-24", "Africa/Cairo").getTime();
      expect(localParts(start, "Africa/Cairo").date).toBe("2026-04-24");
    },
  );

  it("[invariant] a malformed date string is refused, never silently read as another day", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 12 }), zone, (raw, tz) => {
        fc.pre(!/^\d{4}-\d{2}-\d{2}$/.test(raw));
        expect(() => startOfDayUtc(raw, tz)).toThrow("Invalid date string");
        expect(() => startOfNextDayUtc(raw, tz)).toThrow("Invalid date string");
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

describe("timezone validation properties", () => {
  it("[proved: exhaustive] every IANA zone the runtime knows is accepted, and each one yields a real date for start and end of day", () => {
    for (const tz of ALL_ZONES) {
      expect(isValidIanaTimezone(tz)).toBe(true);
      expect(Number.isNaN(startOfDayUtc("2026-06-15", tz).getTime())).toBe(
        false,
      );
    }
  });

  it("[invariant] an accepted timezone holds only letters, digits and _ + - / so it is safe inside the quoted SQL literal analytics builds from it", () => {
    const hostile = fc.oneof(
      fc.string({ maxLength: 30 }),
      fc
        .tuple(zone, fc.string({ maxLength: 8 }), fc.boolean())
        .map(([tz, extra, front]) => (front ? extra + tz : tz + extra)),
      fc
        .tuple(
          zone,
          fc.constantFrom("'", '"', ";", " ", "\n", "\\", "--", "\u0000", ")"),
          fc.nat({ max: 20 }),
        )
        .map(([tz, ch, at]) => {
          const i = Math.min(at, tz.length);
          return tz.slice(0, i) + ch + tz.slice(i);
        }),
    );
    fc.assert(
      fc.property(hostile, (candidate) => {
        if (isValidIanaTimezone(candidate)) {
          expect(candidate).toMatch(/^[A-Za-z0-9_+\-/]+$/);
        }
      }),
      { numRuns: NUM_RUNS * 5 },
    );
  });

  it("[invariant] nothing without a slash is accepted except the literal UTC (no EST / PST / GMT fixed-offset shorthand), and no non-string is", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string({ maxLength: 10 }).filter((s) => !s.includes("/")),
          fc.constantFrom("EST", "PST", "GMT", "CET", "MST", "utc", "Z", ""),
          fc.integer(),
          fc.constant(null),
          fc.constant(undefined),
          fc.object(),
        ),
        (candidate) => {
          expect(isValidIanaTimezone(candidate)).toBe(candidate === "UTC");
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});

describe("export timestamp properties", () => {
  it("[invariant] resolveTimeZone always returns a zone the formatter accepts, for any client-supplied string", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string({ maxLength: 30 }),
          zone,
          fc.constant(null),
          fc.constant(undefined),
        ),
        (raw) => {
          const resolved = resolveTimeZone(raw);
          expect(() => createTimestampFormatter(resolved)).not.toThrow();
          if (resolved !== raw) expect(resolved).toBe("UTC");
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("[invariant] every timestamp is rendered as YYYY-MM-DD HH:mm:ss with hour 00-23 (never 24), in every zone", () => {
    fc.assert(
      fc.property(zone, instant, (tz, t) => {
        const text = createTimestampFormatter(tz)(new Date(t));
        expect(text).toMatch(
          /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01]) ([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/,
        );
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("[invariant] in UTC the rendered timestamp is the ISO timestamp, to the second", () => {
    fc.assert(
      fc.property(instant, (t) => {
        expect(createTimestampFormatter("UTC")(new Date(t))).toBe(
          new Date(t).toISOString().slice(0, 19).replace("T", " "),
        );
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("[invariant] the rendered local date and the analytics day range agree: away from clock changes, a timestamp's date is the day whose range holds it", () => {
    fc.assert(
      fc.property(zone, instant, (tz, t) => {
        fc.pre(awayFromTransition(t, tz));
        const day = createTimestampFormatter(tz)(new Date(t)).slice(0, 10);
        expect(startOfDayUtc(day, tz).getTime()).toBeLessThanOrEqual(t);
        expect(startOfNextDayUtc(day, tz).getTime()).toBeGreaterThan(t);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("[invariant] local time order follows real time order when no clock change lies between two instants", () => {
    fc.assert(
      fc.property(
        zone,
        instant,
        fc.integer({ min: 1_000, max: 6 * HOUR }),
        (tz, t, gap) => {
          fc.pre(awayFromTransition(t, tz));
          const format = createTimestampFormatter(tz);
          expect(format(new Date(t)) < format(new Date(t + gap))).toBe(true);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});
