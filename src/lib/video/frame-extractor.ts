import { sampleFrameTimes, SMART_TRIM_MAX_FRAMES, type SmartTrimFrame } from "@/lib/smart-trim";

const MAX_FRAME_BASE64_CHARS = 120_000;
const MAX_FRAME_BATCH_CHARS = 1_500_000;

function waitForMetadata(video: HTMLVideoElement): Promise<void> {
  if (video.readyState >= HTMLMediaElement.HAVE_METADATA) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => finish(new Error("The source video took too long to open.")), 20_000);
    const onLoaded = () => finish();
    const onError = () => finish(new Error("The source video could not be opened for analysis."));
    function finish(error?: Error) {
      window.clearTimeout(timer);
      video.removeEventListener("loadedmetadata", onLoaded);
      video.removeEventListener("error", onError);
      if (error) reject(error);
      else resolve();
    }
    video.addEventListener("loadedmetadata", onLoaded, { once: true });
    video.addEventListener("error", onError, { once: true });
  });
}

function seekTo(video: HTMLVideoElement, timeSeconds: number): Promise<void> {
  if (Math.abs(video.currentTime - timeSeconds) < 0.04 && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      if (Math.abs(video.currentTime - timeSeconds) < 0.15 && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
        finish();
      } else {
        finish(new Error("The source video could not seek to a frame for analysis."));
      }
    }, 8_000);
    const onSeeked = () => finish();
    const onError = () => finish(new Error("The source video failed while seeking."));
    function finish(error?: Error) {
      window.clearTimeout(timer);
      video.removeEventListener("seeked", onSeeked);
      video.removeEventListener("error", onError);
      if (error) reject(error);
      else resolve();
    }
    video.addEventListener("seeked", onSeeked, { once: true });
    video.addEventListener("error", onError, { once: true });
    try {
      video.currentTime = timeSeconds;
    } catch {
      finish(new Error("The source video could not seek to a frame for analysis."));
    }
  });
}

function canvasToJpeg(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("A video frame could not be prepared for analysis."));
    }, "image/jpeg", quality);
  });
}

async function blobToBase64(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length)));
  }
  return btoa(binary);
}

function shrinkBatch(frames: SmartTrimFrame[]): SmartTrimFrame[] {
  let sampled = frames;
  while (sampled.length > 2 && sampled.reduce((sum, frame) => sum + frame.base64.length, 0) > MAX_FRAME_BATCH_CHARS) {
    sampled = sampled.filter((_, index) => index % 2 === 0 || index === frames.length - 1);
  }
  return sampled;
}

/** Extract a bounded set of timestamped, small JPEG frames from a signed source URL. */
export async function extractVideoFrames(sourceUrl: string): Promise<{ durationSeconds: number; frames: SmartTrimFrame[] }> {
  const video = document.createElement("video");
  video.crossOrigin = "anonymous";
  video.preload = "auto";
  video.muted = true;
  video.playsInline = true;

  try {
    const metadataReady = waitForMetadata(video);
    video.src = sourceUrl;
    video.load();
    await metadataReady;

    const durationSeconds = Number(video.duration);
    if (!Number.isFinite(durationSeconds) || durationSeconds < 1) {
      throw new Error("Smart Trim needs a source video that is at least one second long.");
    }

    const times = sampleFrameTimes(durationSeconds, SMART_TRIM_MAX_FRAMES);
    const canvas = document.createElement("canvas");
    const scale = Math.min(1, 480 / Math.max(video.videoWidth, video.videoHeight));
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Your browser could not prepare video frames.");

    const frames: SmartTrimFrame[] = [];
    for (const timeSeconds of times) {
      await seekTo(video, timeSeconds);
      context.drawImage(video, 0, 0, canvas.width, canvas.height);

      let blob = await canvasToJpeg(canvas, 0.46);
      if (blob.size > 90_000) blob = await canvasToJpeg(canvas, 0.3);
      const base64 = await blobToBase64(blob);
      if (base64.length > MAX_FRAME_BASE64_CHARS) {
        throw new Error("A sampled frame is too large to analyze. Try a shorter or smaller source video.");
      }
      frames.push({ timeSeconds, base64 });
    }

    const boundedFrames = shrinkBatch(frames);
    if (boundedFrames.length === 0) throw new Error("No usable frames were found in the source video.");
    return { durationSeconds, frames: boundedFrames };
  } finally {
    video.pause();
    video.removeAttribute("src");
    video.load();
  }
}