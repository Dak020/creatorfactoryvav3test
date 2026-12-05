import { useEffect, useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { Check, Loader2, RotateCcw, Scissors, Sparkles, Trash2 } from "lucide-react";
import { toast } from "sonner";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { supabase } from "@/integrations/supabase/client";
import { analyzeSmartTrimFn } from "@/lib/smart-trim.functions";
import { fitSmartTrimCuts, SMART_TRIM_DEFAULT_DURATION, type SmartTrimCut } from "@/lib/smart-trim";
import { extractVideoFrames } from "@/lib/video/frame-extractor";
import { signedUrl } from "@/lib/db";
import { OUT_H, OUT_W } from "@/lib/render/pipeline";

type SmartTrimAsset = {
  id: string;
  filename: string;
  storage_path: string;
  duration: number | null;
};

type RenderedMontage = {
  blob: Blob;
  extension: "mp4" | "webm";
  mimeType: string;
  sourceName: string;
  durationSeconds: number;
};

type SmartTrimDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  assets: SmartTrimAsset[];
  userId: string | null;
  projectId: string | null;
};

const DURATION_PRESETS = [5, 7, 10, 15];

export function SmartTrimDialog({
  open,
  onOpenChange,
  assets,
  userId,
  projectId,
}: SmartTrimDialogProps) {
  const queryClient = useQueryClient();
  const analyze = useServerFn(analyzeSmartTrimFn);
  const [selectedAssetId, setSelectedAssetId] = useState("");
  const [prompt, setPrompt] = useState("");
  const [targetDuration, setTargetDuration] = useState(SMART_TRIM_DEFAULT_DURATION);
  const [sourceDuration, setSourceDuration] = useState<number | null>(null);
  const [cuts, setCuts] = useState<SmartTrimCut[]>([]);
  const [analyzing, setAnalyzing] = useState(false);
  const [rendering, setRendering] = useState(false);
  const [saving, setSaving] = useState(false);
  const [renderProgress, setRenderProgress] = useState(0);
  const [rendered, setRendered] = useState<RenderedMontage | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const selectedAsset = useMemo(
    () => assets.find((asset) => asset.id === selectedAssetId) ?? null,
    [assets, selectedAssetId],
  );
  const busy = analyzing || rendering || saving;
  const knownDuration = sourceDuration ?? selectedAsset?.duration ?? null;
  const targetExceedsSource = knownDuration !== null && targetDuration > knownDuration;
  const cutDuration = cuts.reduce(
    (total, cut) => total + Math.max(0, cut.endSeconds - cut.startSeconds),
    0,
  );

  useEffect(() => {
    if (!open) return;
    setSelectedAssetId((current) =>
      assets.some((asset) => asset.id === current) ? current : (assets[0]?.id ?? ""),
    );
  }, [assets, open]);

  useEffect(() => {
    if (!rendered) {
      setPreviewUrl(null);
      return;
    }
    const url = URL.createObjectURL(rendered.blob);
    setPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [rendered]);

  function chooseAsset(id: string) {
    setSelectedAssetId(id);
    setSourceDuration(null);
    setCuts([]);
    setRendered(null);
    setSaved(false);
  }

  async function findMoments() {
    if (!selectedAsset) {
      toast.error("Choose a source clip first.");
      return;
    }
    if (prompt.trim().length < 3) {
      toast.error("Describe the moment you want to find.");
      return;
    }
    setAnalyzing(true);
    setCuts([]);
    setRendered(null);
    setSaved(false);
    try {
      const url = await signedUrl("media", selectedAsset.storage_path, 60 * 60);
      if (!url) throw new Error("Could not open this source clip. Try selecting it again.");
      const sampled = await extractVideoFrames(url);
      setSourceDuration(sampled.durationSeconds);
      if (targetDuration > sampled.durationSeconds) {
        throw new Error("The requested montage is longer than this source clip.");
      }
      const result = await analyze({
        data: {
          mediaAssetId: selectedAsset.id,
          prompt: prompt.trim(),
          targetDuration,
          sourceDuration: sampled.durationSeconds,
          frames: sampled.frames,
        },
      });
      setCuts(result.cuts);
      if (result.cuts.length === 0) toast.info("No moments were found. Try a more specific description.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not analyze this clip.");
    } finally {
      setAnalyzing(false);
    }
  }

  async function renderMontage() {
    if (!selectedAsset || sourceDuration === null || cuts.length === 0) return;
    setRendering(true);
    setRenderProgress(0);
    setRendered(null);
    setSaved(false);
    try {
      const fittedCuts = fitSmartTrimCuts(cuts, targetDuration, sourceDuration);
      const url = await signedUrl("media", selectedAsset.storage_path, 60 * 60);
      if (!url) throw new Error("Could not open this source clip. Try selecting it again.");
      const { renderSequence } = await import("@/lib/render/sequence-render");
      const result = await renderSequence({
        segments: fittedCuts.map((cut) => ({
          url,
          sourceIn: cut.startSeconds,
          sourceOut: cut.endSeconds,
          speed: 1,
          outputDuration: cut.endSeconds - cut.startSeconds,
        })),
        durationSeconds: targetDuration,
        width: OUT_W,
        height: OUT_H,
        text: "",
        placement: "top",
        withAudio: true,
        onProgress: setRenderProgress,
      });
      setRendered({
        blob: result.blob,
        extension: result.extension,
        mimeType: result.mimeType,
        sourceName: selectedAsset.filename,
        durationSeconds: targetDuration,
      });
      toast.success("Montage rendered. Preview it, then save it to this project.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not render this montage.");
    } finally {
      setRendering(false);
    }
  }

  async function saveMontage() {
    if (!userId || !projectId || !rendered) {
      toast.error("Choose a project and sign in before saving this montage.");
      return;
    }
    setSaving(true);
    const filenameStem = rendered.sourceName
      .replace(/\.[^/.]+$/, "")
      .replace(/[^a-zA-Z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "clip";
    const filename = `${filenameStem}-smart-trim-${Math.round(rendered.durationSeconds)}s.${rendered.extension}`;
    const path = `${userId}/${crypto.randomUUID()}.${rendered.extension}`;
    let uploaded = false;
    try {
      const { error: uploadError } = await supabase.storage
        .from("media")
        .upload(path, rendered.blob, { contentType: rendered.mimeType, upsert: false });
      if (uploadError) throw new Error(`Saving the video failed: ${uploadError.message}`);
      uploaded = true;

      const { error: insertError } = await supabase.from("media_assets").insert({
        user_id: userId,
        project_id: projectId,
        storage_path: path,
        filename,
        duration: rendered.durationSeconds,
        width: OUT_W,
        height: OUT_H,
        size_bytes: rendered.blob.size,
        category: "Other",
      });
      if (insertError) throw new Error(`Saving the clip to this project failed: ${insertError.message}`);

      setSaved(true);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["studio-assets"] }),
        queryClient.invalidateQueries({ queryKey: ["media"] }),
        queryClient.invalidateQueries({ queryKey: ["project"] }),
      ]);
      toast.success("Smart Trim montage saved to this project.");
    } catch (error) {
      if (uploaded) await supabase.storage.from("media").remove([path]);
      toast.error(error instanceof Error ? error.message : "Could not save this montage.");
    } finally {
      setSaving(false);
    }
  }

  function updateCut(index: number, field: "startSeconds" | "endSeconds", value: string) {
    const nextValue = value === "" ? Number.NaN : Number(value);
    setCuts((current) =>
      current.map((cut, cutIndex) => (cutIndex === index ? { ...cut, [field]: nextValue } : cut)),
    );
    setRendered(null);
    setSaved(false);
  }

  function removeCut(index: number) {
    setCuts((current) => current.filter((_, cutIndex) => cutIndex !== index));
    setRendered(null);
    setSaved(false);
  }

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => !busy && onOpenChange(nextOpen)}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Scissors className="size-5" /> Smart Trim
          </DialogTitle>
          <DialogDescription>Build a short montage from moments in your source clip.</DialogDescription>
        </DialogHeader>

        <div className="space-y-5">
          <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_180px]">
            <div className="space-y-2">
              <Label htmlFor="smart-trim-source">Source clip</Label>
              {assets.length > 0 ? (
                <Select value={selectedAssetId} onValueChange={chooseAsset} disabled={busy}>
                  <SelectTrigger id="smart-trim-source">
                    <SelectValue placeholder="Choose a clip" />
                  </SelectTrigger>
                  <SelectContent>
                    {assets.map((asset) => (
                      <SelectItem key={asset.id} value={asset.id}>
                        {asset.filename}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : (
                <p className="rounded-md border border-dashed border-border px-3 py-2 text-sm text-muted-foreground">
                  Upload a source clip to this project first.
                </p>
              )}
            </div>
            <div className="space-y-2">
              <Label htmlFor="smart-trim-duration">Montage length</Label>
              <div className="flex items-center gap-2">
                <Input
                  id="smart-trim-duration"
                  type="number"
                  min={1}
                  max={30}
                  step={1}
                  value={targetDuration}
                  disabled={busy}
                  onChange={(event) => {
                    setTargetDuration(Number(event.target.value));
                    setCuts([]);
                    setRendered(null);
                    setSaved(false);
                  }}
                  className="w-24"
                />
                <span className="text-sm text-muted-foreground">seconds</span>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap gap-2" aria-label="Montage length presets">
            {DURATION_PRESETS.map((duration) => (
              <Button
                key={duration}
                type="button"
                size="sm"
                variant={targetDuration === duration ? "secondary" : "outline"}
                disabled={busy || (knownDuration !== null && duration > knownDuration)}
                onClick={() => {
                  setTargetDuration(duration);
                  setCuts([]);
                  setRendered(null);
                  setSaved(false);
                }}
              >
                {duration}s
              </Button>
            ))}
          </div>

          <div className="space-y-2">
            <Label htmlFor="smart-trim-prompt">What should the AI find?</Label>
            <Textarea
              id="smart-trim-prompt"
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              placeholder="For example: show the moments when products are added to the cart."
              maxLength={500}
              disabled={busy}
              className="min-h-24"
            />
            <p className="text-xs text-muted-foreground">
              Smart Trim uses the active Gemini connection in AI provider settings.
            </p>
          </div>

          {targetExceedsSource ? (
            <p role="alert" className="text-sm text-destructive">
              The montage length is longer than the source clip.
            </p>
          ) : null}

          <div className="flex flex-wrap items-center gap-3">
            <Button
              type="button"
              onClick={() => void findMoments()}
              disabled={busy || !selectedAsset || prompt.trim().length < 3 || targetExceedsSource}
            >
              {analyzing ? <Loader2 className="animate-spin" /> : <Sparkles />}
              {cuts.length > 0 ? "Analyze again" : "Find moments"}
            </Button>
            {sourceDuration !== null ? (
              <span className="text-xs text-muted-foreground">
                Source {sourceDuration.toFixed(1)}s · {cuts.length} selected moment{cuts.length === 1 ? "" : "s"}
              </span>
            ) : null}
          </div>

          {analyzing ? (
            <p role="status" className="text-sm text-muted-foreground">
              Sampling the clip and asking Gemini to find matching moments…
            </p>
          ) : null}

          {cuts.length > 0 ? (
            <section className="space-y-3 border-t border-border pt-4" aria-label="Suggested moments">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold">Suggested moments</h3>
                <span className="text-xs text-muted-foreground">
                  {cutDuration.toFixed(1)}s selected · target {targetDuration}s
                </span>
              </div>
              <div className="divide-y divide-border">
                {cuts.map((cut, index) => (
                  <div key={`${index}-${cut.description}`} className="grid gap-3 py-3 sm:grid-cols-[minmax(0,1fr)_220px_40px] sm:items-center">
                    <p className="min-w-0 text-sm">{cut.description}</p>
                    <div className="grid grid-cols-2 gap-2">
                      <div className="space-y-1">
                        <Label htmlFor={`smart-trim-start-${index}`} className="text-xs text-muted-foreground">
                          Start (s)
                        </Label>
                        <Input
                          id={`smart-trim-start-${index}`}
                          type="number"
                          min={0}
                          max={sourceDuration ?? undefined}
                          step={0.1}
                          value={Number.isFinite(cut.startSeconds) ? cut.startSeconds : ""}
                          disabled={busy}
                          onChange={(event) => updateCut(index, "startSeconds", event.target.value)}
                          aria-label={`Start time for moment ${index + 1}`}
                        />
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor={`smart-trim-end-${index}`} className="text-xs text-muted-foreground">
                          End (s)
                        </Label>
                        <Input
                          id={`smart-trim-end-${index}`}
                          type="number"
                          min={0}
                          max={sourceDuration ?? undefined}
                          step={0.1}
                          value={Number.isFinite(cut.endSeconds) ? cut.endSeconds : ""}
                          disabled={busy}
                          onChange={(event) => updateCut(index, "endSeconds", event.target.value)}
                          aria-label={`End time for moment ${index + 1}`}
                        />
                      </div>
                    </div>
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      aria-label={`Remove moment ${index + 1}`}
                      title="Remove moment"
                      disabled={busy}
                      onClick={() => removeCut(index)}
                    >
                      <Trash2 />
                    </Button>
                  </div>
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <Button type="button" onClick={() => void renderMontage()} disabled={busy || cuts.length === 0 || targetExceedsSource}>
                  {rendering ? <Loader2 className="animate-spin" /> : <Scissors />}
                  Render montage
                </Button>
                {rendering ? (
                  <div className="min-w-40 flex-1 space-y-1" role="status" aria-live="polite">
                    <Progress value={renderProgress} />
                    <p className="text-xs text-muted-foreground">Rendering {Math.round(renderProgress)}%</p>
                  </div>
                ) : null}
              </div>
            </section>
          ) : null}

          {rendered && previewUrl ? (
            <section className="space-y-3 border-t border-border pt-4" aria-label="Montage preview">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold">Preview</h3>
                {saved ? (
                  <span className="inline-flex items-center gap-1 text-sm text-muted-foreground">
                    <Check className="size-4" /> Saved to project
                  </span>
                ) : null}
              </div>
              <video
                src={previewUrl}
                controls
                playsInline
                preload="metadata"
                className="mx-auto aspect-[9/16] max-h-[45vh] w-auto max-w-full bg-black"
              />
              <div className="flex flex-wrap items-center gap-2">
                <Button type="button" onClick={() => void saveMontage()} disabled={busy || saved || !projectId || !userId}>
                  {saving ? <Loader2 className="animate-spin" /> : saved ? <Check /> : <Sparkles />}
                  {saved ? "Saved" : "Save to project"}
                </Button>
                <Button type="button" variant="outline" onClick={() => setRendered(null)} disabled={busy}>
                  <RotateCcw /> Discard preview
                </Button>
                {!projectId ? <span className="text-xs text-muted-foreground">Select a project to save this montage.</span> : null}
              </div>
            </section>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}