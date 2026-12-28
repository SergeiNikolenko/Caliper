import type * as THREE from 'three';

export type ShadingMode = 'solid' | 'edges' | 'wireframe' | 'xray' | 'normals';
export type ProjectionMode = 'perspective' | 'orthographic';
export type NavigationMode = 'turntable' | 'trackball';
export type TrackpadPreset = 'bambu' | 'classic';
export type BuildPlatePreset = 'auto' | 'off' | 'a1mini' | 'bambu256' | 'h2d' | 'prusa' | 'voron300';
export type BuildPlateSurface = 'auto' | 'textured_pei' | 'smooth_pei' | 'cool_plate' | 'engineering';
export type GcodeColorMode = 'feature' | 'filament';
export type ViewMode = 'model' | 'layers';
export type UpAxis = 'z' | 'y';
export type ModelUnit = 'mm' | 'cm' | 'in';
export type StepQuality = 'draft' | 'standard' | 'high';
export type MeasureMode = 'off' | 'distance' | 'angle' | 'diameter';
export type CompareMode = 'off' | 'overlay' | 'side-by-side';
export type CameraViewPreset = 'iso' | 'front' | 'back' | 'left' | 'right' | 'top' | 'bottom';
export type RailPanel = 'assembly' | 'shading' | 'section' | 'measure' | 'camera' | null;

export type ManifoldStatus = 'watertight' | 'open' | 'non_manifold' | 'unchecked' | 'inapplicable';

export interface ManifoldReport {
  status: ManifoldStatus;
  checked: boolean;
  watertight: boolean | null;
  openEdges: number | null;
  nonManifoldEdges: number | null;
  invertedWinding: boolean | null;
  reason?: string;
}

export interface FilamentInfo {
  id: number;
  type: string;
  color: string;
  vendor?: string;
  profile?: string;
  densityGcm3?: number;
  costPerKg?: number;
  usedGrams?: number;
  usedMeters?: number;
  usedCm3?: number;
  estimatedCost?: number;
  nozzleTempC?: number;
  bedTempC?: number;
}

export interface GcodeFeatureStat {
  id: number;
  name: string;
  color: string;
  segments: number;
  extrusionMm: number;
}

export interface PrintMetadata {
  slicer?: string;
  printerModel?: string;
  printerModelId?: string;
  bedType?: string;
  bedSizeMm?: [number, number, number];
  nozzleDiameterMm?: number;
  nozzleTempC?: number;
  nozzleTempInitialC?: number;
  bedTempC?: number;
  bedTempInitialC?: number;
  layerCount?: number;
  layerHeightMm?: number;
  firstLayerHeightMm?: number;
  infillDensity?: string;
  infillPattern?: string;
  wallLoops?: number;
  topShellLayers?: number;
  bottomShellLayers?: number;
  supportEnabled?: boolean;
  supportType?: string;
  brimType?: string;
  brimWidthMm?: number;
  estimatedTimeSec?: number;
  estimatedWeightG?: number;
  totalFilamentMeters?: number;
  totalFilamentCm3?: number;
  estimatedCost?: number;
  filaments?: FilamentInfo[];
  features?: GcodeFeatureStat[];
  truncated?: boolean;
  truncatedExtrude?: boolean;
  truncatedTravel?: boolean;
  truncatedReason?: string;
  parsedLayerCount?: number;
}

export interface PlateSummary {
  id: number;
  name: string;
  objectIds: string[];
  partIds?: string[];
  printerModel?: string;
  printerModelId?: string;
  bedType?: string;
  bedSizeMm?: [number, number, number];
  nozzleDiameterMm?: number;
  estimatedTimeSec?: number;
  estimatedWeightG?: number;
  totalFilamentMeters?: number;
  totalFilamentCm3?: number;
  layerCount?: number;
  layerHeightMm?: number;
  supportUsed?: boolean;
  hasGcode?: boolean;
  gcodeEntry?: string;
  filaments?: FilamentInfo[];
}

export interface ThreeMFMetadata {
  application?: string;
  printerModel?: string;
  printerModelId?: string;
  printProfile?: string;
  bedType?: string;
  bedSizeMm?: [number, number, number];
  nozzleDiameterMm?: number;
  nozzleTempC?: number;
  nozzleTempInitialC?: number;
  bedTempC?: number;
  bedTempInitialC?: number;
  estimatedTimeSec?: number;
  estimatedWeightG?: number;
  totalFilamentMeters?: number;
  totalFilamentCm3?: number;
  estimatedCost?: number;
  layerCount?: number;
  layerHeightMm?: number;
  firstLayerHeightMm?: number;
  infillDensity?: string;
  infillPattern?: string;
  wallLoops?: number;
  topShellLayers?: number;
  bottomShellLayers?: number;
  supportEnabled?: boolean;
  supportType?: string;
  brimType?: string;
  brimWidthMm?: number;
  hasGcode?: boolean;
  gcodeEntries?: string[];
  plates?: PlateSummary[];
  filaments?: FilamentInfo[];
}

