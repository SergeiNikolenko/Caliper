import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CaliperBridge, decodeBase64 } from './bridge/mcpBridge';
import { AnnotationLayer, AnnotateToggle, type InitialDraftSeed } from './components/AnnotationLayer';
import { buildSelectionModelContext, type AnnotationBatchPayload } from './components/annotationContext';
import { AssemblyDrawer } from './components/AssemblyDrawer';
import { CubeIcon, PauseIcon, PlayIcon } from './components/AtlasIcons';
import { CodexCapsule } from './components/CodexCapsule';
import { CodexSlider } from './components/CodexControls';
import { EmptyState } from './components/EmptyState';
import { RightRail } from './components/RightRail';
import { SelectionBar } from './components/SelectionBar';
import { DocumentSwitcher } from './components/TabStrip';
import { ViewCube } from './components/ViewCube';
import { formatManifoldText } from './engine/geometryMath';
import { PlateToolpathController, type ToolpathHostContext } from './engine/plateToolpathController';
import { sanitizePublicError } from './engine/publicErrors';
import { ViewportEngine } from './engine/ViewportEngine';
import { exportFurnitureCutlistCSV } from './loaders/bazisLoader';
import { disposeRhinoRuntime } from './loaders/extraLoaders';
import { loadModel } from './loaders/loadModel';
import { disposeStepRuntime } from './loaders/stepLoader';
import { parse3MFGcodeAsync } from './loaders/workerClient';
import type {
  AppTarget,
  BuildPlatePreset,
  BuildPlateSurface,
  CameraViewPreset,
  ClippingState,
  CompareMode,
  DocumentDescriptor,
  GcodeColorMode,
  GcodeToolpathData,
  LoadedModel,
  MeasureMode,
  MeasurementRecord,
  ModelUnit,
  NavigationMode,
  OverlayState,
  PendingHostAction,
  ProjectedLabel,
  ProjectionMode,
  RailPanel,
  RecentFileEntry,
  ShadingMode,
  StepQuality,
  TrackpadPreset,
  UpAxis,
  ViewMode,
} from './types';

const SUPPORTED_EXT_RE = /\.(stl|3mf|obj|glb|gltf|vrm|ply|step|stp|iges|igs|brep|brp|3dm|usdz|usd|usda|amf|gcode|gco|g|off|dxf|dae|kmz|wrl|x3d|fbx|3ds|lwo|vtk|vox|pcd|pts|bvh|bscript|js|bxml|xml|csv|b3d|fr3d|f3d)$/i;
const SERVER_CONVERTED_EXT_RE = /\.(blend|usdc|abc|bgcode)$/i;
const MAX_LOCAL_FILE_BYTES = 64 * 1024 * 1024;
const MAX_LOCAL_TOTAL_BYTES = 128 * 1024 * 1024;
const MAX_TABS = 16;
const MAX_CACHED_MODELS = 8;
const VALID_VIEW_PRESETS: Set<string> = new Set(['iso', 'front', 'back', 'left', 'right', 'top', 'bottom']);
const VALID_SHADING: Set<string> = new Set(['solid', 'edges', 'wireframe', 'xray', 'normals']);

interface MountedScene {
  docId: string;
  revision: string;
  model: LoadedModel;
}

interface ActionOutcomeRecord {
  result?: Record<string, unknown>;
  error?: string;
}

function extToFormat(fileName: string): string {
  const ext = fileName.split('.').pop()?.toLowerCase() || '';
  if (ext === 'stp') return 'step';
  if (ext === 'igs') return 'iges';
  if (ext === 'brp') return 'brep';
  if (ext === 'gco' || ext === 'g') return 'gcode';
  if (ext === 'bscript' || ext === 'js') return 'bazis-script';
  if (ext === 'bxml' || ext === 'xml') return 'bazis-xml';
  if (ext === 'csv') return 'cutlist-csv';
  if (ext === 'b3d' || ext === 'fr3d' || ext === 'f3d') return 'bazis-binary';
  return ext;
}

function computeDocRevision(doc: DocumentDescriptor, unit: ModelUnit, quality: StepQuality): string {
  return `${doc.id}:${doc.streamSha256 || doc.sha256 || doc.modTimeMs || doc.byteCount}:${unit}:${quality}`;
}

function defaultPlateForModel(model: LoadedModel): BuildPlatePreset {
  if (model.furniture) return 'off';
  if (model.threeMf?.bedSizeMm || model.print?.bedSizeMm || model.threeMf?.printerModelId || model.print?.printerModel) return 'auto';
  return 'off';
}

function defaultClipping(bounds: { min: [number, number, number]; max: [number, number, number] }): ClippingState {
  return {
    x: { enabled: false, positionMm: (bounds.min[0] + bounds.max[0]) * 0.5, flipped: false },
    y: { enabled: false, positionMm: (bounds.min[1] + bounds.max[1]) * 0.5, flipped: false },
    z: { enabled: false, positionMm: (bounds.min[2] + bounds.max[2]) * 0.5, flipped: false },
    solidCap: true,
  };
}

function isFiniteVec3(val: unknown): val is [number, number, number] {
  return Array.isArray(val) && val.length === 3 && val.every((n) => typeof n === 'number' && Number.isFinite(n));
}

function formatSummaryText(doc: DocumentDescriptor, model: LoadedModel): string {
  const s = model.stats;
  const lines = [
    `${doc.label} (${doc.format.toUpperCase()})`,
    `Size: ${s.dimensionsMm[0]} × ${s.dimensionsMm[1]} × ${s.dimensionsMm[2]} mm`,
  ];
  const metricParts: string[] = [];
  if (s.volumeCm3 !== null) metricParts.push(`Volume: ${s.volumeCm3.toFixed(2)} cm³`);
  if (s.surfaceAreaCm2 !== null) metricParts.push(`Surface: ${s.surfaceAreaCm2.toFixed(1)} cm²`);
  metricParts.push(model.isPointCloud ? `Points: ${s.vertices.toLocaleString()}` : `Triangles: ${s.triangles.toLocaleString()}`);
  lines.push(metricParts.join(' | '));
  if (model.furniture) {
    const f = model.furniture;
    lines.push(`Furniture: ${f.panelCount} panels | Sheet area: ${f.totalAreaM2.toFixed(2)} m²${f.totalEdgeBandingM ? ` | Edge banding: ${f.totalEdgeBandingM.toFixed(1)} m` : ''}`);
  } else if (model.threeMf || model.print) {
    const p = model.print || model.threeMf;
    const bits = [
      p?.printerModel,
      p?.bedType,
      p?.estimatedWeightG ? `${p.estimatedWeightG.toFixed(1)} g` : '',
      p?.layerCount ? `${p.layerCount} layers` : '',
    ].filter(Boolean);
    if (bits.length) lines.push(`Print: ${bits.join(' | ')}`);
  } else {
    lines.push(`Manifold: ${formatManifoldText(s.manifold)}`);
  }
  return lines.join('\n');
}

