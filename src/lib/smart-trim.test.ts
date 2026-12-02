import { describe, expect, it } from "vitest";
import { fitSmartTrimCuts, sampleFrameTimes, SMART_TRIM_MAX_FRAMES } from "./smart-trim";

describe("Smart Trim helpers", () => {
  it("samples across the source while staying within the 20-frame cap", () => {
    const times = sampleFrameTimes(60);
    expect(times.length).toBe(SMART_TRIM_MAX_FRAMES);
    expect(times[0]).toBeGreaterThan(0);
    expect(times[times.length - 1]).toBeLessThan(60);
  });

  it("fits the selected montage to the requested 7-second runtime", () => {
    const cuts = fitSmartTrimCuts(
      [
        { startSeconds: 2, endSeconds: 4, description: "Product enters cart" },
        { startSeconds: 12, endSeconds: 14, description: "Cart updates" },
      ],
      7,
      20,
    );
    const runtime = cuts.reduce((sum, cut) => sum + cut.endSeconds - cut.startSeconds, 0);
    expect(runtime).toBe(7);
  });

  it("rejects a target longer than its source", () => {
    expect(() => fitSmartTrimCuts([{ startSeconds: 0, endSeconds: 2, description: "Moment" }], 7, 6)).toThrow(
      "The montage cannot be longer than the source video.",
    );
  });
});