export interface MaterialSummary {
  name: string;
  color?: string;
  partCount?: number;
  areaM2?: number;
  thicknessMm?: number;
  textured?: boolean;
}

export interface FurniturePanelSummary {
  id: string;
  name: string;
  block?: string;
  orientation: 'vertical' | 'horizontal' | 'front';
  minMm: [number, number, number];
  maxMm: [number, number, number];
  lengthMm: number;
  widthMm: number;
  thicknessMm: number;
  material?: string;
  color?: string;
  grain?: string;
  edgeBanding?: string;
  edgeSides?: number;
  edgeLengthM?: number;
  areaM2: number;
  note?: string;
}

export interface EdgeBandingSummary {
  spec: string;
  totalMeters: number;
  panelCount: number;
}

export interface HardwareSummary {
  name: string;
  count: number;
  note?: string;
}

export interface FurnitureMetadata {
  source: 'bazis-script' | 'bazis-xml' | 'cutlist-csv';
  projectName?: string;
  defaultThicknessMm?: number;
  panelCount: number;
  totalAreaM2: number;
  estimatedSheets?: number;
  sheetFormatMm?: string;
  totalEdgeBandingM?: number;
  companionCutlist?: string;
  blocks?: string[];
  edgeBandings?: EdgeBandingSummary[];
  hardware?: HardwareSummary[];
  panels: FurniturePanelSummary[];
}

export interface GcodeLayerRange {
  layerIndex: number;
  zMm: number;
  extrudeVertexStart: number;
  extrudeVertexCount: number;
  travelVertexStart: number;
  travelVertexCount: number;
}

export interface GcodeToolpathData {
  extrudePositions: Float32Array;
  extrusionSizes: Float32Array;
  extrudeFeatureColors: Float32Array;
  extrudeFilamentColors: Float32Array;
  travelPositions: Float32Array;
  layers: GcodeLayerRange[];
  bboxMin: [number, number, number];
  bboxMax: [number, number, number];
  print: PrintMetadata;
  truncated?: boolean;
  truncatedExtrude?: boolean;
  truncatedTravel?: boolean;
  truncatedReason?: string;
  droppedExtrudeSegments?: number;
  droppedTravelSegments?: number;
}

export interface CADMetadata {
  schema?: string;
  productNames?: string[];
  solidCount?: number;
  provisional?: boolean;
}

export interface FormatSummary {
  format: string;
  fileName: string;
  byteCount: number;
  triangles: number;
  vertices: number;
  bbox?: [number, number, number, number, number, number];
  dimensionsMm?: [number, number, number];
  volumeCm3?: number;
  surfaceAreaCm2?: number;
  estimatedMassG?: Record<string, number>;
  manifold?: ManifoldReport;
  materials?: MaterialSummary[];
  threeMf?: ThreeMFMetadata;
  print?: PrintMetadata;
  furniture?: FurnitureMetadata;
  cad?: CADMetadata;
  pointCloud?: boolean;
  hasVertexColors?: boolean;
  animations?: number;
  provisional?: boolean;
}

export interface DocumentDescriptor {
  id: string;
  label: string;
  path?: string;
  format: string;
  byteCount: number;
  sha256?: string;
  streamFormat?: string;
  streamByteCount?: number;
  streamSha256?: string;
  modTimeMs?: number;
  summary?: FormatSummary;
  companions?: string[];
  localBytes?: Uint8Array;
}

export interface PartInfo {
  id: string;
  name: string;
  block?: string;
  material?: string;
  thicknessMm?: number;
  edgeBanding?: string;
  grain?: string;
  areaM2?: number;
  triangles: number;
  visible: boolean;
  color?: string;
  extruder?: number;
  plateId?: number;
  dimensionsMm: [number, number, number];
}

export interface GeometryStats {
  dimensionsMm: [number, number, number];
  bboxMin: [number, number, number];
  bboxMax: [number, number, number];
  volumeCm3: number | null;
  surfaceAreaCm2: number | null;
  triangles: number;
  vertices: number;
  partCount: number;
  manifold: ManifoldReport;
  openEdgePositions: Float32Array;
}