export function App() {
  const bridgeRef = useRef<CaliperBridge | null>(null);
  if (!bridgeRef.current) bridgeRef.current = new CaliperBridge();
  const bridge = bridgeRef.current;

  const viewportHostRef = useRef<HTMLDivElement | null>(null);
  const engineRef = useRef<ViewportEngine | null>(null);
  const viewCubeRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const modelCacheRef = useRef<Map<string, LoadedModel>>(new Map());
  const pendingAcksRef = useRef<Map<string, ActionOutcomeRecord>>(new Map());
  const ackedActionsRef = useRef<Set<string>>(new Set());

  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  const [displayMode, setDisplayMode] = useState<'inline' | 'fullscreen'>('fullscreen');
  const [canToggleDisplayMode, setCanToggleDisplayMode] = useState(false);
  const [hasServerSession, setHasServerSession] = useState(false);
  const [entrypoint, setEntrypoint] = useState<string | undefined>(undefined);

  const [tabs, setTabs] = useState<DocumentDescriptor[]>([]);
  const [closedTabs, setClosedTabs] = useState<DocumentDescriptor[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [recentFiles, setRecentFiles] = useState<RecentFileEntry[]>([]);

  const [mountedScene, setMountedScene] = useState<MountedScene | null>(null);
  const [loadingMsg, setLoadingMsg] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [errorDismissed, setErrorDismissed] = useState(false);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [dragHover, setDragHover] = useState(false);
  const dragTimer = useRef<number | undefined>(undefined);
  const clearDropHint = useCallback(() => {
    window.clearTimeout(dragTimer.current);
    setDragHover(false);
  }, []);

  const [activePanel, setActivePanel] = useState<RailPanel>(null);
  const [shading, setShading] = useState<ShadingMode>('solid');
  const [clayOverride, setClayOverride] = useState(false);
  const [overlays, setOverlays] = useState<OverlayState>({
    grid: true,
    axes: true,
    bbox: false,
    overhangs: false,
    overhangAngleDeg: 45,
    openEdges: false,
    edgeBanding: false,
    buildPlate: 'auto',
    buildPlateSurface: 'auto',
  });
  const [unit, setUnit] = useState<ModelUnit>('mm');
  const [upAxis, setUpAxis] = useState<UpAxis>('z');
  const [stepQuality, setStepQuality] = useState<StepQuality>('standard');
  const [plyAsPoints, setPlyAsPoints] = useState(false);
  const [plyPointSize, setPlyPointSize] = useState(3);
  const [animPlaying, setAnimPlaying] = useState(false);
  const [animClipIndex, setAnimClipIndex] = useState(0);

  const [bounds, setBounds] = useState<{ min: [number, number, number]; max: [number, number, number] }>({
    min: [-50, -50, 0],
    max: [50, 50, 100],
  });
  const [clipping, setClipping] = useState<ClippingState>(() => defaultClipping({ min: [-50, -50, 0], max: [50, 50, 100] }));

  const [measureMode, setMeasureMode] = useState<MeasureMode>('off');
  const [measurements, setMeasurements] = useState<MeasurementRecord[]>([]);
  const [projectedLabels, setProjectedLabels] = useState<ProjectedLabel[]>([]);
  const [pendingPts, setPendingPts] = useState(0);
  const [snapIndicator, setSnapIndicator] = useState<{ snapped: boolean; pos: [number, number] | null }>({ snapped: false, pos: null });

  const [selectedPartId, setSelectedPartId] = useState<string | null>(null);
  const [annotating, setAnnotating] = useState(false);
  const [annotationDraftCount, setAnnotationDraftCount] = useState(0);
  const [viewSignature, setViewSignature] = useState('');
  const [initialAnnotationSeed, setInitialAnnotationSeed] = useState<InitialDraftSeed | null>(null);
  const [activePlateId, setActivePlateId] = useState<number | null>(null);
  const [explodeAmount, setExplodeAmount] = useState(0);
  const [viewMode, setViewMode] = useState<ViewMode>('model');
  const [gcodeLoading, setGcodeLoading] = useState(false);
  const [activeGcodeData, setActiveGcodeData] = useState<GcodeToolpathData | null>(null);
  const [gcodeLayer, setGcodeLayer] = useState(1);
  const [gcodeSingleLayer, setGcodeSingleLayer] = useState(false);
  const [gcodeShowTravel, setGcodeShowTravel] = useState(false);
  const [gcodeColorMode, setGcodeColorMode] = useState<GcodeColorMode>('feature');
  const [gcodePlaying, setGcodePlaying] = useState(false);
  const toolpathCtrlRef = useRef<PlateToolpathController | null>(null);
  if (!toolpathCtrlRef.current) toolpathCtrlRef.current = new PlateToolpathController(parse3MFGcodeAsync);
  const toolpathCtrl = toolpathCtrlRef.current;
  const [compareMode, setCompareMode] = useState<CompareMode>('off');
  const [compareTabId, setCompareTabId] = useState<string | null>(null);

  const [projection, setProjection] = useState<ProjectionMode>('perspective');
  const [navMode, setNavMode] = useState<NavigationMode>('turntable');
  const [trackpadPreset, setTrackpadPreset] = useState<TrackpadPreset>('classic');
  const [recordingTurntable, setRecordingTurntable] = useState(false);

  const [openWithSupported, setOpenWithSupported] = useState(false);
  const [openWithApps, setOpenWithApps] = useState<AppTarget[]>([]);
  const openWithLoadedForRef = useRef<string | null>(null);

  const activeDoc = useMemo(() => tabs.find((t) => t.id === activeTabId) || null, [tabs, activeTabId]);
  const activeRevision = useMemo(
    () => (activeDoc ? computeDocRevision(activeDoc, unit, stepQuality) : null),
    [activeDoc, unit, stepQuality],
  );
  const loaded = useMemo(() => {
    if (!activeDoc || !mountedScene) return null;
    if (mountedScene.docId !== activeDoc.id || mountedScene.revision !== activeRevision) return null;
    return mountedScene.model;
  }, [activeDoc, activeRevision, mountedScene]);

  const mountedModelRef = useRef<LoadedModel | null>(null);
  mountedModelRef.current = mountedScene?.model ?? null;
  const compareModelRef = useRef<LoadedModel | null>(null);
  const pendingDisposeRef = useRef<Set<LoadedModel>>(new Set());
  const tabSyncQueueRef = useRef<Promise<void>>(Promise.resolve());
  const tabMutationSeqRef = useRef(0);
  const inFlightTabSyncsRef = useRef(0);
  const tabSyncEpochRef = useRef(0);

  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const closedTabsRef = useRef(closedTabs);
  closedTabsRef.current = closedTabs;
  const activeTabIdRef = useRef(activeTabId);
  activeTabIdRef.current = activeTabId;
  const activeDocRef = useRef(activeDoc);
  activeDocRef.current = activeDoc;
  const activeRevisionRef = useRef(activeRevision);
  activeRevisionRef.current = activeRevision;
  const loadedRef = useRef(loaded);
  loadedRef.current = loaded;
  const loadingMsgRef = useRef(loadingMsg);
  loadingMsgRef.current = loadingMsg;
  const loadErrorRef = useRef(loadError);
  loadErrorRef.current = loadError;
  const gcodeLayerRef = useRef(gcodeLayer);
  gcodeLayerRef.current = gcodeLayer;
  const activeGcodeDataRef = useRef<GcodeToolpathData | null>(activeGcodeData);
  activeGcodeDataRef.current = activeGcodeData;
  const activePlateIdRef = useRef<number | null>(activePlateId);
  activePlateIdRef.current = activePlateId;

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    window.setTimeout(() => setToastMsg((cur) => (cur === msg ? null : cur)), 2400);
  }, []);

  const isModelInCache = useCallback((m: LoadedModel): boolean => {
    for (const cached of modelCacheRef.current.values()) {
      if (cached === m) return true;
    }
    return false;
  }, []);

  const releaseModelIfUnreferenced = useCallback((m: LoadedModel | null) => {
    if (!m) return;
    if (m === mountedModelRef.current || m === compareModelRef.current || isModelInCache(m)) return;
    pendingDisposeRef.current.delete(m);
    m.dispose();
  }, [isModelInCache]);

  const evictDocFromCache = useCallback((docId: string, keepKey?: string) => {
    const prefix = `${docId}:`;
    for (const [k, m] of Array.from(modelCacheRef.current.entries())) {
      if (k.startsWith(prefix) && k !== keepKey) {
        modelCacheRef.current.delete(k);
        if (m === mountedModelRef.current || m === compareModelRef.current) {
          pendingDisposeRef.current.add(m);
        } else {
          pendingDisposeRef.current.delete(m);
          m.dispose();
        }
      }
    }
    toolpathCtrl.evictDocument(docId);
  }, [toolpathCtrl]);

  const pruneModelCache = useCallback(() => {
    while (modelCacheRef.current.size > MAX_CACHED_MODELS) {
      let evicted = false;
      for (const [k, m] of modelCacheRef.current.entries()) {
        if (m !== mountedModelRef.current && m !== compareModelRef.current) {
          pendingDisposeRef.current.delete(m);
          m.dispose();
          modelCacheRef.current.delete(k);
          evicted = true;
          break;
        }
      }
      if (!evicted) break;
    }
  }, []);

  useEffect(() => {
    const host = viewportHostRef.current;
    if (!host) return;
    const engine = new ViewportEngine(host, {
      onOrientationChange: (matrixCss) => {
        if (viewCubeRef.current) viewCubeRef.current.style.transform = matrixCss;
      },
      onPartSelected: (partId) => setSelectedPartId(partId),
      onCameraChange: (sig) => setViewSignature(sig),
      onMeasurementsChange: (recs) => setMeasurements(recs),
      onProjectedLabelsChange: (labels) => setProjectedLabels(labels),
      onPendingMeasurePoints: (n) => setPendingPts(n),
      onSnapStateChange: (snapped, pos) => setSnapIndicator({ snapped, pos }),
    });
    engineRef.current = engine;
    return () => {
      engine.dispose();
      engineRef.current = null;
    };
  }, []);

  useEffect(() => {
    const el = document.documentElement;
    el.dataset.themeSwitching = 'true';
    el.dataset.theme = theme;
    void el.offsetHeight;
    engineRef.current?.setTheme(theme);
    const raf = window.requestAnimationFrame(() => { delete el.dataset.themeSwitching; });
    return () => window.cancelAnimationFrame(raf);
  }, [theme]);

  useEffect(() => {
    if (displayMode === 'inline') {
      bridge.sendInlineHeight(480);
    }
  }, [displayMode, bridge]);

  useEffect(() => {
    let mounted = true;
    bridge.onThemeChange((nextTheme) => { if (mounted) setTheme(nextTheme); });
    bridge.onDisplayModeChange((mode, canToggle) => {
      if (!mounted) return;
      setDisplayMode(mode);
      setCanToggleDisplayMode(canToggle);
    });
    void bridge.connect().then(async (boot) => {
      if (!mounted) return;
      setTheme(boot.theme);
      setDisplayMode(boot.displayMode);
      setCanToggleDisplayMode(boot.canToggleDisplayMode);
      setHasServerSession(Boolean(boot.session));
      setEntrypoint(boot.entrypoint);
      if (boot.error) {
        setLoadError(sanitizePublicError(boot.error));
        setErrorDismissed(false);
        return;
      }
      if (boot.documents.length > 0) {
        setTabs(boot.documents);
        setActiveTabId(boot.documents[0].id);
      } else if (boot.session) {
        const recents = await bridge.listRecentFiles();
        if (mounted) setRecentFiles(recents);
      }
    }).catch((err) => {
      if (mounted) {
        setLoadError(sanitizePublicError(err instanceof Error ? err.message : String(err)));
        setErrorDismissed(false);
      }
    });
    return () => {
      mounted = false;
      toolpathCtrl.dispose();
      bridge.dispose();
      disposeStepRuntime();
      disposeRhinoRuntime();
      const toDispose = new Set<LoadedModel>(modelCacheRef.current.values());
      for (const m of pendingDisposeRef.current) toDispose.add(m);
      if (mountedModelRef.current) toDispose.add(mountedModelRef.current);
      if (compareModelRef.current) toDispose.add(compareModelRef.current);
      for (const m of toDispose) m.dispose();
      modelCacheRef.current.clear();
      pendingDisposeRef.current.clear();
    };
  }, [bridge, toolpathCtrl]);

  const loadDocumentModel = useCallback(async (
    doc: DocumentDescriptor,
    opts?: { force?: boolean; unitOverride?: ModelUnit; qualityOverride?: StepQuality; signal?: AbortSignal },
  ): Promise<LoadedModel> => {
    const useUnit = opts?.unitOverride ?? unit;
    const useQuality = opts?.qualityOverride ?? stepQuality;
    const cacheKey = computeDocRevision(doc, useUnit, useQuality);
    if (!opts?.force) {
      const existing = modelCacheRef.current.get(cacheKey);
      if (existing) {
        modelCacheRef.current.delete(cacheKey);
        modelCacheRef.current.set(cacheKey, existing);
        return existing;
      }
    }
    const bytes = await bridge.readDocumentBytes(doc);
    if (opts?.signal?.aborted) {
      throw new DOMException('Model load aborted.', 'AbortError');
    }
    const model = await loadModel({
      bytes,
      format: doc.streamFormat || doc.format,
      displayFormat: doc.format,
      fileName: doc.label,
      unit: useUnit,
      stepQuality: useQuality,
      companions: doc.companions,
      readCompanion: doc.localBytes ? undefined : (rel) => bridge.readCompanion(doc.id, rel),
      stepLoader: {
        readAsset: (assetPath, signal) => bridge.readAsset(assetPath, signal),
        evictAsset: (assetPath) => bridge.evictAsset(assetPath),
        onProgress: (msg) => setLoadingMsg(msg),
      },
      signal: opts?.signal,
      precomputedFurniture: doc.summary?.furniture,
      precomputedMaterials: doc.summary?.materials,
    });
    if (opts?.signal?.aborted) {
      model.dispose();
      throw new DOMException('Model load aborted.', 'AbortError');
    }
    evictDocFromCache(doc.id, cacheKey);
    const prev = modelCacheRef.current.get(cacheKey);
    if (prev && prev !== model) {
      if (prev === mountedModelRef.current || prev === compareModelRef.current) {
        pendingDisposeRef.current.add(prev);
      } else {
        prev.dispose();
      }
    }
    modelCacheRef.current.set(cacheKey, model);
    pruneModelCache();
    return model;
  }, [bridge, unit, stepQuality, evictDocFromCache, pruneModelCache]);

  const preserveCameraOnNextLoadRef = useRef(false);
  useEffect(() => {
    toolpathCtrl.resetForDocument(setGcodeLoading);
    if (!activeDoc || !activeRevision) {
      const prevMounted = mountedModelRef.current;
      mountedModelRef.current = null;
      engineRef.current?.setModel(null);
      releaseModelIfUnreferenced(prevMounted);
      setMountedScene(null);
      setActiveGcodeData(null);
      activeGcodeDataRef.current = null;
      setViewMode('model');
      setLoadingMsg(null);
      setLoadError(null);
      setProjectedLabels([]);
      return;
    }

    const controller = new AbortController();
    const preserveCamera = preserveCameraOnNextLoadRef.current;
    preserveCameraOnNextLoadRef.current = false;

    // Immediately detach previous scene so failed or pending loads never present stale geometry.
    const prevMounted = mountedModelRef.current;
    mountedModelRef.current = null;
    engineRef.current?.setModel(null);
    releaseModelIfUnreferenced(prevMounted);
    setMountedScene(null);
    setActiveGcodeData(null);
    activeGcodeDataRef.current = null;
    setViewMode('model');
    setLoadError(null);
    setErrorDismissed(false);
    setProjectedLabels([]);
    setMeasurements([]);
    setLoadingMsg(`Loading ${activeDoc.label}…`);

    void loadDocumentModel(activeDoc, { signal: controller.signal }).then((model) => {
      if (controller.signal.aborted) return;
      const engine = engineRef.current;
      if (!engine) return;
      const autoPlate = defaultPlateForModel(model);
      setOverlays((prev) => {
        const next: OverlayState = { ...prev, buildPlate: autoPlate, buildPlateSurface: 'auto', openEdges: false, edgeBanding: false };
        engine.setOverlays(next);
        return next;
      });
      mountedModelRef.current = model;
      engine.setModel(model, preserveCamera);
      const b = engine.getModelWorldBounds();
      setBounds(b);
      const nextClip = defaultClipping(b);
      setClipping(nextClip);
      engine.setClipping(nextClip);
      engine.renderNow();

      setMountedScene({ docId: activeDoc.id, revision: activeRevision, model });
      setSelectedPartId(null);
      setActivePlateId(null);
      activePlateIdRef.current = null;
      setExplodeAmount(0);
      setPlyAsPoints(model.isPointCloud);
      setAnimPlaying(false);
      setAnimClipIndex(0);
      setGcodePlaying(false);
      setGcodeLoading(false);
      if (model.gcodeData) {
        toolpathCtrl.setStandalone({
          docId: activeDoc.id,
          revision: activeRevision,
          plateId: null,
          entry: 'standalone',
          data: model.gcodeData,
        });
        setViewMode('layers');
        setActiveGcodeData(model.gcodeData);
        activeGcodeDataRef.current = model.gcodeData;
        setGcodeLayer(model.gcodeData.layers.length);
        gcodeLayerRef.current = model.gcodeData.layers.length;
        engine.setViewMode('layers');
      } else {
        toolpathCtrl.resetForDocument(setGcodeLoading);
        setViewMode('model');
        setActiveGcodeData(null);
        activeGcodeDataRef.current = null;
        setGcodeLayer(1);
        gcodeLayerRef.current = 1;
        engine.setViewMode('model');
      }
      engine.renderNow();
      setLoadingMsg(null);
    }).catch((err) => {
      if (controller.signal.aborted) return;
      const prevErr = mountedModelRef.current;
      mountedModelRef.current = null;
      toolpathCtrl.resetForDocument(setGcodeLoading);
      engineRef.current?.setModel(null);
      releaseModelIfUnreferenced(prevErr);
      setMountedScene(null);
      setLoadingMsg(null);
      setLoadError(sanitizePublicError(err instanceof Error ? err.message : String(err)));
      setErrorDismissed(false);
    });

    return () => {
      controller.abort();
    };
  }, [activeDoc, activeRevision, loadDocumentModel, releaseModelIfUnreferenced, toolpathCtrl]);

  useEffect(() => {
    if (compareMode === 'off' || !compareTabId || !loaded) {
      const prevCmp = compareModelRef.current;
      compareModelRef.current = null;
      engineRef.current?.setComparisonModel(null, 'off');
      releaseModelIfUnreferenced(prevCmp);
      return;
    }
    const cmpDoc = tabs.find((t) => t.id === compareTabId);
    if (!cmpDoc || cmpDoc.id === activeTabId) {
      const prevCmp = compareModelRef.current;
      compareModelRef.current = null;
      engineRef.current?.setComparisonModel(null, 'off');
      releaseModelIfUnreferenced(prevCmp);
      return;
    }
    const controller = new AbortController();
    void loadDocumentModel(cmpDoc, { signal: controller.signal }).then((model) => {
      if (controller.signal.aborted) return;
      const prevCmp = compareModelRef.current;
      compareModelRef.current = model;
      engineRef.current?.setComparisonModel(model, compareMode);
      if (prevCmp && prevCmp !== model) releaseModelIfUnreferenced(prevCmp);
    }).catch(() => {
      if (controller.signal.aborted) return;
      const prevCmp = compareModelRef.current;
      compareModelRef.current = null;
      engineRef.current?.setComparisonModel(null, 'off');
      releaseModelIfUnreferenced(prevCmp);
    });
    return () => { controller.abort(); };
  }, [compareMode, compareTabId, tabs, activeTabId, loaded, loadDocumentModel, releaseModelIfUnreferenced]);

  const loadOpenWithApps = useCallback((docId: string) => {
    if (!bridge.isConnectedSession()) return;
    const doc = tabs.find((t) => t.id === docId);
    if (!doc?.path || doc.localBytes) return;
    const key = `${doc.id}:${doc.format}`;
    if (openWithLoadedForRef.current === key) return;
    openWithLoadedForRef.current = key;
    void bridge.listOpenWithApps(doc.id).then(async ({ supported, targets }) => {
      setOpenWithSupported(supported);
      setOpenWithApps(targets);
      if (!supported) return;
      const enriched = await Promise.all(targets.slice(0, 6).map(async (app) => {
        const iconUrl = await bridge.loadAppIcon(doc.id, app.id);
        return iconUrl ? { ...app, iconUrl } : app;
      }));
      setOpenWithApps([...enriched, ...targets.slice(6)]);
    });
  }, [bridge, tabs]);

  useEffect(() => {
    if (activePanel === 'camera' && activeDoc?.path && !activeDoc.localBytes) {
      loadOpenWithApps(activeDoc.id);
    }
  }, [activePanel, activeDoc, loadOpenWithApps]);

  const reconcileAddedServerDocs = useCallback((addedDocs: DocumentDescriptor[], focusId?: string) => {
    if (addedDocs.length === 0) return;
    setTabs((prev) => {
      const next = [...prev];
      const existingIds = new Set(prev.map((t) => t.id));
      for (const doc of addedDocs) {
        if (!existingIds.has(doc.id)) {
          next.push(doc);
          existingIds.add(doc.id);
        } else {
          const idx = next.findIndex((t) => t.id === doc.id);
          if (idx >= 0) next[idx] = doc;
        }
      }
      return next.slice(0, MAX_TABS);
    });
    const addedSet = new Set(addedDocs.map((d) => d.id));
    setClosedTabs((prev) => prev.filter((c) => !addedSet.has(c.id)));
    const target = focusId || addedDocs[addedDocs.length - 1]?.id;
    if (target) setActiveTabId(target);
  }, []);

  const handleReloadDoc = useCallback(async (docId: string, throwOnError = false) => {
    try {
      preserveCameraOnNextLoadRef.current = true;
      evictDocFromCache(docId);
      const updated = await bridge.reloadDocument(docId);
      setTabs((prev) => prev.map((t) => (t.id === docId ? updated : t)));
      showToast(`Reloaded ${updated.label}`);
    } catch (err) {
      const msg = sanitizePublicError(err instanceof Error ? err.message : 'Reload failed');
      showToast(msg);
      if (throwOnError) throw new Error(msg);
    }
  }, [bridge, evictDocFromCache, showToast]);

  const handleFileAction = useCallback((docId: string, type: 'reveal' | 'open_default' | 'open_with', targetId?: string) => {
    void bridge.runFileAction(docId, type, targetId).catch((err) => {
      showToast(err instanceof Error ? err.message : 'Action failed');
    });
  }, [bridge, showToast]);

  const handleAddLocalFiles = useCallback(async (fileList: FileList | File[]) => {
    const allDropped = Array.from(fileList);
    const serverOnly = allDropped.filter((f) => SERVER_CONVERTED_EXT_RE.test(f.name));
    const files = allDropped.filter((f) => SUPPORTED_EXT_RE.test(f.name));
    if (files.length === 0) {
      if (serverOnly.length > 0) {
        showToast('Open .blend, .usdc, .abc, and .bgcode files via Codex so the local Caliper server can convert them.');
      } else {
        showToast('Supported local drop formats: STL, 3MF, AMF, OBJ, GLB, GLTF, VRM, USDA, PLY, STEP, IGES, BREP, 3DM, DXF, DAE, KMZ, WRL, X3D, FBX, 3DS, LWO, OFF, VTK, VOX, PCD, PTS, BVH, G-code, Bazis');
      }
      return;
    }
    if (serverOnly.length > 0) {
      showToast('Skipped .blend/.usdc/.abc/.bgcode drop; open those files via Codex.');
    }
    const existingLocalBytes = tabs.reduce((sum, t) => sum + (t.localBytes ? t.byteCount : 0), 0);
    let runningLocalBytes = existingLocalBytes;
    const availableSlots = Math.max(0, MAX_TABS - tabs.length);
    if (availableSlots === 0) {
      showToast(`At most ${MAX_TABS} open tabs are allowed.`);
      return;
    }
    const created: DocumentDescriptor[] = [];
    for (const file of files) {
      if (created.length >= availableSlots) {
        showToast(`Tab limit (${MAX_TABS}) reached; remaining files skipped.`);
        break;
      }
      if (file.size > MAX_LOCAL_FILE_BYTES) {
        showToast(`${file.name} exceeds 64 MiB limit.`);
        continue;
      }
      if (runningLocalBytes + file.size > MAX_LOCAL_TOTAL_BYTES) {
        showToast('Workspace 128 MiB local file budget exceeded.');
        break;
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      runningLocalBytes += bytes.byteLength;
      created.push({
        id: `local-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        label: file.name,
        format: extToFormat(file.name),
        byteCount: bytes.byteLength,
        localBytes: bytes,
      });
    }
    if (created.length === 0) return;
    setTabs((prev) => [...prev, ...created]);
    setActiveTabId(created[0].id);
  }, [tabs, showToast]);

  const handleOpenRecent = useCallback(async (path: string) => {
    try {
      const { added } = await bridge.openRecentOrExample({ path });
      const target = added.find((d) => d.path === path) || added[added.length - 1];
      reconcileAddedServerDocs(added, target?.id);
    } catch (err) {
      setLoadError(sanitizePublicError(err instanceof Error ? err.message : String(err)));
      setErrorDismissed(false);
    }
  }, [bridge, reconcileAddedServerDocs]);

  const handleOpenExample = useCallback(async (example: 'calibration-cube' | 'dovetail-assembly') => {
    try {
      const { added } = await bridge.openRecentOrExample({ example });
      reconcileAddedServerDocs(added, added[added.length - 1]?.id);
    } catch (err) {
      setLoadError(sanitizePublicError(err instanceof Error ? err.message : String(err)));
      setErrorDismissed(false);
    }
  }, [bridge, reconcileAddedServerDocs]);

  const reconcileServerTabs = useCallback((serverDocs: DocumentDescriptor[]) => {
    const prev = tabsRef.current;
    const localSlots: Array<{ index: number; doc: DocumentDescriptor }> = [];
    prev.forEach((doc, index) => {
      if (doc.localBytes) localSlots.push({ index, doc });
    });
    const merged: DocumentDescriptor[] = [...serverDocs];
    for (const { index, doc } of localSlots) {
      const targetIdx = Math.max(0, Math.min(index, merged.length));
      merged.splice(targetIdx, 0, doc);
    }
    const bounded = merged.slice(0, MAX_TABS);
    tabsRef.current = bounded;
    setTabs(bounded);
    const curActive = activeTabIdRef.current;
    if (!curActive || !bounded.some((t) => t.id === curActive)) {
      const nextActive = bounded[0]?.id ?? null;
      activeTabIdRef.current = nextActive;
      setActiveTabId(nextActive);
    }
  }, []);

  const enqueueTabSync = useCallback((
    payload: { order?: string[]; closeIds?: string[]; reopenId?: string },
    seq: number,
  ): Promise<{ ok: true } | { ok: false; error: string }> => {
    inFlightTabSyncsRef.current++;
    tabSyncEpochRef.current++;
    const run = tabSyncQueueRef.current.then(async (): Promise<{ ok: true } | { ok: false; error: string }> => {
      try {
        const { documents, docsVersion } = await bridge.syncTabs(payload);
        if (documents !== null && seq === tabMutationSeqRef.current && bridge.canApplyDocsVersion(docsVersion, true)) {
          reconcileServerTabs(documents);
          bridge.acknowledgeDocsVersion(docsVersion);
        }
        return { ok: true };
      } catch (err) {
        const msg = sanitizePublicError(err instanceof Error ? err.message : 'Tab synchronization failed.');
        showToast(msg);
        try {
          const reply = await bridge.sendState(liveStateRef.current(), undefined, true);
          if (reply.documents !== undefined && seq === tabMutationSeqRef.current && bridge.canApplyDocsVersion(reply.docsVersion, true)) {
            reconcileServerTabs(reply.documents);
            bridge.acknowledgeDocsVersion(reply.docsVersion);
          }
        } catch {}
        return { ok: false, error: msg };
      } finally {
        inFlightTabSyncsRef.current = Math.max(0, inFlightTabSyncsRef.current - 1);
        tabSyncEpochRef.current++;
      }
    });
    tabSyncQueueRef.current = run.then(() => undefined);
    return run;
  }, [bridge, reconcileServerTabs, showToast]);

  const evictRemovedTabs = useCallback((removed: DocumentDescriptor[]): string[] => {
    const serverClosed: string[] = [];
    for (const r of removed) {
      if (!r.localBytes) serverClosed.push(r.id);
      evictDocFromCache(r.id);
      bridge.evictDocumentCache(r.id);
    }
    return serverClosed;
  }, [bridge, evictDocFromCache]);

  const closeTab = useCallback((tabId: string): Promise<{ ok: true } | { ok: false; error: string }> => {
    const prev = tabsRef.current;
    const idx = prev.findIndex((t) => t.id === tabId);
    if (idx === -1) return Promise.resolve({ ok: false, error: `Tab not found: ${tabId}` });
    const seq = ++tabMutationSeqRef.current;
    const removed = prev[idx];
    const next = prev.filter((t) => t.id !== tabId);
    const nextClosed = [removed, ...closedTabsRef.current.filter((x) => x.id !== removed.id)].slice(0, 12);
    const nextActive = activeTabIdRef.current === tabId
      ? (next[Math.min(idx, next.length - 1)]?.id ?? null)
      : activeTabIdRef.current;
    tabsRef.current = next;
    closedTabsRef.current = nextClosed;
    activeTabIdRef.current = nextActive;
    setTabs(next);
    setClosedTabs(nextClosed);
    setActiveTabId(nextActive);
    if (compareTabId === tabId) {
      setCompareMode('off');
      setCompareTabId(null);
    }
    evictDocFromCache(tabId);
    bridge.evictDocumentCache(tabId);
    if (!removed.localBytes) {
      return enqueueTabSync({ closeIds: [removed.id] }, seq);
    }
    return Promise.resolve({ ok: true });
  }, [bridge, compareTabId, enqueueTabSync, evictDocFromCache]);

  const commitBulkClose = useCallback((
    next: DocumentDescriptor[],
    removed: DocumentDescriptor[],
    nextActive: string | null,
  ): Promise<{ ok: true } | { ok: false; error: string }> => {
    const seq = ++tabMutationSeqRef.current;
    const serverClosed = evictRemovedTabs(removed);
    const nextClosed = [...removed, ...closedTabsRef.current].slice(0, 12);
    tabsRef.current = next;
    closedTabsRef.current = nextClosed;
    activeTabIdRef.current = nextActive;
    setTabs(next);
    setClosedTabs(nextClosed);
    setActiveTabId(nextActive);
    setCompareMode('off');
    setCompareTabId(null);
    if (serverClosed.length > 0) {
      return enqueueTabSync({ closeIds: serverClosed }, seq);
    }
    return Promise.resolve({ ok: true });
  }, [enqueueTabSync, evictRemovedTabs]);

  const closeOtherTabs = useCallback((keepId: string): Promise<{ ok: true } | { ok: false; error: string }> => {
    const prev = tabsRef.current;
    if (!prev.some((t) => t.id === keepId)) return Promise.resolve({ ok: false, error: `Tab not found: ${keepId}` });
    return commitBulkClose(prev.filter((t) => t.id === keepId), prev.filter((t) => t.id !== keepId), keepId);
  }, [commitBulkClose]);

  const closeAllTabs = useCallback((): Promise<{ ok: true } | { ok: false; error: string }> => {
    return commitBulkClose([], tabsRef.current, null);
  }, [commitBulkClose]);

  const reorderTab = useCallback((tabId: string, toIndex: number): Promise<{ ok: true } | { ok: false; error: string }> => {
    const prev = tabsRef.current;
    const from = prev.findIndex((t) => t.id === tabId);
    if (from === -1) return Promise.resolve({ ok: false, error: `Tab not found: ${tabId}` });
    if (from === toIndex) return Promise.resolve({ ok: true });
    const seq = ++tabMutationSeqRef.current;
    const copy = [...prev];
    const [item] = copy.splice(from, 1);
    copy.splice(Math.max(0, Math.min(toIndex, copy.length)), 0, item);
    const serverOrder = copy.filter((t) => !t.localBytes).map((t) => t.id);
    tabsRef.current = copy;
    setTabs(copy);
    if (serverOrder.length > 0) {
      return enqueueTabSync({ order: serverOrder }, seq);
    }
    return Promise.resolve({ ok: true });
  }, [enqueueTabSync]);

  const reopenClosed = useCallback((tabId: string): Promise<{ ok: true } | { ok: false; error: string }> => {
    const found = closedTabsRef.current.find((t) => t.id === tabId);
    if (!found) return Promise.resolve({ ok: false, error: 'Closed tab is no longer available.' });
    const seq = ++tabMutationSeqRef.current;
    const nextClosed = closedTabsRef.current.filter((t) => t.id !== tabId);
    const nextTabs = tabsRef.current.some((t) => t.id === found.id) ? tabsRef.current : [...tabsRef.current, found];
    closedTabsRef.current = nextClosed;
    tabsRef.current = nextTabs;
    activeTabIdRef.current = found.id;
    setClosedTabs(nextClosed);
    setTabs(nextTabs);
    setActiveTabId(found.id);
    if (!found.localBytes) {
      return enqueueTabSync({ reopenId: found.id }, seq);
    }
    return Promise.resolve({ ok: true });
  }, [enqueueTabSync]);

  const applyPartVisibility = useCallback((partId: string, visible: boolean) => {
    engineRef.current?.setPartVisibility(partId, visible);
    setMountedScene((cur) => cur ? {
      ...cur,
      model: {
        ...cur.model,
        parts: cur.model.parts.map((p) => (p.id === partId ? { ...p, visible } : p)),
      },
    } : cur);
  }, []);

  const applyIsolatePart = useCallback((partId: string | null) => {
    engineRef.current?.isolatePart(partId);
    setMountedScene((cur) => cur ? {
      ...cur,
      model: {
        ...cur.model,
        parts: cur.model.parts.map((p) => ({ ...p, visible: partId === null || p.id === partId })),
      },
    } : cur);
  }, []);

  const syncPlateVisibility = useCallback((plateId: number | null) => {
    activePlateIdRef.current = plateId;
    setActivePlateId(plateId);
    engineRef.current?.setActivePlate(plateId);
    setMountedScene((cur) => cur ? {
      ...cur,
      model: {
        ...cur.model,
        parts: cur.model.parts.map((p) => ({ ...p, visible: plateId === null || (p.plateId ?? 1) === plateId })),
      },
    } : cur);
  }, []);

  const makeToolpathContext = useCallback((): ToolpathHostContext => ({
    docId: activeDocRef.current?.id ?? null,
    revision: activeRevisionRef.current,
    model: loadedRef.current,
    activePlateId: activePlateIdRef.current,
    getCurrentDocId: () => activeDocRef.current?.id ?? null,
    getCurrentRevision: () => activeRevisionRef.current,
    getCurrentPlateId: () => activePlateIdRef.current,
    commitPlate: syncPlateVisibility,
    onLoadingChange: setGcodeLoading,
    onViewModeChange: (m) => {
      setViewMode(m);
      engineRef.current?.setViewMode(m);
    },
    onToolpathMounted: (data, layer) => {
      setActiveGcodeData(data);
      activeGcodeDataRef.current = data;
      if (typeof layer === 'number') {
        setGcodeLayer(layer);
        gcodeLayerRef.current = layer;
      }
      engineRef.current?.setGcodeToolpath(data);
    },
    onStopPlaying: () => setGcodePlaying(false),
    onToast: showToast,
    onRender: () => engineRef.current?.renderNow(),
  }), [showToast, syncPlateVisibility]);

  const switchViewMode = useCallback((mode: ViewMode) => {
    if (!engineRef.current) return Promise.resolve({ ok: false as const, error: 'No loaded model.' });
    return toolpathCtrl.switchViewMode(mode, makeToolpathContext());
  }, [makeToolpathContext, toolpathCtrl]);

  const applyPlateSelection = useCallback((plateId: number | null) => {
    void toolpathCtrl.selectPlate(plateId, makeToolpathContext());
  }, [makeToolpathContext, toolpathCtrl]);

  const buildLiveState = useCallback((): Record<string, unknown> => {
    const cam = engineRef.current?.getCameraState();
    const gcState = engineRef.current?.getGcodeState();
    const sceneReady = Boolean(
      !loadingMsg &&
      !loadError &&
      (tabs.length === 0 || (activeDoc && loaded !== null)),
    );
    const effectiveLayerCount = gcState?.layerCount || activeGcodeData?.layers.length || loaded?.threeMf?.layerCount || loaded?.print?.layerCount || 0;
    const effectiveLayer = gcState && gcState.layerCount > 0 ? gcState.layer : gcodeLayer;
    const selectedPartObj = selectedPartId && loaded ? loaded.parts.find((p) => p.id === selectedPartId) || null : null;
    return {
      ready: sceneReady,
      displayMode,
      theme,
      activeTabId,
      tabs: tabs.map((t) => ({ id: t.id, label: t.label, format: t.format })),
      shading,
      projection,
      overlays,
      clipping,
      explodeAmount,
      selectedPartId,
      selection: selectedPartObj ? {
        partId: selectedPartObj.id,
        partName: selectedPartObj.name,
        dimensionsMm: selectedPartObj.dimensionsMm,
        ...(selectedPartObj.material ? { material: selectedPartObj.material } : {}),
        ...(typeof selectedPartObj.plateId === 'number' ? { plateId: selectedPartObj.plateId } : {}),
      } : null,
      annotating,
      annotationDraftCount,
      activePlateId,
      compareMode,
      viewMode: gcState ? gcState.viewMode : viewMode,
      gcodeLayer: effectiveLayer,
      gcodeLayerCount: effectiveLayerCount,
      ...(activeGcodeData?.truncated ? { gcodeTruncated: true, gcodeTruncatedReason: activeGcodeData.truncatedReason } : {}),
      hasEmbeddedGcode: Boolean(loaded?.embeddedGcodeEntries?.length || loaded?.gcodeData),
      buildPlateFit: engineRef.current?.getBuildPlateFit() ?? null,
      measurements: measurements.map((m) => ({ id: m.id, mode: m.mode, label: m.label, detail: m.detail })),
      camera: cam ?? null,
      activeDocument: activeDoc && loaded ? {
        id: activeDoc.id,
        label: activeDoc.label,
        format: activeDoc.format,
        dimensionsMm: loaded.stats.dimensionsMm,
        volumeCm3: loaded.stats.volumeCm3,
        surfaceAreaCm2: loaded.stats.surfaceAreaCm2,
        triangles: loaded.stats.triangles,
        vertices: loaded.stats.vertices,
        partCount: loaded.parts.length,
        parts: loaded.parts.slice(0, 256).map((p) => ({ id: p.id, name: p.name, visible: p.visible, ...(p.plateId ? { plateId: p.plateId } : {}) })),
        manifold: loaded.stats.manifold,
        furniture: loaded.furniture ? { panelCount: loaded.furniture.panelCount, totalAreaM2: loaded.furniture.totalAreaM2, totalEdgeBandingM: loaded.furniture.totalEdgeBandingM, materials: loaded.materials?.length || 0 } : undefined,
        print: loaded.print || loaded.threeMf ? { printerModel: (loaded.print || loaded.threeMf)?.printerModel, bedType: (loaded.print || loaded.threeMf)?.bedType, estimatedWeightG: (loaded.print || loaded.threeMf)?.estimatedWeightG, layerCount: (loaded.print || loaded.threeMf)?.layerCount } : undefined,
      } : null,
      ...(loadError ? { error: sanitizePublicError(loadError) } : {}),
    };
  }, [loadingMsg, loadError, tabs, activeDoc, loaded, displayMode, theme, activeTabId, shading, projection, overlays, clipping, explodeAmount, selectedPartId, annotating, annotationDraftCount, activePlateId, compareMode, viewMode, gcodeLayer, activeGcodeData, measurements]);

  const resolveActionTabId = useCallback((rawTabId: unknown): string | null => {
    const tabId = String(rawTabId || activeTabId || '');
    return tabId && tabsRef.current.some((t) => t.id === tabId) ? tabId : null;
  }, [activeTabId]);

  const runTabAction = useCallback(async (
    rawTabId: unknown,
    fn: (id: string) => Promise<{ ok: true } | { ok: false; error: string }>,
  ): Promise<ActionOutcomeRecord> => {
    const tabId = resolveActionTabId(rawTabId);
    if (!tabId) return { error: `Tab not found: ${String(rawTabId || '')}` };
    const syncRes = await fn(tabId);
    if (!syncRes.ok) return { error: syncRes.error };
    return { result: { ok: true } };
  }, [resolveActionTabId]);

  const executeHostAction = useCallback(async (item: PendingHostAction): Promise<ActionOutcomeRecord> => {
    const engine = engineRef.current;
    const action = item.action;
    const type = String(action.type || '');
    try {
      switch (type) {
        case 'open_files': {
          const docs = Array.isArray(action.documents) ? (action.documents as DocumentDescriptor[]) : [];
          if (docs.length === 0) return { error: 'open_files did not provide documents.' };
          const docIds = Array.isArray(action.documentIds) ? (action.documentIds as string[]) : [];
          const focusId = docIds[docIds.length - 1] || docs[docs.length - 1]?.id;
          reconcileAddedServerDocs(docs, focusId);
          return { result: { ok: true, addedCount: docs.length, activeTabId: focusId } };
        }
        case 'replace_file': {
          const docId = String(action.documentId || '');
          const replacement = action.document as DocumentDescriptor | undefined;
          if (!docId || !tabsRef.current.some((t) => t.id === docId)) {
            return { error: `Unknown target documentId: ${docId || '(empty)'}` };
          }
          if (replacement && replacement.id === docId) {
            preserveCameraOnNextLoadRef.current = true;
            evictDocFromCache(docId);
            bridge.evictDocumentCache(docId);
            setTabs((prev) => prev.map((t) => (t.id === docId ? replacement : t)));
            return { result: { ok: true, documentId: docId } };
          }
          await handleReloadDoc(docId, true);
          return { result: { ok: true, documentId: docId } };
        }
        case 'activate_tab': {
          const tabId = String(action.tabId || '');
          if (!tabId || !tabsRef.current.some((t) => t.id === tabId)) {
            return { error: `Tab not found: ${tabId}` };
          }
          setActiveTabId(tabId);
          return { result: { ok: true, activeTabId: tabId } };
        }
        case 'close_tab':
          return await runTabAction(action.tabId, closeTab);
        case 'close_other_tabs':
          return await runTabAction(action.tabId, closeOtherTabs);
        case 'close_all_tabs': {
          const syncRes = await closeAllTabs();
          if (!syncRes.ok) return { error: syncRes.error };
          return { result: { ok: true } };
        }
        case 'move_tab': {
          const tabId = String(action.tabId || '');
          const toIndex = Number(action.toIndex);
          if (!tabId || !tabsRef.current.some((t) => t.id === tabId) || !Number.isInteger(toIndex)) {
            return { error: 'move_tab requires valid tabId and integer toIndex.' };
          }
          const syncRes = await reorderTab(tabId, toIndex);
          if (!syncRes.ok) return { error: syncRes.error };
          return { result: { ok: true } };
        }
        case 'set_display_mode': {
          if (action.mode !== 'inline' && action.mode !== 'fullscreen') {
            return { error: 'mode must be inline or fullscreen.' };
          }
          const actual = await bridge.requestDisplayMode(action.mode);
          setDisplayMode(actual);
          return { result: { ok: true, mode: actual } };
        }
        case 'set_view_preset': {
          const preset = String(action.preset || '');
          if (!VALID_VIEW_PRESETS.has(preset)) {
            return { error: `Invalid view preset: ${preset}` };
          }
          engine?.setViewPreset(preset as CameraViewPreset, false);
          return { result: { ok: true, preset } };
        }
        case 'set_camera': {
          if (!isFiniteVec3(action.position) || !isFiniteVec3(action.target)) {
            return { error: 'set_camera requires finite 3-element position and target arrays.' };
          }
          engine?.setCameraPose(action.position, action.target);
          return { result: { ok: true } };
        }
        case 'reset_camera':
          engine?.setViewPreset('iso', false);
          return { result: { ok: true } };
        case 'fit_view':
          engine?.fitView(false);
          return { result: { ok: true } };
        case 'set_projection': {
          if (action.projection !== 'perspective' && action.projection !== 'orthographic') {
            return { error: 'projection must be perspective or orthographic.' };
          }
          setProjection(action.projection);
          engine?.setProjection(action.projection);
          return { result: { ok: true, projection: action.projection } };
        }
        case 'set_shading': {
          const mode = String(action.shading || '');
          if (!VALID_SHADING.has(mode)) {
            return { error: `Invalid shading mode: ${mode}` };
          }
          setShading(mode as ShadingMode);
          engine?.setShading(mode as ShadingMode);
          return { result: { ok: true, shading: mode } };
        }
        case 'set_overlays': {
          const patch: Partial<OverlayState> = {};
          if (typeof action.grid === 'boolean') patch.grid = action.grid;
          if (typeof action.axes === 'boolean') patch.axes = action.axes;
          if (typeof action.bbox === 'boolean') patch.bbox = action.bbox;
          if (typeof action.overhangs === 'boolean') patch.overhangs = action.overhangs;
          if (action.overhangAngleDeg === 45 || action.overhangAngleDeg === 55) patch.overhangAngleDeg = action.overhangAngleDeg;
          if (typeof action.openEdges === 'boolean') patch.openEdges = action.openEdges;
          if (typeof action.edgeBanding === 'boolean') patch.edgeBanding = action.edgeBanding;
          if (['auto', 'off', 'a1mini', 'bambu256', 'h2d', 'prusa', 'voron300'].includes(String(action.buildPlate || ''))) patch.buildPlate = action.buildPlate as BuildPlatePreset;
          if (['auto', 'textured_pei', 'smooth_pei', 'cool_plate', 'engineering'].includes(String(action.buildPlateSurface || ''))) patch.buildPlateSurface = action.buildPlateSurface as BuildPlateSurface;
          setOverlays((prev) => {
            const next = { ...prev, ...patch };
            engine?.setOverlays(next);
            return next;
          });
          return { result: { ok: true } };
        }
        case 'set_section': {
          setClipping((prev) => {
            const next: ClippingState = action.reset === true
              ? defaultClipping(bounds)
              : {
                  x: { ...prev.x, ...(typeof action.x === 'object' && action.x ? action.x as Partial<ClippingState['x']> : {}) },
                  y: { ...prev.y, ...(typeof action.y === 'object' && action.y ? action.y as Partial<ClippingState['y']> : {}) },
                  z: { ...prev.z, ...(typeof action.z === 'object' && action.z ? action.z as Partial<ClippingState['z']> : {}) },
                  solidCap: typeof action.solidCap === 'boolean' ? action.solidCap : prev.solidCap,
                };
            engine?.setClipping(next);
            return next;
          });
          return { result: { ok: true } };
        }
        case 'set_explode': {
          const rawAmt = Number(action.amount);
          if (!Number.isFinite(rawAmt)) return { error: 'amount must be a finite number.' };
          const amt = Math.max(0, Math.min(1, rawAmt));
          setExplodeAmount(amt);
          engine?.setExplode(amt);
          return { result: { ok: true, explodeAmount: amt } };
        }
        case 'set_part_visibility': {
          const curModel = loadedRef.current;
          if (!curModel) return { error: 'No loaded model.' };
          const partId = typeof action.partId === 'string' ? action.partId : null;
          if (action.isolate === true) {
            if (partId !== null && !curModel.partObjects.has(partId)) {
              return { error: `Part not found: ${partId}` };
            }
            applyIsolatePart(partId);
            return { result: { ok: true } };
          }
          if (!partId || !curModel.partObjects.has(partId)) {
            return { error: `Part not found: ${partId || '(empty)'}` };
          }
          applyPartVisibility(partId, action.visible !== false);
          return { result: { ok: true } };
        }
        case 'select_part': {
          const curModel = loadedRef.current;
          if (!curModel) return { error: 'No loaded model.' };
          const partId = typeof action.partId === 'string' && action.partId.length > 0 ? action.partId : null;
          if (partId !== null && !curModel.partObjects.has(partId)) {
            return { error: `Part not found: ${partId}` };
          }
          engine?.selectPart(partId);
          if (partId !== null && action.focus === true) {
            engine?.focusPart(partId, false);
          }
          engine?.renderNow();
          return { result: { ok: true, selectedPartId: partId } };
        }
        case 'set_plate': {
          const curModel = loadedRef.current;
          if (!curModel) return { error: 'No loaded model.' };
          const pid = typeof action.plateId === 'number' ? action.plateId : null;
          if (pid !== null && !(curModel.threeMf?.plates || []).some((p) => p.id === pid)) {
            return { error: `Plate not found: ${pid}` };
          }
          const res = await toolpathCtrl.selectPlate(pid, makeToolpathContext());
          if (!res.ok) return { error: res.error };
          return {
            result: {
              ok: true,
              plateId: pid,
              viewMode: res.viewMode,
              ...(res.layer !== undefined ? { layer: res.layer, layerCount: res.layerCount } : {}),
              ...(res.truncated ? { truncated: true } : {}),
            },
          };
        }
        case 'set_view_mode': {
          const mode = action.mode === 'layers' ? 'layers' : 'model';
          const res = await switchViewMode(mode);
          if (!res.ok) return { error: res.error };
          return { result: res };
        }
        case 'set_layer': {
          const mt = toolpathCtrl.getMounted();
          if (
            !mt ||
            mt.docId !== activeDocRef.current?.id ||
            mt.revision !== activeRevisionRef.current ||
            (mt.entry !== 'standalone' && mt.plateId !== activePlateIdRef.current) ||
            mt.data.layers.length === 0
          ) {
            return { error: 'No G-code toolpath loaded for active document.' };
          }
          const gc = mt.data;
          const requested = Math.max(1, Math.round(Number(action.layer) || 1));
          const applied = engine?.setGcodeViewState({ maxLayer: requested });
          engine?.renderNow();
          const clamped = applied ? applied.layer : Math.min(gc.layers.length, requested);
          setGcodeLayer(clamped);
          gcodeLayerRef.current = clamped;
          return { result: { ok: true, layer: clamped, layerCount: gc.layers.length } };
        }
        case 'set_gcode_options': {
          const opts: { singleLayerOnly?: boolean; showTravel?: boolean; colorMode?: GcodeColorMode } = {};
          if (typeof action.singleLayerOnly === 'boolean') { setGcodeSingleLayer(action.singleLayerOnly); opts.singleLayerOnly = action.singleLayerOnly; }
          if (typeof action.showTravel === 'boolean') { setGcodeShowTravel(action.showTravel); opts.showTravel = action.showTravel; }
          if (action.colorMode === 'feature' || action.colorMode === 'filament') { setGcodeColorMode(action.colorMode); opts.colorMode = action.colorMode; }
          engine?.setGcodeViewState(opts);
          return { result: { ok: true } };
        }
        case 'capture_scene': {
          if (!engine || !activeDocRef.current || !loadedRef.current || loadingMsgRef.current || loadErrorRef.current) {
            return { error: 'Active document is not loaded and rendered yet.' };
          }
          const dataUrl = engine.capturePNG(action.transparent === true);
          const base64 = dataUrl.replace(/^data:image\/png;base64,/, '');
          return {
            result: {
              ok: true,
              documentId: activeDocRef.current.id,
              width: viewportHostRef.current?.clientWidth || 0,
              height: viewportHostRef.current?.clientHeight || 0,
              imageBase64: base64,
            },
          };
        }
        default:
          return { error: `Unsupported action: ${type}` };
      }
    } catch (err) {
      return { error: sanitizePublicError(err instanceof Error ? err.message : String(err)) };
    }
  }, [applyIsolatePart, applyPartVisibility, bounds, bridge, closeAllTabs, closeOtherTabs, closeTab, evictDocFromCache, handleReloadDoc, makeToolpathContext, reconcileAddedServerDocs, reorderTab, runTabAction, switchViewMode, toolpathCtrl]);

  useEffect(() => {
    if (!gcodePlaying || !activeGcodeData || viewMode !== 'layers') return;
    const maxL = activeGcodeData.layers.length;
    if (maxL <= 1) { setGcodePlaying(false); return; }
    const id = window.setInterval(() => {
      setGcodeLayer((prev) => {
        const next = prev >= maxL ? 1 : prev + 1;
        engineRef.current?.setGcodeViewState({ maxLayer: next });
        return next;
      });
    }, 110);
    return () => window.clearInterval(id);
  }, [gcodePlaying, activeGcodeData, viewMode]);

  const handleExportCutlistCSV = useCallback(() => {
    if (!loaded?.furniture || !activeDoc) return;
    const csv = exportFurnitureCutlistCSV(loaded.furniture);
    const stem = activeDoc.label.replace(/\.[^.]+$/, '');
    const bytes = new TextEncoder().encode(csv);
    void bridge.downloadArtifact(`${stem}-cutlist.csv`, 'text/csv;charset=utf-8', bytes).then(
      (via) => showToast(via === 'host' ? `Saved ${stem}-cutlist.csv` : `Exported ${stem}-cutlist.csv`),
      (err) => showToast(err instanceof Error ? err.message : 'Cutlist export failed'),
    );
  }, [activeDoc, bridge, loaded, showToast]);

  const liveStateRef = useRef<() => Record<string, unknown>>(buildLiveState);
  liveStateRef.current = buildLiveState;
  const execActionRef = useRef(executeHostAction);
  execActionRef.current = executeHostAction;
  const triggerHeartbeatRef = useRef<() => void>(() => {});

  useEffect(() => {
    if (!hasServerSession) return;
    let stopped = false;
    let inFlight = false;
    let timerId = 0;
    const idleIntervalMs = entrypoint === 'file' ? 3000 : 1200;
    const clearTimer = () => {
      if (timerId) {
        window.clearTimeout(timerId);
        timerId = 0;
      }
    };
    const scheduleNext = (delayMs: number) => {
      clearTimer();
      if (stopped || document.hidden) return;
      timerId = window.setTimeout(() => {
        timerId = 0;
        void tick();
      }, delayMs);
    };
    const tick = async () => {
      if (stopped || inFlight || document.hidden) return;
      clearTimer();
      inFlight = true;
      let hadActions = false;
      try {
        const seqBefore = tabMutationSeqRef.current;
        const syncActiveBefore = inFlightTabSyncsRef.current > 0;
        const syncEpochBefore = tabSyncEpochRef.current;
        const reply = await bridge.sendState(liveStateRef.current());
        if (stopped || reply.closed) {
          stopped = true;
          return;
        }
        if (
          reply.documents !== undefined &&
          !syncActiveBefore &&
          inFlightTabSyncsRef.current === 0 &&
          seqBefore === tabMutationSeqRef.current &&
          syncEpochBefore === tabSyncEpochRef.current &&
          bridge.canApplyDocsVersion(reply.docsVersion, false)
        ) {
          reconcileServerTabs(reply.documents);
          bridge.acknowledgeDocsVersion(reply.docsVersion);
        }
        if (reply.actions?.length) {
          hadActions = true;
          for (const act of reply.actions) {
            if (ackedActionsRef.current.has(act.actionId)) continue;
            let outcome = pendingAcksRef.current.get(act.actionId);
            if (!outcome) {
              outcome = await execActionRef.current(act);
              pendingAcksRef.current.set(act.actionId, outcome);
            }
            await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
            await bridge.sendState(liveStateRef.current(), {
              actionId: act.actionId,
              result: outcome.result,
              error: outcome.error,
            });
            pendingAcksRef.current.delete(act.actionId);
            ackedActionsRef.current.add(act.actionId);
            if (ackedActionsRef.current.size > 256) {
              const first = ackedActionsRef.current.values().next().value;
              if (first) ackedActionsRef.current.delete(first);
            }
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (CaliperBridge.isFatalSessionError(msg)) {
          stopped = true;
          return;
        }
      } finally {
        inFlight = false;
        if (!stopped && !document.hidden) {
          scheduleNext(hadActions ? 80 : idleIntervalMs);
        }
      }
    };
    triggerHeartbeatRef.current = () => {
      if (!stopped && !document.hidden && !inFlight) {
        void tick();
      }
    };
    const onVisibility = () => {
      if (document.hidden) clearTimer();
      else if (!stopped) void tick();
    };
    document.addEventListener('visibilitychange', onVisibility);
    void tick();
    return () => {
      stopped = true;
      clearTimer();
      document.removeEventListener('visibilitychange', onVisibility);
      triggerHeartbeatRef.current = () => {};
    };
  }, [hasServerSession, entrypoint, bridge, reconcileServerTabs]);

  useEffect(() => {
    if (hasServerSession && (mountedScene || loadError)) {
      triggerHeartbeatRef.current();
    }
  }, [hasServerSession, mountedScene, loadError]);

  useEffect(() => {
    if (!activeDoc || !loaded || !selectedPartId) {
      bridge.syncSelectionContext(null);
      return;
    }
    const part = loaded.parts.find((p) => p.id === selectedPartId);
    if (!part) {
      bridge.syncSelectionContext(null);
      return;
    }
    const partBounds = engineRef.current?.getPartWorldBounds(part.id) ?? null;
    const payload = buildSelectionModelContext(activeDoc, part, {
      bboxMinMm: partBounds?.min,
      bboxMaxMm: partBounds?.max,
      activePlateId,
      gcodeLayer: viewMode === 'layers' ? gcodeLayer : null,
    });
    bridge.syncSelectionContext(payload);
  }, [activeDoc, loaded, selectedPartId, activePlateId, viewMode, gcodeLayer, bridge]);

  const toggleAnnotating = useCallback(() => {
    if (!loaded) return;
    setActivePanel(null);
    setAnnotating((prev) => {
      const next = !prev;
      if (next && measureMode !== 'off') {
        setMeasureMode('off');
        engineRef.current?.setMeasureMode('off');
      }
      if (!next) {
        engineRef.current?.setHoveredPart(null);
      } else {
        setViewSignature(engineRef.current?.getViewSignature() || '');
      }
      return next;
    });
  }, [loaded, measureMode]);

  const startAnnotatingSelectedPart = useCallback(() => {
    const engine = engineRef.current;
    if (!engine || !loaded || !selectedPartId) return;
    const part = loaded.parts.find((p) => p.id === selectedPartId);
    if (!part) return;
    if (measureMode !== 'off') {
      setMeasureMode('off');
      engine.setMeasureMode('off');
    }
    const stageW = viewportHostRef.current?.clientWidth || 640;
    const stageH = viewportHostRef.current?.clientHeight || 480;
    const proj = engine.projectPartContourAnchor(part.id);
    const rect = proj?.rect ?? {
      left: Math.max(16, stageW * 0.35),
      top: Math.max(16, stageH * 0.35),
      width: Math.max(48, stageW * 0.3),
      height: Math.max(48, stageH * 0.3),
    };
    const pin = proj?.surfaceAnchor ?? { x: rect.left + rect.width * 0.5, y: rect.top + rect.height * 0.5 };
    const clampPct = (v: number) => Math.max(0, Math.min(100, Math.round(v * 10) / 10));
    const sig = engine.getViewSignature();
    const cam = engine.getCameraSnapshot();
    const bounds3d = engine.getPartWorldBounds(part.id);
    const center3d: [number, number, number] | undefined = bounds3d
      ? [
          Math.round(((bounds3d.min[0] + bounds3d.max[0]) * 0.5) * 10) / 10,
          Math.round(((bounds3d.min[1] + bounds3d.max[1]) * 0.5) * 10) / 10,
          Math.round(((bounds3d.min[2] + bounds3d.max[2]) * 0.5) * 10) / 10,
        ]
      : undefined;
    setViewSignature(sig);
    setInitialAnnotationSeed({
      key: Date.now(),
      rect,
      pin,
      element: true,
      target: {
        kind: 'object',
        partId: part.id,
        partName: part.name,
        dimensionsMm: part.dimensionsMm,
        ...(center3d ? { point3dMm: center3d } : {}),
        ...(part.material ? { material: part.material } : {}),
        ...(part.color ? { color: part.color } : {}),
        ...(typeof part.plateId === 'number' ? { plateId: part.plateId } : {}),
        screenPercent: {
          left: clampPct((rect.left / Math.max(stageW, 1)) * 100),
          top: clampPct((rect.top / Math.max(stageH, 1)) * 100),
          right: clampPct(((rect.left + rect.width) / Math.max(stageW, 1)) * 100),
          bottom: clampPct(((rect.top + rect.height) / Math.max(stageH, 1)) * 100),
        },
        box: rect,
      },
      camera: cam,
      viewSignature: sig,
    });
    setActivePanel(null);
    setAnnotating(true);
  }, [loaded, measureMode, selectedPartId]);

  const handleSubmitAnnotationBatch = useCallback(async (batch: AnnotationBatchPayload): Promise<'attached' | 'copied'> => {
    if (bridge.canPublishModelContext()) {
      const count = await bridge.addAnnotationBatch(batch);
      setAnnotationDraftCount(count);
      return 'attached';
    }
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(batch.text);
      return 'copied';
    }
    throw new Error('Could not attach annotations or copy to clipboard.');
  }, [bridge]);

  const handleClearAnnotationDraft = useCallback(async () => {
    await bridge.clearAnnotationDraft();
    setAnnotationDraftCount(0);
  }, [bridge]);

  const handleConsumeInitialSeed = useCallback(() => setInitialAnnotationSeed(null), []);
  const handleClearHover = useCallback(() => engineRef.current?.setHoveredPart(null), []);
  const handleAnnotatedPartsChange = useCallback((ids: string[]) => engineRef.current?.setAnnotatedParts(ids), []);
  const handleCloseAnnotating = useCallback(() => {
    setAnnotating(false);
    engineRef.current?.setHoveredPart(null);
    engineRef.current?.setAnnotatedParts([]);
  }, []);

  useEffect(() => {
    engineRef.current?.setAnnotatingMode(annotating);
  }, [annotating]);

  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.defaultPrevented) return;
      if (ev.key === 'Escape' && (dragHover || activePanel)) {
        if (dragHover) clearDropHint();
        else setActivePanel(null);
        return;
      }
      const el = document.activeElement;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT')) return;
      if ((ev.metaKey || ev.ctrlKey) && !ev.altKey && !ev.shiftKey && ev.key === '.') {
        ev.preventDefault();
        toggleAnnotating();
        return;
      }
      if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
      if (annotating) return;
      const key = ev.key.toLowerCase();
      const engine = engineRef.current;
      if (!engine) return;

      if (key === 'escape') {
        if (measureMode !== 'off') {
          setMeasureMode('off');
          engine.setMeasureMode('off');
        } else if (selectedPartId) {
          engine.selectPart(null);
        }
        return;
      }
      if (!loaded) return;

      switch (key) {
        case 'f': engine.fitView(true); break;
        case 'r': engine.setViewPreset('iso', true); break;
        case '0': engine.setViewPreset('iso', true); break;
        case '1': engine.setViewPreset('front', true); break;
        case '2': engine.setViewPreset('back', true); break;
        case '3': engine.setViewPreset('left', true); break;
        case '4': engine.setViewPreset('right', true); break;
        case '5': engine.setViewPreset('top', true); break;
        case '6': engine.setViewPreset('bottom', true); break;
        case 'o': {
          const next: ProjectionMode = projection === 'perspective' ? 'orthographic' : 'perspective';
          setProjection(next);
          engine.setProjection(next);
          break;
        }
        case 'w': {
          const next: ShadingMode = shading === 'wireframe' ? 'solid' : 'wireframe';
          setShading(next);
          engine.setShading(next);
          break;
        }
        case 'x': {
          const next: ShadingMode = shading === 'xray' ? 'solid' : 'xray';
          setShading(next);
          engine.setShading(next);
          break;
        }
        case 'c':
          setActivePanel((p) => (p === 'section' ? null : 'section'));
          break;
        case 'm':
          setActivePanel((p) => (p === 'measure' ? null : 'measure'));
          if (measureMode === 'off') {
            setMeasureMode('distance');
            engine.setMeasureMode('distance');
          }
          break;
        case 'g':
          setOverlays((prev) => {
            const next = { ...prev, grid: !prev.grid };
            engine.setOverlays(next);
            return next;
          });
          break;
        case 'h':
          if (ev.shiftKey) {
            applyIsolatePart(null);
          } else if (selectedPartId) {
            applyPartVisibility(selectedPartId, false);
          }
          break;
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [loaded, annotating, measureMode, activePanel, selectedPartId, projection, shading, applyIsolatePart, applyPartVisibility, toggleAnnotating, dragHover, clearDropHint]);

  const handleExportPNG = useCallback((transparent: boolean) => {
    const engine = engineRef.current;
    if (!engine || !loaded) return;
    const stem = (activeDoc?.label || 'caliper').replace(/\.[^.]+$/, '');
    const fileName = `${stem}${transparent ? '-transparent' : ''}.png`;
    void (async () => {
      try {
        const dataUrl = engine.capturePNG(transparent);
        const prefix = 'data:image/png;base64,';
        if (!dataUrl.startsWith(prefix)) throw new Error('Could not encode PNG image.');
        const bytes = decodeBase64(dataUrl.slice(prefix.length));
        const via = await bridge.downloadArtifact(fileName, 'image/png', bytes);
        showToast(via === 'host' ? `Saved ${fileName}` : `Exported ${fileName}`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'PNG export failed');
      }
    })();
  }, [activeDoc, bridge, loaded, showToast]);

  const handleExportTurntable = useCallback(async () => {
    const engine = engineRef.current;
    if (!engine || !loaded || recordingTurntable) return;
    setRecordingTurntable(true);
    try {
      const blob = await engine.recordTurntableWebM(3000);
      const stem = (activeDoc?.label || 'caliper').replace(/\.[^.]+$/, '');
      const fileName = `${stem}-turntable.webm`;
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const via = await bridge.downloadArtifact(fileName, 'video/webm', bytes);
      showToast(via === 'host' ? `Saved ${fileName}` : `Exported ${fileName}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Recording failed');
    } finally {
      setRecordingTurntable(false);
    }
  }, [activeDoc, bridge, loaded, recordingTurntable, showToast]);

  const handleCopySummary = useCallback(() => {
    if (!activeDoc || !loaded) return;
    const text = formatSummaryText(activeDoc, loaded);
    const policy = (document as unknown as { permissionsPolicy?: { allowsFeature?: (f: string) => boolean }; featurePolicy?: { allowsFeature?: (f: string) => boolean } });
    const checker = policy.permissionsPolicy ?? policy.featurePolicy;
    const allowed = typeof checker?.allowsFeature === 'function' ? checker.allowsFeature('clipboard-write') : true;
    if (allowed && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).then(
        () => showToast('Copied summary to clipboard'),
        () => showToast('Clipboard write unavailable'),
      );
      return;
    }
    showToast('Clipboard write unavailable in this frame');
  }, [activeDoc, loaded, showToast]);

  const handleShareSummary = useCallback(() => {
    if (!activeDoc || !loaded) return;
    const text = formatSummaryText(activeDoc, loaded);
    void bridge.publishModelContext(text).then(
      () => showToast('Shared summary with chat'),
      (err) => showToast(err instanceof Error ? err.message : 'Could not share with chat'),
    );
  }, [activeDoc, loaded, bridge, showToast]);

  const isFullscreen = displayMode === 'fullscreen';
  const canReload = Boolean(activeDoc?.path && !activeDoc.localBytes && hasServerSession);
  const selectedPart = useMemo(
    () => (selectedPartId && loaded ? loaded.parts.find((p) => p.id === selectedPartId) || null : null),
    [selectedPartId, loaded],
  );
  const isSelectedPartIsolated = useMemo(() => {
    if (!selectedPart || !loaded || loaded.parts.length <= 1) return false;
    return loaded.parts.every((p) => (p.id === selectedPart.id ? p.visible : !p.visible));
  }, [selectedPart, loaded]);

  const showSelection = Boolean(selectedPart && measureMode === 'off' && viewMode === 'model');
  const showLayerBar = Boolean(
    !annotating &&
    (!isFullscreen || activePanel !== 'assembly') &&
    viewMode === 'layers' &&
    activeGcodeData &&
    (activeGcodeData.layers.length > 1 || activeGcodeData.truncated || loaded?.format !== 'gcode'),
  );
  useEffect(() => {
    window.addEventListener('pointerdown', clearDropHint, true);
    window.addEventListener('dragend', clearDropHint);
    window.addEventListener('drop', clearDropHint);
    window.addEventListener('blur', clearDropHint);
    document.addEventListener('visibilitychange', clearDropHint);
    return () => {
      window.clearTimeout(dragTimer.current);
      window.removeEventListener('pointerdown', clearDropHint, true);
      window.removeEventListener('dragend', clearDropHint);
      window.removeEventListener('drop', clearDropHint);
      window.removeEventListener('blur', clearDropHint);
      document.removeEventListener('visibilitychange', clearDropHint);
    };
  }, [clearDropHint]);

  return (
    <div
      className="caliper-shell"
      data-host-fullscreen={isFullscreen && window.parent !== window ? '' : undefined}
      onDragOver={(ev) => {
        if (ev.dataTransfer.types.includes('Files')) {
          ev.preventDefault();
          window.clearTimeout(dragTimer.current);
          dragTimer.current = window.setTimeout(clearDropHint, 400);
          setDragHover(true);
        }
      }}
      onDragLeave={(ev) => {
        if (!(ev.relatedTarget instanceof Node) || !ev.currentTarget.contains(ev.relatedTarget)) clearDropHint();
      }}
      onDrop={(ev) => {
        clearDropHint();
        if (ev.dataTransfer.files?.length) {
          ev.preventDefault();
          void handleAddLocalFiles(ev.dataTransfer.files);
        }
      }}
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept=".stl,.3mf,.obj,.glb,.gltf,.vrm,.ply,.step,.stp,.iges,.igs,.brep,.brp,.3dm,.usdz,.usd,.usda,.amf,.gcode,.gco,.g,.off,.dxf,.dae,.kmz,.wrl,.x3d,.fbx,.3ds,.lwo,.vtk,.vox,.pcd,.pts,.bvh,.bscript,.js,.bxml,.xml,.csv,.b3d,.fr3d,.f3d"
        style={{ display: 'none' }}
        onChange={(ev) => {
          if (ev.target.files?.length) void handleAddLocalFiles(ev.target.files);
          ev.target.value = '';
        }}
      />

      <div className="caliper-workspace-row">
        {isFullscreen && activePanel === 'assembly' && loaded ? (
          <AssemblyDrawer
            loaded={loaded}
            activeDoc={activeDoc}
            tabs={tabs}
            selectedPartId={selectedPartId}
            onSelectPart={(id) => engineRef.current?.selectPart(id)}
            onTogglePartVisible={(id) => {
              const target = loaded.parts.find((p) => p.id === id);
              if (!target) return;
              applyPartVisibility(id, !target.visible);
            }}
            onIsolatePart={applyIsolatePart}
            activePlateId={activePlateId}
            onSelectPlate={applyPlateSelection}
            explodeAmount={explodeAmount}
            onExplodeChange={(v) => { setExplodeAmount(v); engineRef.current?.setExplode(v); }}
            compareMode={compareMode}
            compareTabId={compareTabId}
            onCompareChange={(m, tid) => { setCompareMode(m); setCompareTabId(tid); }}
            buildPlateFit={engineRef.current?.getBuildPlateFit() ?? null}
            viewMode={viewMode}
            onViewModeChange={(m) => { void switchViewMode(m); }}
            gcodeLoading={gcodeLoading}
            gcodeData={activeGcodeData}
            gcodeLayer={gcodeLayer}
            onGcodeLayerChange={(l) => { setGcodeLayer(l); engineRef.current?.setGcodeViewState({ maxLayer: l }); }}
            gcodeSingleLayer={gcodeSingleLayer}
            onGcodeSingleLayerChange={(v) => { setGcodeSingleLayer(v); engineRef.current?.setGcodeViewState({ singleLayerOnly: v }); }}
            gcodeShowTravel={gcodeShowTravel}
            onGcodeShowTravelChange={(v) => { setGcodeShowTravel(v); engineRef.current?.setGcodeViewState({ showTravel: v }); }}
            gcodeColorMode={gcodeColorMode}
            onGcodeColorModeChange={(m) => { setGcodeColorMode(m); engineRef.current?.setGcodeViewState({ colorMode: m }); }}
            gcodePlaying={gcodePlaying}
            onGcodePlayingChange={setGcodePlaying}
            edgeBandingOverlay={overlays.edgeBanding}
            onEdgeBandingOverlayChange={(v) => { setOverlays((prev) => { const next = { ...prev, edgeBanding: v }; engineRef.current?.setOverlays(next); return next; }); }}
            onExportCutlistCSV={handleExportCutlistCSV}
            onClose={() => setActivePanel(null)}
          />
        ) : null}

        <div className="caliper-stage">
          <div
            ref={viewportHostRef}
            style={{
              position: 'absolute',
              inset: 0,
              display: tabs.length > 0 ? 'block' : 'none',
              cursor: measureMode !== 'off' ? 'crosshair' : 'grab',
            }}
          />

          {compareMode === 'side-by-side' && compareTabId && tabs.length > 1 && loaded ? (
            <div
              style={{
                position: 'absolute',
                top: 0,
                bottom: 0,
                left: '50%',
                width: 1,
                background: 'var(--border-default)',
                pointerEvents: 'none',
                zIndex: 15,
              }}
            />
          ) : null}

          {tabs.length === 0 && !loadingMsg ? (
            <EmptyState
              recentFiles={recentFiles}
              hasServerSession={hasServerSession}
              onPickLocalFile={() => fileInputRef.current?.click()}
              onOpenRecent={(p) => { void handleOpenRecent(p); }}
              onOpenExample={(ex) => { void handleOpenExample(ex); }}
            />
          ) : null}

          {isFullscreen && tabs.length > 1 && !annotating ? (
            <div className="caliper-top-left-bar">
              <DocumentSwitcher
                tabs={tabs}
                closedTabs={closedTabs}
                activeTabId={activeTabId}
                openWithApps={openWithApps}
                openWithSupported={openWithSupported}
                onActivate={setActiveTabId}
                onClose={closeTab}
                onCloseOthers={closeOtherTabs}
                onCloseAll={closeAllTabs}
                onReopenClosed={reopenClosed}
                onReload={(id) => { void handleReloadDoc(id); }}
                onPickLocalFile={() => fileInputRef.current?.click()}
                onRequestOpenWithList={loadOpenWithApps}
                onFileAction={handleFileAction}
              />
            </div>
          ) : null}

          {loaded && activeDoc ? (
            <AnnotationLayer
              active={annotating}
              documentTitle={activeDoc.label}
              sceneKey={activeDoc.id + ':' + (activeRevision || '')}
              viewSignature={viewSignature}
              draftCount={annotationDraftCount}
              canAttachToChat={bridge.canPublishModelContext()}
              canAttachImage={bridge.canPublishModelContextImage()}
              initialSeed={initialAnnotationSeed}
              onConsumeInitialSeed={handleConsumeInitialSeed}
              onClose={handleCloseAnnotating}
              onHoverAt={(cx, cy, gran) => {
                const info = engineRef.current?.hoverAnnotationAt(cx, cy, gran) ?? null;
                engineRef.current?.setHoveredPart(info?.partId ?? null);
                return info;
              }}
              onClearHover={handleClearHover}
              onAnnotatedPartsChange={handleAnnotatedPartsChange}
              onInspectPoint={(cx, cy, gran) => engineRef.current!.inspectAnnotationAtPoint(cx, cy, gran)}
              onInspectRegion={(rect) => engineRef.current!.inspectAnnotationRegion(rect)}
              onGetCameraSnapshot={() => engineRef.current!.getCameraSnapshot()}
              onRestoreCamera={(cam) => engineRef.current?.restoreCameraSnapshot(cam, true)}
              onCaptureScreenshot={(marks) => engineRef.current?.captureAnnotatedImage(marks) ?? null}
              onWheelPassthrough={(ev) => engineRef.current?.handleWheelEvent(ev)}
              onPointerNavPassthrough={(ev) => engineRef.current?.startPointerNavigation(ev)}
              onSubmitBatch={handleSubmitAnnotationBatch}
              onClearChatDraft={handleClearAnnotationDraft}
            />
          ) : null}

          {projectedLabels.map((lbl) => (
            lbl.visible ? (
              <div key={lbl.id} className="caliper-measure-label tabular" style={{ left: lbl.x, top: lbl.y }}>
                {lbl.label}
              </div>
            ) : null
          ))}

          {measureMode !== 'off' && snapIndicator.snapped && snapIndicator.pos ? (
            <div
              style={{
                position: 'absolute',
                left: snapIndicator.pos[0] - 6,
                top: snapIndicator.pos[1] - 6,
                width: 12,
                height: 12,
                borderRadius: 99,
                border: '2px solid var(--focus-ring)',
                pointerEvents: 'none',
                zIndex: 19,
              }}
            />
          ) : null}

          {loaded && !annotating ? (
            <div className="caliper-status-bar">
              {isFullscreen ? (
                <ViewCube
                  cubeRef={viewCubeRef}
                  onSelectView={(preset) => engineRef.current?.setViewPreset(preset, true)}
                />
              ) : null}
              {showSelection && selectedPart ? (
                <SelectionBar
                  part={selectedPart}
                  totalParts={loaded.parts.length}
                  isIsolated={isSelectedPartIsolated}
                  onAnnotatePart={startAnnotatingSelectedPart}
                  onFocusPart={() => { engineRef.current?.focusPart(selectedPart.id, true); }}
                  onToggleIsolate={() => applyIsolatePart(isSelectedPartIsolated ? null : selectedPart.id)}
                  onClear={() => engineRef.current?.selectPart(null)}
                />
              ) : showLayerBar && activeGcodeData ? (
                <div className="caliper-layer-bar" role="toolbar" aria-label="Layer scrubber">
                  {activeGcodeData.layers.length > 1 ? (
                    <>
                      <button
                        type="button"
                        className="caliper-icon-btn caliper-selection-tool"
                        aria-label={gcodePlaying ? 'Pause layers' : 'Play layers'}
                        onClick={() => setGcodePlaying((p) => !p)}
                      >
                        {gcodePlaying ? <PauseIcon size={12} /> : <PlayIcon size={12} />}
                      </button>
                      <CodexSlider
                        ariaLabel="Scrub print layer"
                        min={1}
                        max={activeGcodeData.layers.length}
                        value={Math.min(gcodeLayer, activeGcodeData.layers.length)}
                        onChange={(l) => { setGcodeLayer(l); engineRef.current?.setGcodeViewState({ maxLayer: l }); }}
                      />
                    </>
                  ) : null}
                  <span
                    className="caliper-layer-count tabular"
                    title={activeGcodeData.truncated ? 'Preview truncated to segment limit' : undefined}
                  >
                    {gcodeLayer} / {activeGcodeData.layers.length}
                    {activeGcodeData.truncated ? <span className="caliper-layer-trunc"> (truncated)</span> : null}
                  </span>
                  {loaded.format !== 'gcode' ? (
                    <>
                      <span className="caliper-selection-divider" aria-hidden="true" />
                      <button
                        type="button"
                        className="caliper-layer-exit"
                        aria-label="Return to full 3D model without layers"
                        title="Return to full 3D model without layers"
                        onClick={() => { void switchViewMode('model'); }}
                      >
                        <CubeIcon size={14} />
                        <span>Full model</span>
                      </button>
                    </>
                  ) : null}
                </div>
              ) : (
                <div className="caliper-dim-pill tabular">
                  <span className="caliper-dim-text">
                    {loaded.stats.dimensionsMm[0]} × {loaded.stats.dimensionsMm[1]} × {loaded.stats.dimensionsMm[2]} mm
                  </span>
                  {loaded.furniture ? (
                    <span className="caliper-dim-vol" style={{ color: 'var(--text-primary)', fontWeight: 500 }}>
                      {loaded.furniture.panelCount} pcs · {loaded.furniture.totalAreaM2.toFixed(2)} m²
                    </span>
                  ) : (loaded.print?.estimatedWeightG || loaded.threeMf?.estimatedWeightG) ? (
                    <span className="caliper-dim-vol" style={{ color: 'var(--text-primary)', fontWeight: 500 }}>
                      {(loaded.print?.estimatedWeightG || loaded.threeMf?.estimatedWeightG)!.toFixed(1)} g{(loaded.print?.layerCount || loaded.threeMf?.layerCount) ? ` · ${loaded.print?.layerCount || loaded.threeMf?.layerCount} layers` : ''}
                    </span>
                  ) : loaded.stats.volumeCm3 !== null && loaded.stats.volumeCm3 > 0 ? (
                    <span className="caliper-dim-vol" style={{ color: 'var(--text-primary)', fontWeight: 500 }}>
                      {loaded.stats.volumeCm3.toFixed(1)} cm³
                    </span>
                  ) : null}
                  {measureMode !== 'off' ? (
                    <span style={{ color: 'var(--focus-ring)', fontWeight: 500 }}>
                      {measureMode === 'distance' ? `Pick ${2 - pendingPts} pt` : `Pick ${3 - pendingPts} pt`}
                    </span>
                  ) : null}
                </div>
              )}
            </div>
          ) : null}

          {!annotating && (loaded || (isFullscreen && tabs.length > 0)) ? (
            <RightRail
              showTools={isFullscreen && tabs.length > 0}
              leadingControl={loaded ? <AnnotateToggle onToggle={toggleAnnotating} /> : null}
              activePanel={activePanel}
              onTogglePanel={(p) => setActivePanel((cur) => (cur === p ? null : p))}
              loaded={loaded}
              activeDoc={activeDoc}
              shading={shading}
              onShadingChange={(m) => { setShading(m); engineRef.current?.setShading(m); }}
              clayOverride={clayOverride}
              onClayOverrideChange={(v) => { setClayOverride(v); engineRef.current?.setClayOverride(v); }}
              overlays={overlays}
              onOverlaysChange={(patch) => {
                setOverlays((prev) => {
                  const next = { ...prev, ...patch };
                  engineRef.current?.setOverlays(next);
                  return next;
                });
              }}
              unit={unit}
              onUnitChange={setUnit}
              upAxis={upAxis}
              onUpAxisChange={(a) => { setUpAxis(a); engineRef.current?.setUpAxis(a); }}
              stepQuality={stepQuality}
              onStepQualityChange={setStepQuality}
              plyAsPoints={plyAsPoints}
              plyPointSize={plyPointSize}
              onPlyOptionsChange={(asPoints, sz) => {
                setPlyAsPoints(asPoints);
                setPlyPointSize(sz);
                engineRef.current?.setPlyPointOptions(asPoints, sz);
              }}
              animPlaying={animPlaying}
              animClipIndex={animClipIndex}
              onAnimChange={(playing, clip) => {
                setAnimPlaying(playing);
                if (typeof clip === 'number') setAnimClipIndex(clip);
                engineRef.current?.setAnimationState(playing, clip);
              }}
              clipping={clipping}
              bounds={bounds}
              onClippingChange={(c) => { setClipping(c); engineRef.current?.setClipping(c); }}
              onResetClipping={() => {
                const reset = defaultClipping(bounds);
                setClipping(reset);
                engineRef.current?.setClipping(reset);
              }}
              measureMode={measureMode}
              onMeasureModeChange={(m) => {
                if (m !== 'off' && annotating) {
                  setAnnotating(false);
                  engineRef.current?.setHoveredPart(null);
                }
                setMeasureMode(m);
                engineRef.current?.setMeasureMode(m);
              }}
              measurements={measurements}
              onDeleteMeasurement={(id) => engineRef.current?.deleteMeasurement(id)}
              onClearMeasurements={() => engineRef.current?.clearMeasurements()}
              projection={projection}
              onProjectionChange={(p) => { setProjection(p); engineRef.current?.setProjection(p); }}
              navMode={navMode}
              onNavModeChange={(n) => { setNavMode(n); engineRef.current?.setNavigationMode(n); }}
              trackpadPreset={trackpadPreset}
              onTrackpadPresetChange={(p) => { setTrackpadPreset(p); engineRef.current?.setTrackpadPreset(p); }}
              onSelectView={(preset) => engineRef.current?.setViewPreset(preset, true)}
              onFitView={() => engineRef.current?.fitView(true)}
              onResetView={() => engineRef.current?.setViewPreset('iso', true)}
              onExportPNG={handleExportPNG}
              onExportTurntable={() => { void handleExportTurntable(); }}
              recordingTurntable={recordingTurntable}
              openWithSupported={openWithSupported}
              openWithApps={openWithApps}
              onReloadActive={() => { if (activeDoc) void handleReloadDoc(activeDoc.id); }}
              onFileAction={(type, targetId) => { if (activeDoc) handleFileAction(activeDoc.id, type, targetId); }}
            />
          ) : null}

          {!annotating ? (
            <div className="caliper-actions">
              <CodexCapsule
                displayMode={displayMode}
                canToggleDisplayMode={canToggleDisplayMode}
                canReload={canReload}
                hasModel={Boolean(loaded)}
                canShareContext={bridge.canPublishModelContext()}
                onToggleDisplayMode={() => {
                  const target = displayMode === 'inline' ? 'fullscreen' : 'inline';
                  void bridge.requestDisplayMode(target).then(setDisplayMode).catch(() => {});
                }}
                onReload={() => { if (activeDoc) void handleReloadDoc(activeDoc.id); }}
                onCopySummary={handleCopySummary}
                onShareSummary={handleShareSummary}
              />
            </div>
          ) : null}

          {loadingMsg ? (
            <div
              role="status"
              style={{
                position: 'absolute',
                inset: 0,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                background: 'color-mix(in srgb, var(--surface-canvas) 75%, transparent)',
                zIndex: 50,
                fontSize: 13,
                color: 'var(--text-secondary)',
              }}
            >
              {loadingMsg}
            </div>
          ) : null}

          {loadError && !errorDismissed ? (
            <div
              role="alert"
              style={{
                position: 'absolute',
                top: 56,
                left: '50%',
                transform: 'translateX(-50%)',
                zIndex: 60,
                maxWidth: 'min(480px, calc(100% - 24px))',
                padding: '8px 12px',
                borderRadius: 'var(--radius-popover)',
                background: 'var(--status-error-bg)',
                color: 'var(--status-error)',
                border: '1px solid var(--border-default)',
                boxShadow: 'var(--shadow-menu)',
                fontSize: 12,
                display: 'flex',
                alignItems: 'center',
                gap: 10,
              }}
            >
              <span>{loadError}</span>
              <button
                type="button"
                className="caliper-btn"
                style={{ height: 22, fontSize: 11, padding: '0 8px' }}
                onClick={() => setErrorDismissed(true)}
              >
                Dismiss
              </button>
            </div>
          ) : null}

          {toastMsg ? (
            <div
              role="status"
              style={{
                position: 'absolute',
                bottom: 'calc(var(--bottom-inset) + 56px)',
                right: 12,
                zIndex: 55,
                padding: '6px 10px',
                borderRadius: 'var(--radius-item)',
                background: 'var(--surface-popover)',
                border: '1px solid var(--border-default)',
                boxShadow: 'var(--shadow-pill)',
                fontSize: 12,
                color: 'var(--text-primary)',
              }}
            >
              {toastMsg}
            </div>
          ) : null}

          {dragHover && !annotating ? (
            <div
              style={{
                position: 'absolute',
                inset: 8,
                zIndex: 70,
                borderRadius: 'var(--radius-popover)',
                border: '1px dashed var(--border-strong)',
                background: 'color-mix(in srgb, var(--surface-canvas) 62%, transparent)',
                backdropFilter: 'blur(4px)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                pointerEvents: 'none',
                fontSize: 13,
                fontWeight: 500,
                color: 'var(--text-primary)',
              }}
            >
              Drop 3D files to open
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
