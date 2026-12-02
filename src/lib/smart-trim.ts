export const SMART_TRIM_DEFAULT_DURATION = 7;
export const SMART_TRIM_MAX_FRAMES = 20;
export const SMART_TRIM_MAX_CUTS = 8;
const MIN_CUT_SECONDS = 0.25;

export type SmartTrimFrame = {
  timeSeconds: number;
  base64: string;
};

export type SmartTrimCut = {
  startSeconds: number;
  endSeconds: number;
  description: string;
  confidence?: number;
};

/** Spread a small, bounded set of samples across the full source clip. */
export function sampleFrameTimes(durationSeconds: number, maxFrames = SMART_TRIM_MAX_FRAMES): number[] {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return [];

  const limit = Math.max(1, Math.min(SMART_TRIM_MAX_FRAMES, Math.floor(maxFrames)));
  const count = Math.min(limit, Math.max(2, Math.ceil(durationSeconds / 1.5)));
  if (count === 1) return [Math.round((durationSeconds / 2) * 100) / 100];

  const start = Math.min(0.25, durationSeconds / 4);
  const end = Math.max(start, durationSeconds - Math.min(0.15, durationSeconds / 4));
  return Array.from({ length: count }, (_, index) => {
    const time = start + ((end - start) * index) / (count - 1);
    return Math.round(time * 100) / 100;
  });
}

/** Clamp editable cut ranges and make the montage add up to its requested runtime. */
export function fitSmartTrimCuts(
  cuts: SmartTrimCut[],
  targetDuration: number,
  sourceDuration: number,
): SmartTrimCut[] {
  if (!Number.isFinite(sourceDuration) || sourceDuration < 1) {
    throw new Error("The source video must be at least one second long.");
  }
  if (!Number.isFinite(targetDuration) || targetDuration < 1 || targetDuration > 30) {
    throw new Error("Choose a montage length between 1 and 30 seconds.");
  }
  if (targetDuration > sourceDuration) {
    throw new Error("The montage cannot be longer than the source video.");
  }
  if (cuts.length === 0 || cuts.length > SMART_TRIM_MAX_CUTS) {
    throw new Error("Keep between 1 and 8 selected moments.");
  }

  const fitted = cuts
    .map((cut) => {
      const startSeconds = Math.max(0, Math.min(sourceDuration, Number(cut.startSeconds)));
      const endSeconds = Math.max(0, Math.min(sourceDuration, Number(cut.endSeconds)));
      return {
        startSeconds,
        endSeconds,
        description: String(cut.description ?? "Selected moment").trim().slice(0, 160) || "Selected moment",
        ...(Number.isFinite(cut.confidence)
          ? { confidence: Math.max(0, Math.min(1, Number(cut.confidence))) }
          : {}),
      };
    })
    .filter((cut) => cut.endSeconds - cut.startSeconds >= MIN_CUT_SECONDS);

  if (fitted.length === 0) throw new Error("At least one cut must be 0.25 seconds or longer.");
  if (targetDuration < fitted.length * MIN_CUT_SECONDS) {
    throw new Error("The selected montage is too short for that many cuts. Remove a cut or increase the length.");
  }

  let total = fitted.reduce((sum, cut) => sum + cut.endSeconds - cut.startSeconds, 0);
  if (total > targetDuration) {
    let excess = total - targetDuration;
    for (let index = fitted.length - 1; index >= 0 && excess > 0.0001; index--) {
      const cut = fitted[index];
      if (!cut) continue;
      const available = Math.max(0, cut.endSeconds - cut.startSeconds - MIN_CUT_SECONDS);
      const trim = Math.min(available, excess);
      cut.endSeconds -= trim;
      excess -= trim;
    }
    if (excess > 0.001) throw new Error("These cuts cannot fit the requested montage length.");
  } else if (total < targetDuration) {
    let remaining = targetDuration - total;
    for (let index = fitted.length - 1; index >= 0 && remaining > 0.0001; index--) {
      const cut = fitted[index];
      if (!cut) continue;
      const after = Math.max(0, sourceDuration - cut.endSeconds);
      const extendAfter = Math.min(after, remaining);
      cut.endSeconds += extendAfter;
      remaining -= extendAfter;

      const before = Math.max(0, cut.startSeconds);
      const extendBefore = Math.min(before, remaining);
      cut.startSeconds -= extendBefore;
      remaining -= extendBefore;
    }
    if (remaining > 0.001) throw new Error("There is not enough source footage to reach the requested length.");
  }

  total = fitted.reduce((sum, cut) => sum + cut.endSeconds - cut.startSeconds, 0);
  const correction = targetDuration - total;
  const last = fitted[fitted.length - 1];
  if (last && Math.abs(correction) > 0.0001 && last.endSeconds + correction <= sourceDuration) {
    last.endSeconds += correction;
  }

  return fitted.map((cut) => ({
    ...cut,
    startSeconds: Math.round(cut.startSeconds * 1000) / 1000,
    endSeconds: Math.round(cut.endSeconds * 1000) / 1000,
  }));
}