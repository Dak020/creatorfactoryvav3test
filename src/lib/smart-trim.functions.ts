import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import {
  fitSmartTrimCuts,
  SMART_TRIM_MAX_CUTS,
  SMART_TRIM_MAX_FRAMES,
  type SmartTrimCut,
} from "@/lib/smart-trim";

const FrameSchema = z.object({
  timeSeconds: z.number().finite().min(0).max(600),
  base64: z.string().min(1).max(120_000),
});

const AnalyzeSchema = z
  .object({
    mediaAssetId: z.string().uuid(),
    prompt: z.string().trim().min(3).max(500),
    targetDuration: z.number().int().min(1).max(30),
    sourceDuration: z.number().finite().min(1).max(600),
    frames: z.array(FrameSchema).min(1).max(SMART_TRIM_MAX_FRAMES),
  })
  .superRefine((input, ctx) => {
    const totalCharacters = input.frames.reduce((sum, frame) => sum + frame.base64.length, 0);
    if (totalCharacters > 1_500_000) {
      ctx.addIssue({ code: "custom", message: "The sampled frames are too large to analyze." });
    }
    if (input.frames.some((frame) => frame.timeSeconds > input.sourceDuration)) {
      ctx.addIssue({ code: "custom", message: "A sampled frame falls outside the source video." });
    }
    if (input.targetDuration > input.sourceDuration) {
      ctx.addIssue({ code: "custom", message: "The montage cannot be longer than the source video." });
    }
  });

function readModelText(payload: unknown): string {
  if (!payload || typeof payload !== "object") return "";
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices)) return "";
  const first = choices[0];
  if (!first || typeof first !== "object") return "";
  const message = (first as { message?: unknown }).message;
  if (!message || typeof message !== "object") return "";
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
      ? (part as { text: string }).text
      : ""))
    .join("\n");
}

function parseCuts(text: string): SmartTrimCut[] {
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start < 0 || end <= start) throw new Error("Gemini returned an unreadable cut list. Try again.");
    parsed = JSON.parse(cleaned.slice(start, end + 1));
  }

  if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as { cuts?: unknown }).cuts)) {
    throw new Error("Gemini did not return any video moments. Try a more specific description.");
  }

  const rawCuts = (parsed as { cuts: unknown[] }).cuts.slice(0, SMART_TRIM_MAX_CUTS);
  const cuts = rawCuts.map((raw, index): SmartTrimCut => {
    if (!raw || typeof raw !== "object") throw new Error(`Gemini returned an invalid moment (${index + 1}).`);
    const cut = raw as Record<string, unknown>;
    const startSeconds = Number(cut["startSeconds"]);
    const endSeconds = Number(cut["endSeconds"]);
    const description =
      typeof cut["description"] === "string" ? cut["description"].trim() : "Selected moment";
    if (!Number.isFinite(startSeconds) || !Number.isFinite(endSeconds)) {
      throw new Error(`Gemini returned invalid timestamps for moment ${index + 1}.`);
    }
    const confidence = Number(cut["confidence"]);
    return {
      startSeconds,
      endSeconds,
      description: description.slice(0, 160) || "Selected moment",
      ...(Number.isFinite(confidence) ? { confidence } : {}),
    };
  });
  if (cuts.length === 0) throw new Error("Gemini did not find any usable moments. Try another description.");
  return cuts;
}

export const analyzeSmartTrimFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => AnalyzeSchema.parse(input))
  .handler(async ({ data, context }) => {
    const { data: asset, error: assetError } = await context.supabase
      .from("media_assets")
      .select("id, storage_path")
      .eq("id", data.mediaAssetId)
      .eq("user_id", context.userId)
      .maybeSingle();
    if (assetError || !asset) throw new Error("That source clip is not available in your account.");

    const { data: credential, error: credentialError } = await context.supabase
      .from("ai_credentials")
      .select("base_url, model, api_key")
      .eq("user_id", context.userId)
      .eq("is_active", true)
      .maybeSingle();
    if (credentialError || !credential?.api_key || !credential.base_url || !credential.model) {
      throw new Error("Connect and activate a Gemini API key in AI provider settings to use Smart Trim.");
    }

    let baseUrl: URL;
    try {
      baseUrl = new URL(credential.base_url);
    } catch {
      throw new Error("The active AI provider URL is not valid. Check AI provider settings.");
    }
    if (
      baseUrl.protocol !== "https:" ||
      baseUrl.hostname !== "generativelanguage.googleapis.com" ||
      baseUrl.port ||
      baseUrl.username ||
      baseUrl.password ||
      baseUrl.search ||
      baseUrl.hash ||
      !credential.model.toLowerCase().includes("gemini")
    ) {
      throw new Error("Select a Google Gemini connection in AI provider settings before analyzing a clip.");
    }

    const userContent = [
      {
        type: "text",
        text: [
          `Find moments matching this request: ${data.prompt}`,
          `Source duration: ${data.sourceDuration.toFixed(2)} seconds.`,
          `Create a fast-paced montage that totals exactly ${data.targetDuration} seconds.`,
          "Each image is labeled with its timestamp. Choose up to 8 distinct, chronological source ranges.",
          "Return only JSON in this shape: {\"cuts\":[{\"startSeconds\":0.0,\"endSeconds\":1.5,\"description\":\"brief visible action\",\"confidence\":0.8}]}",
          "Use only visible evidence. Keep every range inside the source duration and each range at least 0.25 seconds.",
        ].join("\n"),
      },
      ...data.frames.flatMap((frame) => [
        { type: "text", text: `Frame timestamp: ${frame.timeSeconds.toFixed(2)} seconds` },
        {
          type: "image_url",
          image_url: { url: `data:image/jpeg;base64,${frame.base64}` },
        },
      ]),
    ];

    const endpoint = `${baseUrl.toString().replace(/\/+$/, "")}/chat/completions`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 55_000);
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${credential.api_key}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: credential.model,
          temperature: 0.35,
          max_tokens: 1400,
          messages: [
            {
              role: "system",
              content: "You analyze timestamped video frames and return concise, factual JSON cut ranges only.",
            },
            { role: "user", content: userContent },
          ],
        }),
        signal: controller.signal,
      });

      if (response.status === 401 || response.status === 403) {
        throw new Error("Google rejected the active Gemini API key. Check the key in AI provider settings.");
      }
      if (response.status === 429) throw new Error("Gemini is rate-limiting requests. Wait a moment and try again.");
      if (!response.ok) {
        throw new Error(`Gemini analysis failed (${response.status}). Check the model and key, then try again.`);
      }

      const payload: unknown = await response.json();
      const text = readModelText(payload);
      if (!text) throw new Error("Gemini returned an empty response. Try the analysis again.");
      const cuts = fitSmartTrimCuts(parseCuts(text), data.targetDuration, data.sourceDuration);
      return { cuts };
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        throw new Error("Gemini analysis took too long. Try again with a shorter source clip.");
      }
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  });