export interface BaselineTransform {
  position: THREE.Vector3;
  quaternion: THREE.Quaternion;
  scale: THREE.Vector3;
}

export interface BaselineMaterialEntry {
  material: THREE.Material | THREE.Material[];
  emissiveHex: number[];
  emissiveIntensity: number[];
}

export interface LoadedModel {
  root: THREE.Group;
  parts: PartInfo[];
  partObjects: Map<string, THREE.Object3D>;
  stats: GeometryStats;
  format: string;
  threeMf?: ThreeMFMetadata;
  print?: PrintMetadata;
  furniture?: FurnitureMetadata;
  materials?: MaterialSummary[];
  gcodeData?: GcodeToolpathData;
  embeddedGcodeEntries?: string[];
  rawBytes?: Uint8Array;
  edgeBandingLines?: THREE.LineSegments;
  animations: THREE.AnimationClip[];
  isPointCloud: boolean;
  hasVertexColors: boolean;
  hasSourceMaterials: boolean;
  preserveBedCoordinates: boolean;
  baselineRootPosition: THREE.Vector3;
  baselinePartTransforms: Map<string, BaselineTransform>;
  baselineMaterials: Map<THREE.Mesh, BaselineMaterialEntry>;
  dispose: () => void;
}

export interface ClipAxisState {
  enabled: boolean;
  positionMm: number;
  flipped: boolean;
}

export interface ClippingState {
  x: ClipAxisState;
  y: ClipAxisState;
  z: ClipAxisState;
  solidCap: boolean;
}

export interface OverlayState {
  grid: boolean;
  axes: boolean;
  bbox: boolean;
  overhangs: boolean;
  overhangAngleDeg: 45 | 55;
  openEdges: boolean;
  edgeBanding: boolean;
  buildPlate: BuildPlatePreset;
  buildPlateSurface: BuildPlateSurface;
}

export interface MeasurementRecord {
  id: string;
  mode: Exclude<MeasureMode, 'off'>;
  points: [number, number, number][];
  label: string;
  detail?: string;
  anchor: [number, number, number];
}

export interface ProjectedLabel {
  id: string;
  x: number;
  y: number;
  visible: boolean;
  label: string;
  detail?: string;
}

export interface AppTarget {
  id: string;
  name: string;
  appPath: string;
  bundleId?: string;
  rank: number;
  iconUrl?: string;
}

export interface RecentFileEntry {
  path: string;
  label: string;
  format: string;
  byteCount: number;
  openedAt: number;
}

export interface SessionAuth {
  sessionId: string;
  token: string;
  presentationId: string;
  docsVersion?: number;
}

export interface PendingHostAction {
  actionId: string;
  action: Record<string, unknown>;
}

export type AnnotationGranularity = 'object' | 'point';

export interface ScreenRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface ScreenPercentBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface CameraSnapshot {
  position: [number, number, number];
  target: [number, number, number];
  up: [number, number, number];
  projection: ProjectionMode;
  orthoHalfHeight: number;
}

export interface AnnotationPartSummary {
  id: string;
  name: string;
  dimensionsMm: [number, number, number];
  material?: string;
  color?: string;
  plateId?: number;
}

export interface AnnotationTarget {
  kind: 'object' | 'point' | 'region';
  partId?: string;
  partName?: string;
  parts?: AnnotationPartSummary[];
  dimensionsMm?: [number, number, number];
  point3dMm?: [number, number, number];
  normal?: [number, number, number];
  overhangDeg?: number;
  material?: string;
  color?: string;
  plateId?: number;
  gcodeLayer?: number;
  screenPercent: ScreenPercentBounds;
  box?: ScreenRect;
}

export interface AnnotationItem {
  id: number;
  rect: ScreenRect;
  pin: { x: number; y: number };
  comment: string;
  element: boolean;
  target: AnnotationTarget;
  camera: CameraSnapshot;
  viewSignature: string;
}

export interface AnnotationImage {
  data: string;
  mimeType: string;
}

export interface HoverTargetInfo {
  kind: 'object' | 'point';
  partId: string | null;
  label: string;
  detail?: string;
  rect: ScreenRect;
  point?: { x: number; y: number };
  anchor?: { x: number; y: number };
}

export interface ModelContextContentBlock {
  type: 'text' | 'image';
  text?: string;
  data?: string;
  mimeType?: string;
  annotations?: { audience?: string[] };
  _meta?: Record<string, unknown>;
}

export interface ModelContextPayload {
  content: ModelContextContentBlock[];
  structuredContent?: Record<string, unknown>;
  presentation?: {
    composerAttachmentLayout: 'card';
    composerLabel: string;
  };
}
