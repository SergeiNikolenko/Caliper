import * as Tooltip from '@radix-ui/react-tooltip';
import { useState, type ReactNode } from 'react';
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
  CloseIcon,
  CubeIcon,
  ExternalLinkIcon,
  FolderIcon,
  ImageIcon,
  LayersIcon,
  RefreshIcon,
  RulerIcon,
  ScissorsIcon,
  TrashIcon,
} from './AtlasIcons';
import { CodexSelect, CodexSlider, CodexSwitchInline, CodexSwitchRow, type CodexSelectOption } from './CodexControls';

interface RightRailProps {
  showTools: boolean;
  leadingControl?: ReactNode;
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
  { id: 'shading', label: 'Display & overlays', Icon: CubeIcon },
  { id: 'section', label: 'Clipping planes', hotkey: 'C', Icon: ScissorsIcon },
  { id: 'measure', label: 'Measure & geometry', hotkey: 'M', Icon: RulerIcon },
  { id: 'camera', label: 'Camera & export', Icon: CameraIcon },
];

const BUILD_PLATE_OPTIONS: readonly CodexSelectOption<BuildPlatePreset>[] = [
  { value: 'auto', label: 'Auto (from file)' },
  { value: 'off', label: 'Off' },
  { value: 'a1mini', label: 'Bambu A1 mini (180×180)' },
  { value: 'bambu256', label: 'Bambu A1 / P1 / X1 (256×256)' },
  { value: 'h2d', label: 'Bambu H2D (350×320)' },
  { value: 'prusa', label: 'Prusa MK4 / Core One (250×210)' },
  { value: 'voron300', label: 'Voron 300 (300×300)' },
];

const BUILD_SURFACE_OPTIONS: readonly CodexSelectOption<BuildPlateSurface>[] = [
  { value: 'auto', label: 'Surface: Auto' },
  { value: 'textured_pei', label: 'Textured PEI Plate' },
  { value: 'smooth_pei', label: 'Smooth PEI / High Temp' },
  { value: 'cool_plate', label: 'Cool / SuperTack Plate' },
  { value: 'engineering', label: 'Engineering Plate' },
];

