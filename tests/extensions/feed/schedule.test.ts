import { describe, it, expect } from "vitest";
import { plannedTimes, timesForCount } from "../../../src/extensions/feed/ui-src/schedule.js";

describe("Feed daily count schedule", () => {
    it("starts at local midnight and spreads runs evenly", () => {
        expect(timesForCount(1)).toEqual(["00:00"]);
        expect(timesForCount(2)).toEqual(["00:00", "12:00"]);
        expect(timesForCount(3)).toEqual(["00:00", "08:00", "16:00"]);
        expect(timesForCount(4)).toEqual(["00:00", "06:00", "12:00", "18:00"]);
        expect(timesForCount(5)).toEqual(["00:00", "04:48", "09:36", "14:24", "19:12"]);
    });

    it("stays valid and distinct for every allowed count", () => {
        for (let count = 1; count <= 24; count++) {
            const times = timesForCount(count);
            expect(times, String(count)).toHaveLength(count);
            expect(times[0]).toBe("00:00");
            expect(new Set(times).size).toBe(count);
            for (const time of times) expect(time).toMatch(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
            expect(times).toEqual([...times].sort());
        }
        expect(timesForCount(24)[23]).toBe("23:00");
        expect(timesForCount(0)).toEqual(["00:00"]);
        expect(timesForCount(99)).toHaveLength(24);
    });
});

it("preserves stored execution times when an unrelated setting changes", () => {
    expect(plannedTimes(1, ["08:00"])).toEqual(["08:00"]);
    expect(plannedTimes(3, ["01:00","09:00","17:00"])).toEqual(["01:00","09:00","17:00"]);
    expect(plannedTimes(2, ["08:00"])).toEqual(["00:00","12:00"]);
});
