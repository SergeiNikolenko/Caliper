import type { FilamentInfo, GcodeToolpathData, LoadedModel, ViewMode } from '../types';
import { sanitizePublicError } from './publicErrors';

export interface MountedToolpathRecord {
  docId: string;
  revision: string;
  plateId: number | null;
  entry: string;
  data: GcodeToolpathData;
}

export type SwitchViewResult =
  | { ok: true; viewMode: ViewMode; plateId?: number | null; layer?: number; layerCount?: number; truncated?: boolean }
  | { ok: false; error: string };

export type GcodeEntryParser = (
  rawBytes: Uint8Array,
  entryPath: string,
  filaments: FilamentInfo[] | undefined,
  signal: AbortSignal,
) => Promise<GcodeToolpathData>;

export interface ToolpathHostContext {
  docId: string | null;
  revision: string | null;
  model: LoadedModel | null;
  activePlateId: number | null;
  getCurrentDocId: () => string | null;
  getCurrentRevision: () => string | null;
  getCurrentPlateId: () => number | null;
  commitPlate: (plateId: number | null) => void;
  onLoadingChange: (loading: boolean) => void;
  onViewModeChange: (mode: ViewMode) => void;
  onToolpathMounted: (data: GcodeToolpathData | null, layer?: number) => void;
  onStopPlaying: () => void;
  onToast?: (msg: string) => void;
  onRender?: () => void;
}

const MAX_CACHED_GCODES = 8;

export class PlateToolpathController {
  private reqSeq = 0;
  private activeAbort: AbortController | null = null;
  private pendingLayers = false;
  private viewMode: ViewMode = 'model';
  private mounted: MountedToolpathRecord | null = null;
  private readonly cache = new Map<string, GcodeToolpathData>();
  private readonly parseEntry: GcodeEntryParser;

  public constructor(parseEntry: GcodeEntryParser) {
    this.parseEntry = parseEntry;
  }

  public getMounted(): MountedToolpathRecord | null {
    return this.mounted;
  }

  public getViewMode(): ViewMode {
    return this.viewMode;
  }

  public isLayersRequested(): boolean {
    return this.viewMode === 'layers' || this.pendingLayers;
  }

  public setStandalone(record: MountedToolpathRecord): void {
    this.cancelPending();
    this.mounted = record;
    this.viewMode = 'layers';
  }

  public cancelPending(onLoadingChange?: (loading: boolean) => void): void {
    this.activeAbort?.abort();
    this.activeAbort = null;
    this.reqSeq++;
    this.pendingLayers = false;
    onLoadingChange?.(false);
  }

  public resetForDocument(onLoadingChange: (loading: boolean) => void): void {
    this.cancelPending(onLoadingChange);
    this.mounted = null;
    this.viewMode = 'model';
  }

  public evictDocument(docId: string): void {
    const prefix = `${docId}:`;
    for (const k of Array.from(this.cache.keys())) {
      if (k.startsWith(prefix)) this.cache.delete(k);
    }
  }

  public dispose(): void {
    this.cancelPending();
    this.mounted = null;
    this.cache.clear();
  }

  private pruneCache(): void {
    while (this.cache.size > MAX_CACHED_GCODES) {
      const oldest = this.cache.keys().next().value;
      if (!oldest) break;
      this.cache.delete(oldest);
    }
  }

  private clearMounted(ctx: ToolpathHostContext, keepPendingLayers: boolean): void {
    this.mounted = null;
    this.viewMode = 'model';
    if (!keepPendingLayers) this.pendingLayers = false;
    ctx.onToolpathMounted(null);
    ctx.onViewModeChange('model');
    ctx.onRender?.();
  }