const MATERIAL_OPTIONS: readonly CodexSelectOption<string>[] = Object.keys(MATERIAL_DENSITIES).map((m) => ({ value: m, label: m }));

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
      <div className="caliper-top-right-bar">
        {props.leadingControl}
        {props.showTools ? (
          <div
            className="caliper-rail"
            role="toolbar"
            aria-orientation="vertical"
            aria-label="3D inspection tools"
            onKeyDown={(ev) => {
              const items = Array.from(ev.currentTarget.querySelectorAll('button'));
              const index = items.indexOf(ev.target as HTMLButtonElement);
              if (index < 0) return;
              const next = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: items.length - 1 }[ev.key];
              if (next === undefined) return;
              ev.preventDefault();
              items[(next + items.length) % items.length].focus();
            }}
          >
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
                      aria-expanded={active}
                      aria-keyshortcuts={item.hotkey}
                      onClick={() => props.onTogglePanel(item.id)}
                    >
                      <Icon size={16} />
                    </button>
                  </Tooltip.Trigger>
                  <Tooltip.Portal>
                    <Tooltip.Content className="caliper-tooltip" side="left" sideOffset={10}>
                      <span>{item.label}</span>
                      {item.hotkey ? <kbd className="caliper-kbd">{item.hotkey}</kbd> : null}
                    </Tooltip.Content>
                  </Tooltip.Portal>
                </Tooltip.Root>
              );
            })}
          </div>
        ) : null}
      </div>

      {props.showTools && activePanel === 'shading' ? (
        <section className="caliper-popover" aria-label="Display settings">
          <div className="caliper-row" style={{ marginBottom: 8 }}>
            <h2 className="caliper-section-title" style={{ margin: 0 }}>Display</h2>
            <button type="button" className="caliper-icon-btn caliper-panel-close" aria-label="Close Display" onClick={() => props.onTogglePanel('shading')}>
              <CloseIcon size={14} />
            </button>
          </div>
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
            <div style={{ marginBottom: 6 }}>
              <CodexSwitchRow
                label="Matte clay"
                checked={props.clayOverride}
                onChange={props.onClayOverrideChange}
              />
            </div>
          ) : null}

          <div className="caliper-switch-group" style={{ paddingTop: 6, borderTop: '1px solid var(--border-subtle)' }}>
            <CodexSwitchRow label="Bed grid" checked={props.overlays.grid} onChange={(v) => props.onOverlaysChange({ grid: v })} />
            <CodexSwitchRow label="Axes" checked={props.overlays.axes} onChange={(v) => props.onOverlaysChange({ axes: v })} />
            <CodexSwitchRow label="Bounding box" checked={props.overlays.bbox} onChange={(v) => props.onOverlaysChange({ bbox: v })} />
            <CodexSwitchRow label="Overhangs" checked={props.overlays.overhangs} onChange={(v) => props.onOverlaysChange({ overhangs: v })} />
            {props.overlays.overhangs ? (
              <div className="caliper-seg" style={{ margin: '4px 0' }}>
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
            {loaded?.furniture ? (
              <CodexSwitchRow label="Edge banding" checked={props.overlays.edgeBanding} onChange={(v) => props.onOverlaysChange({ edgeBanding: v })} />
            ) : null}
          </div>

          <div style={{ paddingTop: 8, marginTop: 8, borderTop: '1px solid var(--border-subtle)', display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div className="caliper-subheading" style={{ margin: 0 }}>Build plate</div>
            <CodexSelect
              ariaLabel="Build plate preset"
              value={props.overlays.buildPlate}
              options={BUILD_PLATE_OPTIONS}
              onChange={(val) => props.onOverlaysChange({ buildPlate: val })}
            />
            {props.overlays.buildPlate !== 'off' ? (
              <CodexSelect
                ariaLabel="Build plate surface"
                value={props.overlays.buildPlateSurface}
                options={BUILD_SURFACE_OPTIONS}
                onChange={(val) => props.onOverlaysChange({ buildPlateSurface: val })}
              />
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
                  <CodexSlider
                    ariaLabel="Point cloud point size"
                    min={1}
                    max={8}
                    value={props.plyPointSize}
                    onChange={(sz) => props.onPlyOptionsChange(props.plyAsPoints, sz)}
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
                <CodexSelect
                  ariaLabel="Animation clip"
                  value={String(props.animClipIndex)}
                  options={loaded.animations.map((clip, i) => ({ value: String(i), label: clip.name || `Clip ${i + 1}` }))}
                  onChange={(val) => props.onAnimChange(true, Number(val))}
                />
              ) : null}
            </div>
          ) : null}
        </section>
      ) : null}

      {props.showTools && activePanel === 'section' ? (
        <section className="caliper-popover" aria-label="Clipping planes">
          <div className="caliper-row" style={{ marginBottom: 8 }}>
            <h2 className="caliper-section-title" style={{ margin: 0 }}>Clipping</h2>
            <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
              {(props.clipping.x.enabled || props.clipping.y.enabled || props.clipping.z.enabled) ? (
                <button type="button" className="caliper-ghost-link" onClick={props.onResetClipping}>
                  Reset
                </button>
              ) : null}
              <button type="button" className="caliper-icon-btn caliper-panel-close" aria-label="Close Clipping" onClick={() => props.onTogglePanel('section')}>
                <CloseIcon size={14} />
              </button>
            </div>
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
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                    <CodexSwitchInline
                      ariaLabel={`Clip ${axisUpper}`}
                      checked={cfg.enabled}
                      onChange={(v) => updateAxis({ enabled: v })}
                    />
                    <span className="tabular" style={{ fontSize: 13, color: cfg.enabled ? 'var(--text-primary)' : 'var(--text-secondary)' }}>{axisUpper}</span>
                  </div>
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
                      className="caliper-soft-btn"
                      style={{ height: 24, fontSize: 11, padding: '0 7px' }}
                      disabled={!cfg.enabled}
                      onClick={() => updateAxis({ flipped: !cfg.flipped })}
                    >
                      Flip
                    </button>
                  </div>
                </div>
                <CodexSlider
                  ariaLabel={`Clip ${axisUpper} slider`}
                  min={lo}
                  max={hi}
                  step={0.2}
                  disabled={!cfg.enabled}
                  value={cfg.positionMm}
                  onChange={(val) => updateAxis({ positionMm: val })}
                />
              </div>
            );
          })}

          <div style={{ paddingTop: 6, borderTop: '1px solid var(--border-subtle)' }}>
            <CodexSwitchRow
              label="Solid cap fill"
              disabled={!solidCapAllowed}
              checked={solidCapAllowed && props.clipping.solidCap}
              onChange={(v) => props.onClippingChange({ ...props.clipping, solidCap: v })}
            />
          </div>
        </section>
      ) : null}

      {props.showTools && activePanel === 'measure' ? (
        <section className="caliper-popover" aria-label="Measure and geometry">
          <div className="caliper-row" style={{ marginBottom: 8 }}>
            <h2 className="caliper-section-title" style={{ margin: 0 }}>Measure &amp; Geometry</h2>
            <button type="button" className="caliper-icon-btn caliper-panel-close" aria-label="Close Measure" onClick={() => props.onTogglePanel('measure')}>
              <CloseIcon size={14} />
            </button>
          </div>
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
                <CodexSwitchRow
                  label="Highlight open edges"
                  checked={props.overlays.openEdges}
                  onChange={(v) => props.onOverlaysChange({ openEdges: v })}
                />
              ) : null}
              {estMassG !== null ? (
                <div className="caliper-row" style={{ paddingTop: 6, borderTop: '1px solid var(--border-subtle)' }}>
                  <CodexSelect
                    ariaLabel="Filament material density"
                    style={{ width: 100 }}
                    value={materialName}
                    options={MATERIAL_OPTIONS}
                    onChange={setMaterialName}
                  />
                  <span className="tabular" style={{ fontSize: 12, fontWeight: 500 }}>{estMassG} g</span>
                </div>
              ) : null}
            </div>
          ) : null}
        </section>
      ) : null}

      {props.showTools && activePanel === 'camera' ? (
        <section className="caliper-popover" aria-label="Camera and file actions">
          <div className="caliper-row" style={{ marginBottom: 8 }}>
            <h2 className="caliper-section-title" style={{ margin: 0 }}>Camera</h2>
            <button type="button" className="caliper-icon-btn caliper-panel-close" aria-label="Close Camera" onClick={() => props.onTogglePanel('camera')}>
              <CloseIcon size={14} />
            </button>
          </div>
          <div className="caliper-seg" style={{ marginBottom: 10 }}>
            <button type="button" className="caliper-seg-btn" data-active={props.projection === 'perspective' ? 'true' : 'false'} onClick={() => props.onProjectionChange('perspective')}>Perspective</button>
            <button type="button" className="caliper-seg-btn" data-active={props.projection === 'orthographic' ? 'true' : 'false'} onClick={() => props.onProjectionChange('orthographic')}>Orthographic</button>
          </div>

          <div className="caliper-view-grid">
            {([
              ['iso', 'Iso'], ['front', 'Front'], ['back', 'Back'],
              ['left', 'Left'], ['right', 'Right'], ['top', 'Top'],
              ['bottom', 'Bottom'],
            ] as Array<[CameraViewPreset, string]>).map(([preset, lbl]) => (
              <button key={preset} type="button" className="caliper-view-chip" onClick={() => props.onSelectView(preset)}>
                {lbl}
              </button>
            ))}
            <button type="button" className="caliper-view-chip" onClick={props.onFitView}>Fit</button>
            <button type="button" className="caliper-view-chip" onClick={props.onResetView}>Reset</button>
          </div>

          <div className="caliper-action-list">
            <button type="button" className="caliper-action-row" disabled={!loaded} onClick={() => props.onExportPNG(false)}>
              <ImageIcon size={15} />
              <span>Save PNG</span>
            </button>
            <button type="button" className="caliper-action-row" disabled={!loaded} onClick={() => props.onExportPNG(true)}>
              <ImageIcon size={15} />
              <span>Save transparent PNG</span>
            </button>
            <button type="button" className="caliper-action-row" disabled={!loaded || props.recordingTurntable} onClick={props.onExportTurntable}>
              <CameraIcon size={15} />
              <span>{props.recordingTurntable ? 'Recording…' : 'Save 360° turntable'}</span>
            </button>
          </div>

          {hasDiskPath ? (
            <div className="caliper-action-list">
              <button type="button" className="caliper-action-row" onClick={props.onReloadActive}>
                <RefreshIcon size={15} />
                <span>Reload from disk</span>
              </button>
              {props.openWithSupported ? (
                <>
                  <button type="button" className="caliper-action-row" onClick={() => props.onFileAction('reveal')}>
                    <FolderIcon size={15} />
                    <span>Reveal in Finder</span>
                  </button>
                  <button type="button" className="caliper-action-row" onClick={() => props.onFileAction('open_default')}>
                    <ExternalLinkIcon size={15} />
                    <span>Open Default</span>
                  </button>
                  {props.openWithApps.slice(0, 5).map((app) => (
                    <button
                      key={app.id}
                      type="button"
                      className="caliper-action-row"
                      onClick={() => props.onFileAction('open_with', app.id)}
                    >
                      {app.iconUrl ? <img src={app.iconUrl} alt="" width={15} height={15} style={{ borderRadius: 3 }} /> : <ExternalLinkIcon size={15} />}
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>Open in {app.name}</span>
                    </button>
                  ))}
                </>
              ) : null}
            </div>
          ) : null}

          <details className="caliper-disclosure" style={{ marginTop: 6 }}>
            <summary>Navigation</summary>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div className="caliper-seg">
                <button type="button" className="caliper-seg-btn" data-active={props.navMode === 'turntable' ? 'true' : 'false'} onClick={() => props.onNavModeChange('turntable')}>Turntable</button>
                <button type="button" className="caliper-seg-btn" data-active={props.navMode === 'trackball' ? 'true' : 'false'} onClick={() => props.onNavModeChange('trackball')}>Trackball</button>
              </div>
              <div className="caliper-seg">
                <button type="button" className="caliper-seg-btn" data-active={props.trackpadPreset === 'classic' ? 'true' : 'false'} onClick={() => props.onTrackpadPresetChange('classic')}>Scroll: Zoom</button>
                <button type="button" className="caliper-seg-btn" data-active={props.trackpadPreset === 'bambu' ? 'true' : 'false'} onClick={() => props.onTrackpadPresetChange('bambu')}>Scroll: Orbit</button>
              </div>
            </div>
          </details>
        </section>
      ) : null}
    </Tooltip.Provider>
  );
}
