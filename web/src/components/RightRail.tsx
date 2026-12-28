import * as Tooltip from '@radix-ui/react-tooltip';
import { useState } from 'react';
import {
  formatManifoldText,
  isManifoldSolidCapEligible,
  MATERIAL_DENSITIES,
} from '../engine/geometryMath';
import type {
  AppTarget,
  BuildPlatePreset,
  BuildPlateSurface,
  CameraViewPreset,
  ClippingState,
  DocumentDescriptor,
  LoadedModel,
  MeasureMode,
  MeasurementRecord,
  ModelUnit,
  NavigationMode,
  OverlayState,
  ProjectionMode,
  RailPanel,
  ShadingMode,
  StepQuality,
  TrackpadPreset,
  UpAxis,
} from '../types';
import {
  CameraIcon,
  CubeIcon,
  FolderIcon,
  LayersIcon,
  RefreshIcon,
  RulerIcon,
  ScissorsIcon,
  TrashIcon,
} from './AtlasIcons';

interface RightRailProps {
  activePanel: RailPanel;
  onTogglePanel: (panel: Exclude<RailPanel, null>) => void;
  loaded: LoadedModel | null;
  activeDoc: DocumentDescriptor | null;
  shading: ShadingMode;
  onShadingChange: (m: ShadingMode) => void;
  clayOverride: boolean;
  onClayOverrideChange: (v: boolean) => void;
  overlays: OverlayState;
  onOverlaysChange: (patch: Partial<OverlayState>) => void;
  unit: ModelUnit;
  onUnitChange: (u: ModelUnit) => void;
  upAxis: UpAxis;
  onUpAxisChange: (a: UpAxis) => void;
  stepQuality: StepQuality;
  onStepQualityChange: (q: StepQuality) => void;
  plyAsPoints: boolean;
  plyPointSize: number;
  onPlyOptionsChange: (asPoints: boolean, size: number) => void;
  animPlaying: boolean;
  animClipIndex: number;
  onAnimChange: (playing: boolean, clipIndex?: number) => void;
  clipping: ClippingState;
  bounds: { min: [number, number, number]; max: [number, number, number] };
  onClippingChange: (next: ClippingState) => void;
  onResetClipping: () => void;
  measureMode: MeasureMode;
  onMeasureModeChange: (m: MeasureMode) => void;
  measurements: MeasurementRecord[];
  onDeleteMeasurement: (id: string) => void;
  onClearMeasurements: () => void;
  projection: ProjectionMode;
  onProjectionChange: (p: ProjectionMode) => void;
  navMode: NavigationMode;
  onNavModeChange: (n: NavigationMode) => void;
  trackpadPreset: TrackpadPreset;
  onTrackpadPresetChange: (p: TrackpadPreset) => void;
  onSelectView: (preset: CameraViewPreset) => void;
  onFitView: () => void;
  onResetView: () => void;
  onExportPNG: (transparent: boolean) => void;
  onExportTurntable: () => void;
  recordingTurntable: boolean;
  openWithSupported: boolean;
  openWithApps: AppTarget[];
  onReloadActive: () => void;
  onFileAction: (type: 'reveal' | 'open_default' | 'open_with', targetId?: string) => void;
}

const RAIL_ITEMS: Array<{
  id: Exclude<RailPanel, null>;
  label: string;
  hotkey?: string;
  Icon: typeof LayersIcon;
}> = [
  { id: 'assembly', label: 'Assembly & plates', Icon: LayersIcon },
  { id: 'shading', label: 'Display & overlays', hotkey: 'W', Icon: CubeIcon },
  { id: 'section', label: 'Clipping planes', hotkey: 'C', Icon: ScissorsIcon },
  { id: 'measure', label: 'Measure & geometry', hotkey: 'M', Icon: RulerIcon },
  { id: 'camera', label: 'Camera & export', hotkey: 'O', Icon: CameraIcon },
];