  public async switchViewMode(
    mode: ViewMode,
    ctx: ToolpathHostContext,
    plateOverride?: number | null,
  ): Promise<SwitchViewResult> {
    const { model, docId, revision } = ctx;
    if (!model || !docId || !revision) {
      return { ok: false, error: 'No loaded model.' };
    }
    this.cancelPending(ctx.onLoadingChange);
    const reqSeq = this.reqSeq;
    ctx.onStopPlaying();

    if (mode === 'model') {
      this.viewMode = 'model';
      ctx.onViewModeChange('model');
      ctx.onRender?.();
      return { ok: true, viewMode: 'model' };
    }

    const targetPlateId = plateOverride !== undefined ? plateOverride : ctx.activePlateId;
    const mountGcode = (data: GcodeToolpathData, entryName: string): SwitchViewResult => {
      this.pendingLayers = false;
      ctx.onLoadingChange(false);
      if (plateOverride !== undefined) ctx.commitPlate(targetPlateId);
      const total = data.layers.length;
      this.mounted = {
        docId,
        revision,
        plateId: targetPlateId,
        entry: entryName,
        data,
      };
      this.viewMode = 'layers';
      ctx.onToolpathMounted(data, total);
      ctx.onViewModeChange('layers');
      ctx.onRender?.();
      return {
        ok: true,
        viewMode: 'layers',
        plateId: targetPlateId,
        layer: total,
        layerCount: total,
        ...(data.truncated ? { truncated: true } : {}),
      };
    };

    if (model.gcodeData) {
      return mountGcode(model.gcodeData, 'standalone');
    }
    if (!model.rawBytes || !model.embeddedGcodeEntries?.length) {
      this.clearMounted(ctx, false);
      const msg = 'No G-code toolpath available for this model.';
      ctx.onToast?.(msg);
      return { ok: false, error: msg };
    }
    const plateIdx = targetPlateId ?? 1;
    const preferred = `Metadata/plate_${plateIdx}.gcode`;
    const exactMatch = model.embeddedGcodeEntries.find((e) => e.toLowerCase() === preferred.toLowerCase());
    const allowSingleFallback = targetPlateId === null && model.embeddedGcodeEntries.length === 1 && (model.threeMf?.plates?.length ?? 0) <= 1;
    const entry = exactMatch || (allowSingleFallback ? model.embeddedGcodeEntries[0] : undefined);
    if (!entry) {
      this.clearMounted(ctx, false);
      const msg = `No sliced G-code available for plate ${plateIdx}.`;
      ctx.onToast?.(msg);
      return { ok: false, error: msg };
    }

    const cacheKey = `${docId}:${revision}:plate-${plateIdx}:${entry}`;
    const cached = this.cache.get(cacheKey);
    if (cached) {
      this.cache.delete(cacheKey);
      this.cache.set(cacheKey, cached);
      return mountGcode(cached, entry);
    }

    this.clearMounted(ctx, true);
    this.pendingLayers = true;
    const controller = new AbortController();
    this.activeAbort = controller;
    ctx.onLoadingChange(true);
    try {
      const parsed = await this.parseEntry(model.rawBytes, entry, model.threeMf?.filaments, controller.signal);
      if (
        controller.signal.aborted ||
        reqSeq !== this.reqSeq ||
        ctx.getCurrentDocId() !== docId ||
        ctx.getCurrentRevision() !== revision ||
        (plateOverride === undefined && ctx.getCurrentPlateId() !== targetPlateId)
      ) {
        return { ok: false, error: 'G-code layer request was superseded.' };
      }
      this.cache.set(cacheKey, parsed);
      this.pruneCache();
      return mountGcode(parsed, entry);
    } catch (err) {
      if (controller.signal.aborted || reqSeq !== this.reqSeq) {
        return { ok: false, error: 'G-code layer request was cancelled.' };
      }
      this.clearMounted(ctx, false);
      const msg = sanitizePublicError(err instanceof Error ? err.message : 'Could not parse embedded G-code');
      ctx.onToast?.(msg);
      return { ok: false, error: msg };
    } finally {
      if (this.activeAbort === controller) {
        this.activeAbort = null;
      }
      if (reqSeq === this.reqSeq) {
        this.pendingLayers = false;
        ctx.onLoadingChange(false);
      }
    }
  }

  public async selectPlate(plateId: number | null, ctx: ToolpathHostContext): Promise<SwitchViewResult> {
    if (this.isLayersRequested()) {
      return this.switchViewMode('layers', ctx, plateId);
    }
    this.cancelPending(ctx.onLoadingChange);
    if (this.mounted && this.mounted.plateId !== plateId) {
      this.mounted = null;
      ctx.onToolpathMounted(null);
    }
    ctx.commitPlate(plateId);
    ctx.onRender?.();
    return { ok: true, viewMode: 'model', plateId };
  }
}