export function RightRail(props: RightRailProps) {
  const [measureTab, setMeasureTab] = useState<'measure' | 'geometry'>('measure');
  const [materialName, setMaterialName] = useState<string>('PLA');

  const { loaded, activeDoc, activePanel } = props;
  const fmt = activeDoc?.format || '';
  const hasDiskPath = Boolean(activeDoc?.path && !activeDoc.localBytes);
  const density = MATERIAL_DENSITIES[materialName] ?? 1.24;
  const validVol = loaded?.stats.volumeCm3 ?? null;
  const estMassG = validVol !== null ? (validVol * density).toFixed(1) : null;
  const solidCapAllowed = Boolean(
    loaded &&
    isManifoldSolidCapEligible(loaded.stats.manifold, loaded.isPointCloud) &&
    props.shading !== 'wireframe' &&
    props.shading !== 'xray' &&
    !(loaded.format === 'ply' && props.plyAsPoints),
  );

  const manifoldColor = (status: string, inverted: boolean | null): string => {
    if (status === 'watertight' && !inverted) return 'var(--status-success)';
    if (status === 'non_manifold') return 'var(--status-error)';
    if (status === 'open' || inverted) return 'var(--status-warning)';
    return 'var(--text-secondary)';
  };

  return (
    <Tooltip.Provider delayDuration={250}>
      <div className="caliper-rail" role="toolbar" aria-label="3D inspection tools">
        {RAIL_ITEMS.map((item) => {
          const active = activePanel === item.id;
          const Icon = item.Icon;
          return (
            <Tooltip.Root key={item.id}>
              <Tooltip.Trigger asChild>
                <button
                  type="button"
                  className="caliper-icon-btn"
                  data-active={active ? 'true' : 'false'}
                  aria-label={item.label}
                  aria-pressed={active}
                  onClick={() => props.onTogglePanel(item.id)}
                >
                  <Icon size={16} />
                </button>
              </Tooltip.Trigger>
              <Tooltip.Portal>
                <Tooltip.Content className="caliper-tooltip" side="left" sideOffset={8}>
                  <span>{item.label}</span>
                  {item.hotkey ? <kbd className="caliper-kbd">{item.hotkey}</kbd> : null}
                </Tooltip.Content>
              </Tooltip.Portal>
            </Tooltip.Root>
          );
        })}
      </div>

      {activePanel === 'shading' ? (
        <section className="caliper-popover" aria-label="Display settings">
          <h2 className="caliper-section-title">Shading</h2>
          <div className="caliper-seg" style={{ marginBottom: 10 }}>
            {([
              ['solid', 'Solid'],
              ['edges', 'Edges'],
              ['wireframe', 'Wire'],
              ['xray', 'X-Ray'],
              ['normals', 'Norm'],
            ] as Array<[ShadingMode, string]>).map(([mode, lbl]) => (
              <button
                key={mode}
                type="button"
                className="caliper-seg-btn"
                data-active={props.shading === mode ? 'true' : 'false'}
                onClick={() => props.onShadingChange(mode)}
              >
                {lbl}
              </button>
            ))}
          </div>

          {loaded?.hasSourceMaterials ? (
            <label className="caliper-check caliper-row" style={{ marginBottom: 6 }}>
              <span>Matte clay override</span>
              <input
                type="checkbox"
                checked={props.clayOverride}
                onChange={(ev) => props.onClayOverrideChange(ev.target.checked)}
              />
            </label>
          ) : null}

          <div style={{ paddingTop: 8, borderTop: '1px solid var(--border-default)', display: 'flex', flexDirection: 'column', gap: 4 }}>
            <label className="caliper-check caliper-row">
              <span>Bed grid</span>
              <input
                type="checkbox"
                checked={props.overlays.grid}
                onChange={(ev) => props.onOverlaysChange({ grid: ev.target.checked })}
              />
            </label>
            <label className="caliper-check caliper-row">
              <span>Axes</span>
              <input
                type="checkbox"
                checked={props.overlays.axes}
                onChange={(ev) => props.onOverlaysChange({ axes: ev.target.checked })}
              />
            </label>
            <label className="caliper-check caliper-row">
              <span>Bounding box</span>
              <input
                type="checkbox"
                checked={props.overlays.bbox}
                onChange={(ev) => props.onOverlaysChange({ bbox: ev.target.checked })}
              />
            </label>
            <label className="caliper-check caliper-row">
              <span>Overhangs</span>
              <input
                type="checkbox"
                checked={props.overlays.overhangs}
                onChange={(ev) => props.onOverlaysChange({ overhangs: ev.target.checked })}
              />
            </label>
            {props.overlays.overhangs ? (
              <div className="caliper-seg" style={{ marginBottom: 4 }}>
                {([45, 55] as const).map((deg) => (
                  <button
                    key={deg}
                    type="button"
                    className="caliper-seg-btn"
                    data-active={props.overlays.overhangAngleDeg === deg ? 'true' : 'false'}
                    onClick={() => props.onOverlaysChange({ overhangAngleDeg: deg })}
                  >
                    &gt; {deg}°
                  </button>
                ))}
              </div>
            ) : null}
          </div>

          {loaded?.furniture ? (
            <label className="caliper-check caliper-row" style={{ marginTop: 4 }}>
              <span>Edge banding</span>
              <input type="checkbox" checked={props.overlays.edgeBanding} onChange={(ev) => props.onOverlaysChange({ edgeBanding: ev.target.checked })} />
            </label>
          ) : null}

          <div style={{ paddingTop: 8, marginTop: 8, borderTop: '1px solid var(--border-default)', display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>Printer build plate</div>
            <select
              aria-label="Build plate preset"
              className="caliper-select"
              value={props.overlays.buildPlate}
              onChange={(ev) => props.onOverlaysChange({ buildPlate: ev.target.value as BuildPlatePreset })}
            >
              <option value="auto">Auto (from file)</option>
              <option value="off">Off</option>
              <option value="a1mini">Bambu A1 mini (180×180×180)</option>
              <option value="bambu256">Bambu A1 / P1 / X1 (256×256×256)</option>
              <option value="h2d">Bambu H2D (350×320×325)</option>
              <option value="prusa">Prusa MK4 / Core One (250×210×220)</option>
              <option value="voron300">Voron 300 (300×300×300)</option>
            </select>
            {props.overlays.buildPlate !== 'off' ? (
              <select
                aria-label="Build plate surface"
                className="caliper-select"
                value={props.overlays.buildPlateSurface}
                onChange={(ev) => props.onOverlaysChange({ buildPlateSurface: ev.target.value as BuildPlateSurface })}
              >
                <option value="auto">Surface: Auto</option>
                <option value="textured_pei">Textured PEI Plate</option>
                <option value="smooth_pei">Smooth PEI / High Temp</option>
                <option value="cool_plate">Cool / SuperTack Plate</option>
                <option value="engineering">Engineering Plate</option>
              </select>
            ) : null}
          </div>

          {(fmt === 'stl' || fmt === 'obj') ? (
            <div style={{ paddingTop: 8, marginTop: 8, borderTop: '1px solid var(--border-default)', display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div className="caliper-row">
                <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>Units</span>
                <div className="caliper-seg" style={{ width: 132 }}>
                  {(['mm', 'cm', 'in'] as ModelUnit[]).map((u) => (
                    <button
                      key={u}
                      type="button"
                      className="caliper-seg-btn"
                      data-active={props.unit === u ? 'true' : 'false'}
                      onClick={() => props.onUnitChange(u)}
                    >
                      {u}
                    </button>
                  ))}
                </div>
              </div>
              <div className="caliper-row">
                <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>Up axis</span>
                <div className="caliper-seg" style={{ width: 132 }}>
                  {([['z', 'Z-up'], ['y', 'Y-up']] as Array<[UpAxis, string]>).map(([a, lbl]) => (
                    <button
                      key={a}
                      type="button"
                      className="caliper-seg-btn"
                      data-active={props.upAxis === a ? 'true' : 'false'}
                      onClick={() => props.onUpAxisChange(a)}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          ) : null}

          {(fmt === 'step' || fmt === 'iges' || fmt === 'brep') ? (
            <div style={{ paddingTop: 8, marginTop: 8, borderTop: '1px solid var(--border-default)' }}>
              <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 6 }}>Tessellation</div>
              <div className="caliper-seg">
                {([['draft', 'Draft'], ['standard', 'Standard'], ['high', 'High']] as Array<[StepQuality, string]>).map(([q, lbl]) => (
                  <button
                    key={q}
                    type="button"
                    className="caliper-seg-btn"
                    data-active={props.stepQuality === q ? 'true' : 'false'}
                    onClick={() => props.onStepQualityChange(q)}
                  >
                    {lbl}
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          {fmt === 'ply' && loaded ? (
            <div style={{ paddingTop: 8, marginTop: 8, borderTop: '1px solid var(--border-default)', display: 'flex', flexDirection: 'column', gap: 6 }}>
              {!loaded.isPointCloud ? (
                <div className="caliper-seg">
                  <button type="button" className="caliper-seg-btn" data-active={!props.plyAsPoints ? 'true' : 'false'} onClick={() => props.onPlyOptionsChange(false, props.plyPointSize)}>Surface</button>
                  <button type="button" className="caliper-seg-btn" data-active={props.plyAsPoints ? 'true' : 'false'} onClick={() => props.onPlyOptionsChange(true, props.plyPointSize)}>Points</button>
                </div>
              ) : null}
              {(loaded.isPointCloud || props.plyAsPoints) ? (
                <div>
                  <div className="caliper-row">
                    <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>Point size</span>
                    <span className="tabular" style={{ fontSize: 12 }}>{props.plyPointSize} px</span>
                  </div>
                  <input
                    type="range"
                    aria-label="Point cloud point size"
                    className="caliper-range"
                    min={1}
                    max={8}
                    value={props.plyPointSize}
                    onChange={(ev) => props.onPlyOptionsChange(props.plyAsPoints, Number(ev.target.value))}
                  />
                </div>
              ) : null}
            </div>
          ) : null}

          {loaded && loaded.animations.length > 0 ? (
            <div style={{ paddingTop: 8, marginTop: 8, borderTop: '1px solid var(--border-default)', display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div className="caliper-row">
                <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>Animation</span>
                <button
                  type="button"
                  className="caliper-btn"
                  style={{ height: 24, fontSize: 12 }}
                  onClick={() => props.onAnimChange(!props.animPlaying)}
                >
                  {props.animPlaying ? 'Pause' : 'Play'}
                </button>
              </div>
              {loaded.animations.length > 1 ? (
                <select
                  aria-label="Animation clip"
                  className="caliper-select"
                  value={props.animClipIndex}
                  onChange={(ev) => props.onAnimChange(true, Number(ev.target.value))}
                >
                  {loaded.animations.map((clip, i) => (
                    <option key={clip.name || i} value={i}>{clip.name || `Clip ${i + 1}`}</option>
                  ))}
                </select>
              ) : null}
            </div>
          ) : null}
        </section>
      ) : null}

      {activePanel === 'section' ? (
        <section className="caliper-popover" aria-label="Clipping planes">
          <div className="caliper-row" style={{ marginBottom: 8 }}>
            <h2 className="caliper-section-title" style={{ margin: 0 }}>Clipping</h2>
            <button type="button" className="caliper-btn" style={{ height: 22, fontSize: 11, padding: '0 7px' }} onClick={props.onResetClipping}>
              Reset
            </button>
          </div>

          {([['x', 0], ['y', 1], ['z', 2]] as const).map(([axis, idx]) => {
            const cfg = props.clipping[axis];
            const lo = Math.floor(props.bounds.min[idx] - 1);
            const hi = Math.ceil(props.bounds.max[idx] + 1);
            const axisUpper = axis.toUpperCase();
            const updateAxis = (patch: Partial<typeof cfg>) => {
              props.onClippingChange({ ...props.clipping, [axis]: { ...cfg, ...patch } });
            };
            return (
              <div key={axis} style={{ marginBottom: 10 }}>
                <div className="caliper-row">
                  <label className="caliper-check">
                    <input
                      type="checkbox"
                      aria-label={`Clip ${axisUpper}`}
                      checked={cfg.enabled}
                      onChange={(ev) => updateAxis({ enabled: ev.target.checked })}
                    />
                    <span className="tabular">{axisUpper}</span>
                  </label>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                    <input
                      type="number"
                      aria-label={`Clip ${axisUpper} position in millimeters`}
                      className="caliper-num-input"
                      step={0.5}
                      value={Math.round(cfg.positionMm * 10) / 10}
                      disabled={!cfg.enabled}
                      onChange={(ev) => updateAxis({ positionMm: Number(ev.target.value) })}
                    />
                    <button
                      type="button"
                      aria-label={`Flip ${axisUpper} clipping plane`}
                      className="caliper-btn"
                      style={{ height: 24, fontSize: 11, padding: '0 6px' }}
                      disabled={!cfg.enabled}
                      onClick={() => updateAxis({ flipped: !cfg.flipped })}
                    >
                      Flip
                    </button>
                  </div>
                </div>
                <input
                  type="range"
                  aria-label={`Clip ${axisUpper} slider`}
                  className="caliper-range"
                  min={lo}
                  max={hi}
                  step={0.2}
                  disabled={!cfg.enabled}
                  value={cfg.positionMm}
                  onChange={(ev) => updateAxis({ positionMm: Number(ev.target.value) })}
                />
              </div>
            );
          })}

          <div style={{ paddingTop: 8, borderTop: '1px solid var(--border-default)' }}>
            <label className="caliper-check caliper-row" data-disabled={!solidCapAllowed ? 'true' : 'false'}>
              <span>Solid cap fill</span>
              <input
                type="checkbox"
                aria-label="Solid cap fill"
                disabled={!solidCapAllowed}
                checked={solidCapAllowed && props.clipping.solidCap}
                onChange={(ev) => props.onClippingChange({ ...props.clipping, solidCap: ev.target.checked })}
              />
            </label>
            {!solidCapAllowed && loaded ? (
              <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>
                Requires verified watertight solid in opaque shading.
              </div>
            ) : null}
          </div>
        </section>
      ) : null}

      {activePanel === 'measure' ? (
        <section className="caliper-popover" aria-label="Measure and geometry">
          <div className="caliper-seg" style={{ marginBottom: 10 }}>
            <button type="button" className="caliper-seg-btn" data-active={measureTab === 'measure' ? 'true' : 'false'} onClick={() => setMeasureTab('measure')}>Measure</button>
            <button type="button" className="caliper-seg-btn" data-active={measureTab === 'geometry' ? 'true' : 'false'} onClick={() => setMeasureTab('geometry')}>Geometry</button>
          </div>

          {measureTab === 'measure' ? (
            <div>
              <div className="caliper-seg" style={{ marginBottom: 10 }}>
                {([['off', 'Off'], ['distance', 'Dist'], ['angle', 'Angle'], ['diameter', 'Dia']] as const).map(([m, lbl]) => (
                  <button
                    key={m}
                    type="button"
                    className="caliper-seg-btn"
                    data-active={props.measureMode === m ? 'true' : 'false'}
                    onClick={() => props.onMeasureModeChange(m)}
                  >
                    {lbl}
                  </button>
                ))}
              </div>
              {props.measurements.length > 0 ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  {props.measurements.map((rec) => (
                    <div key={rec.id} className="caliper-row" style={{ padding: '4px 6px', borderRadius: 'var(--radius-item)', background: 'var(--surface-secondary)' }}>
                      <div style={{ display: 'flex', flexDirection: 'column' }}>
                        <span className="tabular" style={{ fontSize: 12, fontWeight: 500 }}>{rec.label}</span>
                        {rec.detail ? <span className="tabular" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>{rec.detail}</span> : null}
                      </div>
                      <button
                        type="button"
                        className="caliper-icon-btn"
                        style={{ width: 22, height: 22 }}
                        aria-label="Delete measurement"
                        onClick={() => props.onDeleteMeasurement(rec.id)}
                      >
                        <TrashIcon size={12} />
                      </button>
                    </div>
                  ))}
                  <button type="button" className="caliper-btn" style={{ marginTop: 4 }} onClick={props.onClearMeasurements}>
                    Clear all
                  </button>
                </div>
              ) : null}
            </div>
          ) : loaded ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div className="caliper-row" style={{ minHeight: 22 }}>
                <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>Size</span>
                <span className="tabular" style={{ fontSize: 12 }}>
                  {loaded.stats.dimensionsMm[0]} × {loaded.stats.dimensionsMm[1]} × {loaded.stats.dimensionsMm[2]} mm
                </span>
              </div>
              {validVol !== null ? (
                <div className="caliper-row" style={{ minHeight: 22 }}>
                  <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>Volume</span>
                  <span className="tabular" style={{ fontSize: 12 }}>{validVol.toFixed(2)} cm³</span>
                </div>
              ) : null}
              {loaded.stats.surfaceAreaCm2 !== null ? (
                <div className="caliper-row" style={{ minHeight: 22 }}>
                  <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>Surface</span>
                  <span className="tabular" style={{ fontSize: 12 }}>{loaded.stats.surfaceAreaCm2.toFixed(1)} cm²</span>
                </div>
              ) : null}
              <div className="caliper-row" style={{ minHeight: 22 }}>
                <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                  {loaded.isPointCloud ? 'Points' : 'Triangles'}
                </span>
                <span className="tabular" style={{ fontSize: 12 }}>
                  {(loaded.isPointCloud ? loaded.stats.vertices : loaded.stats.triangles).toLocaleString()}
                </span>
              </div>
              <div className="caliper-row" style={{ minHeight: 22 }}>
                <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>Manifold</span>
                <span
                  className="tabular"
                  style={{
                    fontSize: 12,
                    fontWeight: 500,
                    textAlign: 'right',
                    color: manifoldColor(loaded.stats.manifold.status, loaded.stats.manifold.invertedWinding),
                  }}
                >
                  {formatManifoldText(loaded.stats.manifold)}
                </span>
              </div>
              {(loaded.stats.manifold.openEdges ?? 0) > 0 ? (
                <label className="caliper-check caliper-row">
                  <span style={{ fontSize: 12 }}>Highlight open edges</span>
                  <input
                    type="checkbox"
                    checked={props.overlays.openEdges}
                    onChange={(ev) => props.onOverlaysChange({ openEdges: ev.target.checked })}
                  />
                </label>
              ) : null}
              {estMassG !== null ? (
                <div className="caliper-row" style={{ paddingTop: 6, borderTop: '1px solid var(--border-default)' }}>
                  <select
                    aria-label="Filament material density"
                    className="caliper-select"
                    style={{ width: 92 }}
                    value={materialName}
                    onChange={(ev) => setMaterialName(ev.target.value)}
                  >
                    {Object.keys(MATERIAL_DENSITIES).map((m) => (
                      <option key={m} value={m}>{m}</option>
                    ))}
                  </select>
                  <span className="tabular" style={{ fontSize: 12, fontWeight: 500 }}>{estMassG} g</span>
                </div>
              ) : null}
            </div>
          ) : null}
        </section>
      ) : null}

      {activePanel === 'camera' ? (
        <section className="caliper-popover" aria-label="Camera and file actions">
          <h2 className="caliper-section-title">Projection</h2>
          <div className="caliper-seg" style={{ marginBottom: 10 }}>
            <button type="button" className="caliper-seg-btn" data-active={props.projection === 'perspective' ? 'true' : 'false'} onClick={() => props.onProjectionChange('perspective')}>Perspective</button>
            <button type="button" className="caliper-seg-btn" data-active={props.projection === 'orthographic' ? 'true' : 'false'} onClick={() => props.onProjectionChange('orthographic')}>Orthographic</button>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 4, marginBottom: 10 }}>
            {([
              ['iso', 'Iso'], ['front', 'Front'], ['back', 'Back'],
              ['left', 'Left'], ['right', 'Right'], ['top', 'Top'],
              ['bottom', 'Bottom'],
            ] as Array<[CameraViewPreset, string]>).map(([preset, lbl]) => (
              <button key={preset} type="button" className="caliper-btn" style={{ fontSize: 12, height: 26 }} onClick={() => props.onSelectView(preset)}>
                {lbl}
              </button>
            ))}
            <button type="button" className="caliper-btn" style={{ fontSize: 12, height: 26 }} onClick={props.onFitView}>Fit</button>
            <button type="button" className="caliper-btn" style={{ fontSize: 12, height: 26 }} onClick={props.onResetView}>Reset</button>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingTop: 8, borderTop: '1px solid var(--border-default)', marginBottom: 10 }}>
            <div className="caliper-seg">
              <button type="button" className="caliper-seg-btn" data-active={props.navMode === 'turntable' ? 'true' : 'false'} onClick={() => props.onNavModeChange('turntable')}>Turntable</button>
              <button type="button" className="caliper-seg-btn" data-active={props.navMode === 'trackball' ? 'true' : 'false'} onClick={() => props.onNavModeChange('trackball')}>Trackball</button>
            </div>
            <div className="caliper-seg">
              <button type="button" className="caliper-seg-btn" data-active={props.trackpadPreset === 'classic' ? 'true' : 'false'} onClick={() => props.onTrackpadPresetChange('classic')}>Scroll: Zoom</button>
              <button type="button" className="caliper-seg-btn" data-active={props.trackpadPreset === 'bambu' ? 'true' : 'false'} onClick={() => props.onTrackpadPresetChange('bambu')}>Scroll: Orbit</button>
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, paddingTop: 8, borderTop: '1px solid var(--border-default)' }}>
            <button type="button" className="caliper-btn" disabled={!loaded} onClick={() => props.onExportPNG(false)}>Save PNG</button>
            <button type="button" className="caliper-btn" disabled={!loaded} onClick={() => props.onExportPNG(true)}>Save transparent PNG</button>
            <button type="button" className="caliper-btn" disabled={!loaded || props.recordingTurntable} onClick={props.onExportTurntable}>
              {props.recordingTurntable ? 'Recording…' : 'Save 360° turntable'}
            </button>
          </div>

          {hasDiskPath ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4, paddingTop: 8, marginTop: 8, borderTop: '1px solid var(--border-default)' }}>
              <button type="button" className="caliper-btn" onClick={props.onReloadActive}>
                <RefreshIcon size={13} />
                Reload from disk
              </button>
              {props.openWithSupported ? (
                <>
                  <button type="button" className="caliper-btn" onClick={() => props.onFileAction('reveal')}>
                    <FolderIcon size={13} />
                    Reveal in Finder
                  </button>
                  <button type="button" className="caliper-btn" onClick={() => props.onFileAction('open_default')}>
                    Open Default
                  </button>
                  {props.openWithApps.slice(0, 5).map((app) => (
                    <button
                      key={app.id}
                      type="button"
                      className="caliper-btn"
                      style={{ justifyContent: 'flex-start' }}
                      onClick={() => props.onFileAction('open_with', app.id)}
                    >
                      {app.iconUrl ? <img src={app.iconUrl} alt="" width={16} height={16} style={{ borderRadius: 3 }} /> : null}
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>Open in {app.name}</span>
                    </button>
                  ))}
                </>
              ) : null}
            </div>
          ) : null}
        </section>
      ) : null}
    </Tooltip.Provider>
  );
}
