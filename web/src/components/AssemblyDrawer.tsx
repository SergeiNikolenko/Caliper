import { useMemo, useState } from 'react';
import { formatDuration } from '../engine/geometryMath';
import type { BuildPlateFitInfo } from '../engine/ViewportEngine';
import type {
  CompareMode,
  DocumentDescriptor,
  GcodeColorMode,
  GcodeToolpathData,
  LoadedModel,
  PlateSummary,
  PrintMetadata,
  ViewMode,
} from '../types';
import { CloseIcon, EyeIcon, EyeOffIcon } from './AtlasIcons';

interface AssemblyDrawerProps {
  loaded: LoadedModel;
  activeDoc: DocumentDescriptor | null;
  tabs: DocumentDescriptor[];
  selectedPartId: string | null;
  onSelectPart: (id: string | null) => void;
  onTogglePartVisible: (id: string) => void;
  onIsolatePart: (id: string | null) => void;
  activePlateId: number | null;
  onSelectPlate: (id: number | null) => void;
  explodeAmount: number;
  onExplodeChange: (v: number) => void;
  compareMode: CompareMode;
  compareTabId: string | null;
  onCompareChange: (mode: CompareMode, tabId: string | null) => void;
  buildPlateFit: BuildPlateFitInfo | null;
  viewMode: ViewMode;
  onViewModeChange: (mode: ViewMode) => void;
  gcodeLoading: boolean;
  gcodeData: GcodeToolpathData | null;
  gcodeLayer: number;
  onGcodeLayerChange: (layer: number) => void;
  gcodeSingleLayer: boolean;
  onGcodeSingleLayerChange: (v: boolean) => void;
  gcodeShowTravel: boolean;
  onGcodeShowTravelChange: (v: boolean) => void;
  gcodeColorMode: GcodeColorMode;
  onGcodeColorModeChange: (m: GcodeColorMode) => void;
  gcodePlaying: boolean;
  onGcodePlayingChange: (v: boolean) => void;
  edgeBandingOverlay: boolean;
  onEdgeBandingOverlayChange: (v: boolean) => void;
  onExportCutlistCSV: () => void;
  onClose: () => void;
}

function resolvePrintSpecs(loaded: LoadedModel, activePlateId: number | null, gcodeData: GcodeToolpathData | null): PrintMetadata | null {
  if (loaded.print) return loaded.print;
  const mf = loaded.threeMf;
  if (!mf) return gcodeData?.print ?? null;
  const plates = mf.plates || [];
  const selected: PlateSummary | undefined = activePlateId !== null
    ? plates.find((p) => p.id === activePlateId)
    : (plates.length === 1 ? plates[0] : undefined);
  return {
    slicer: mf.application,
    printerModel: selected?.printerModel || mf.printerModel,
    printerModelId: selected?.printerModelId || mf.printerModelId,
    bedType: selected?.bedType || mf.bedType,
    bedSizeMm: selected?.bedSizeMm || mf.bedSizeMm,
    nozzleDiameterMm: selected?.nozzleDiameterMm || mf.nozzleDiameterMm,
    nozzleTempC: mf.nozzleTempC,
    nozzleTempInitialC: mf.nozzleTempInitialC,
    bedTempC: mf.bedTempC,
    bedTempInitialC: mf.bedTempInitialC,
    estimatedTimeSec: selected?.estimatedTimeSec || mf.estimatedTimeSec,
    estimatedWeightG: selected?.estimatedWeightG || mf.estimatedWeightG,
    totalFilamentMeters: selected?.totalFilamentMeters || mf.totalFilamentMeters,
    totalFilamentCm3: selected?.totalFilamentCm3 || mf.totalFilamentCm3,
    estimatedCost: mf.estimatedCost,
    layerCount: selected?.layerCount || mf.layerCount || gcodeData?.layers.length,
    layerHeightMm: selected?.layerHeightMm || mf.layerHeightMm,
    firstLayerHeightMm: mf.firstLayerHeightMm,
    infillDensity: mf.infillDensity,
    infillPattern: mf.infillPattern,
    wallLoops: mf.wallLoops,
    topShellLayers: mf.topShellLayers,
    bottomShellLayers: mf.bottomShellLayers,
    supportEnabled: selected?.supportUsed ?? mf.supportEnabled,
    supportType: mf.supportType,
    brimType: mf.brimType,
    brimWidthMm: mf.brimWidthMm,
    filaments: (selected?.filaments && selected.filaments.length > 0) ? selected.filaments : mf.filaments,
    features: gcodeData?.print.features,
    truncated: gcodeData?.truncated || gcodeData?.print.truncated,
    truncatedExtrude: gcodeData?.truncatedExtrude || gcodeData?.print.truncatedExtrude,
    truncatedTravel: gcodeData?.truncatedTravel || gcodeData?.print.truncatedTravel,
    truncatedReason: gcodeData?.truncatedReason || gcodeData?.print.truncatedReason,
    parsedLayerCount: gcodeData?.layers.length || gcodeData?.print.parsedLayerCount,
  };
}

export function AssemblyDrawer(props: AssemblyDrawerProps) {
  const { loaded, activeDoc, tabs, activePlateId, gcodeData } = props;
  const [furnitureTab, setFurnitureTab] = useState<'parts' | 'bom'>('parts');
  const otherTabs = tabs.filter((t) => t.id !== activeDoc?.id);
  const printSpecs = useMemo(() => resolvePrintSpecs(loaded, activePlateId, gcodeData), [loaded, activePlateId, gcodeData]);
  const canViewLayers = Boolean(loaded.gcodeData || (loaded.embeddedGcodeEntries && loaded.embeddedGcodeEntries.length > 0));
  const isGcodeOnly = loaded.format === 'gcode';
  const visibleParts = activePlateId === null
    ? loaded.parts
    : loaded.parts.filter((p) => (p.plateId ?? 1) === activePlateId);

  const groupedFurniture = useMemo(() => {
    if (!loaded.furniture) return null;
    const groups = new Map<string, typeof visibleParts>();
    for (const p of visibleParts) {
      const key = p.block || 'Panels';
      const arr = groups.get(key) || [];
      arr.push(p);
      groups.set(key, arr);
    }
    return Array.from(groups.entries());
  }, [loaded.furniture, visibleParts]);

  const totalLayers = gcodeData?.layers.length || printSpecs?.layerCount || 0;
  const curLayerInfo = gcodeData?.layers[Math.max(0, Math.min((gcodeData.layers.length || 1) - 1, props.gcodeLayer - 1))];
  const title = loaded.furniture ? 'Furniture & BOM' : (printSpecs ? 'Print & Assembly' : 'Assembly');

  return (
    <aside className="caliper-drawer-docked" aria-label={title}>
      <div className="caliper-row" style={{ marginBottom: 8 }}>
        <span className="caliper-section-title" style={{ margin: 0 }}>{title}</span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          {loaded.parts.some((p) => !p.visible) ? (
            <button type="button" className="caliper-btn" style={{ height: 22, fontSize: 11, padding: '0 7px' }} onClick={() => props.onIsolatePart(null)}>
              Show all
            </button>
          ) : null}
          <button type="button" className="caliper-icon-btn" style={{ width: 22, height: 22 }} aria-label="Close assembly panel" onClick={props.onClose}>
            <CloseIcon size={12} />
          </button>
        </div>
      </div>

      {canViewLayers && !isGcodeOnly ? (
        <div className="caliper-seg" style={{ marginBottom: 10 }}>
          <button type="button" className="caliper-seg-btn" data-active={props.viewMode === 'model' ? 'true' : 'false'} onClick={() => props.onViewModeChange('model')}>
            3D Model
          </button>
          <button type="button" className="caliper-seg-btn" data-active={props.viewMode === 'layers' ? 'true' : 'false'} onClick={() => props.onViewModeChange('layers')}>
            {props.gcodeLoading ? 'Loading…' : 'Layers (G-code)'}
          </button>
        </div>
      ) : null}

      {props.viewMode === 'layers' && gcodeData && totalLayers > 0 ? (
        <div className="caliper-card" style={{ marginBottom: 10, display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div className="caliper-row" style={{ minHeight: 20 }}>
            <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>Layer</span>
            <span className="tabular" style={{ fontSize: 12, fontWeight: 'var(--caliper-weight-medium)' }}>
              {props.gcodeLayer} / {totalLayers}{gcodeData.truncated && gcodeData.print.layerCount && gcodeData.print.layerCount > totalLayers ? ` (of ${gcodeData.print.layerCount})` : ''}{curLayerInfo ? ` · Z ${curLayerInfo.zMm.toFixed(2)} mm` : ''}
            </span>
          </div>
          {gcodeData.truncated ? (
            <div
              role="status"
              style={{
                padding: '5px 8px',
                borderRadius: 'var(--radius-item)',
                background: 'var(--status-error-bg)',
                color: 'var(--status-error)',
                border: '1px solid var(--border-subtle)',
                fontSize: 11,
                lineHeight: 1.35,
              }}
            >
              {gcodeData.truncatedReason === 'exceeds_travel_segment_limit'
                ? 'Preview truncated: travel move limit reached.'
                : `Preview truncated: showing ${gcodeData.layers.length} of ${Math.max(gcodeData.print.layerCount || gcodeData.layers.length, gcodeData.layers.length)} layers.`}
            </div>
          ) : null}
          <input
            type="range"
            aria-label="Print layer"
            className="caliper-range"
            min={1}
            max={totalLayers}
            value={Math.min(props.gcodeLayer, totalLayers)}
            onChange={(ev) => props.onGcodeLayerChange(Number(ev.target.value))}
          />
          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            <button type="button" className="caliper-btn" style={{ height: 24, fontSize: 12, padding: '0 8px' }} onClick={() => props.onGcodeLayerChange(Math.max(1, props.gcodeLayer - 1))}>−</button>
            <button type="button" className="caliper-btn" style={{ height: 24, fontSize: 12, padding: '0 8px' }} onClick={() => props.onGcodeLayerChange(Math.min(totalLayers, props.gcodeLayer + 1))}>+</button>
            <button type="button" className="caliper-btn" style={{ height: 24, fontSize: 12, flex: 1 }} onClick={() => props.onGcodePlayingChange(!props.gcodePlaying)}>
              {props.gcodePlaying ? 'Pause' : 'Play layers'}
            </button>
          </div>
          <div className="caliper-seg">
            <button type="button" className="caliper-seg-btn" data-active={props.gcodeColorMode === 'feature' ? 'true' : 'false'} onClick={() => props.onGcodeColorModeChange('feature')}>Line type</button>
            <button type="button" className="caliper-seg-btn" data-active={props.gcodeColorMode === 'filament' ? 'true' : 'false'} onClick={() => props.onGcodeColorModeChange('filament')}>Filament</button>
          </div>
          <label className="caliper-check caliper-row" style={{ minHeight: 22 }}>
            <span style={{ fontSize: 12 }}>Current layer only</span>
            <input type="checkbox" checked={props.gcodeSingleLayer} onChange={(ev) => props.onGcodeSingleLayerChange(ev.target.checked)} />
          </label>
          <label className="caliper-check caliper-row" style={{ minHeight: 22 }}>
            <span style={{ fontSize: 12 }}>Travel moves</span>
            <input type="checkbox" checked={props.gcodeShowTravel} onChange={(ev) => props.onGcodeShowTravelChange(ev.target.checked)} />
          </label>
          {props.gcodeColorMode === 'feature' && gcodeData.print.features && gcodeData.print.features.length > 0 ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 3, paddingTop: 6, borderTop: '1px solid var(--border-subtle)' }}>
              {gcodeData.print.features.slice(0, 8).map((feat) => (
                <div key={feat.name} className="caliper-kv" style={{ minHeight: 18 }}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    <span style={{ width: 8, height: 8, borderRadius: 2, background: feat.color, flexShrink: 0 }} />
                    {feat.name}
                  </span>
                  <span className="tabular" style={{ color: 'var(--text-secondary)', fontSize: 11 }}>{(feat.extrusionMm / 1000).toFixed(2)} m</span>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {loaded.furniture ? (
        <div className="caliper-seg" style={{ marginBottom: 10 }}>
          <button type="button" className="caliper-seg-btn" data-active={furnitureTab === 'parts' ? 'true' : 'false'} onClick={() => setFurnitureTab('parts')}>
            Panels ({loaded.furniture.panelCount})
          </button>
          <button type="button" className="caliper-seg-btn" data-active={furnitureTab === 'bom' ? 'true' : 'false'} onClick={() => setFurnitureTab('bom')}>
            Materials & BOM
          </button>
        </div>
      ) : null}

      {loaded.furniture && furnitureTab === 'bom' ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 10 }}>
          <div className="caliper-card" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            {loaded.furniture.projectName ? (
              <div className="caliper-kv"><span className="caliper-kv-label">Project</span><span className="caliper-kv-val">{loaded.furniture.projectName}</span></div>
            ) : null}
            <div className="caliper-kv"><span className="caliper-kv-label">Panels</span><span className="caliper-kv-val tabular">{loaded.furniture.panelCount} pcs</span></div>
            <div className="caliper-kv"><span className="caliper-kv-label">Sheet area</span><span className="caliper-kv-val tabular">{loaded.furniture.totalAreaM2.toFixed(2)} m²</span></div>
            {loaded.furniture.estimatedSheets ? (
              <div className="caliper-kv"><span className="caliper-kv-label">Est. sheets ({loaded.furniture.sheetFormatMm})</span><span className="caliper-kv-val tabular">{loaded.furniture.estimatedSheets.toFixed(2)}</span></div>
            ) : null}
            {loaded.furniture.totalEdgeBandingM ? (
              <div className="caliper-kv"><span className="caliper-kv-label">Edge banding</span><span className="caliper-kv-val tabular">{loaded.furniture.totalEdgeBandingM.toFixed(1)} m</span></div>
            ) : null}
            {loaded.furniture.companionCutlist ? (
              <div className="caliper-kv"><span className="caliper-kv-label">Cutlist</span><span className="caliper-kv-val">{loaded.furniture.companionCutlist}</span></div>
            ) : null}
          </div>

          {loaded.materials && loaded.materials.length > 0 ? (
            <div>
              <div className="caliper-subheading">Sheet materials</div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                {loaded.materials.map((m) => (
                  <div key={`${m.name}-${m.thicknessMm}`} className="caliper-card" style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <span style={{ width: 10, height: 10, borderRadius: 3, background: m.color || '#ccc', border: '1px solid var(--border-strong)', flexShrink: 0 }} />
                      <span style={{ fontSize: 12, color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{m.name}</span>
                    </div>
                    <div className="tabular" style={{ fontSize: 11, color: 'var(--text-secondary)', paddingLeft: 16 }}>
                      {m.thicknessMm ? `${m.thicknessMm} mm · ` : ''}{m.partCount || 0} pcs{m.areaM2 ? ` · ${m.areaM2.toFixed(2)} m²` : ''}{m.textured ? ' · Woodgrain' : ''}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {loaded.furniture.edgeBandings && loaded.furniture.edgeBandings.length > 0 ? (
            <div>
              <div className="caliper-subheading">Edge banding</div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                {loaded.furniture.edgeBandings.map((eb) => (
                  <div key={eb.spec} className="caliper-card">
                    <div style={{ fontSize: 12, color: 'var(--text-primary)' }}>{eb.spec}</div>
                    <div className="tabular" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                      {eb.totalMeters.toFixed(1)} m · {eb.panelCount} panels
                    </div>
                  </div>
                ))}
              </div>
              <label className="caliper-check caliper-row" style={{ marginTop: 6 }}>
                <span style={{ fontSize: 12 }}>Highlight edge banding</span>
                <input type="checkbox" checked={props.edgeBandingOverlay} onChange={(ev) => props.onEdgeBandingOverlayChange(ev.target.checked)} />
              </label>
            </div>
          ) : null}

          {loaded.furniture.hardware && loaded.furniture.hardware.length > 0 ? (
            <div>
              <div className="caliper-subheading">Hardware</div>
              <div className="caliper-card" style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                {loaded.furniture.hardware.map((hw) => (
                  <div key={hw.name} className="caliper-kv">
                    <span style={{ color: 'var(--text-primary)' }}>{hw.name}</span>
                    <span className="tabular" style={{ color: 'var(--text-secondary)' }}>×{hw.count}</span>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          <button type="button" className="caliper-btn" onClick={props.onExportCutlistCSV}>
            Export cutlist CSV
          </button>
        </div>
      ) : null}

      {loaded.threeMf?.plates && loaded.threeMf.plates.length > 0 ? (
        <div style={{ marginBottom: 10 }}>
          <div className="caliper-seg">
            {loaded.threeMf.plates.length > 1 ? (
              <button type="button" className="caliper-seg-btn" data-active={activePlateId === null ? 'true' : 'false'} onClick={() => props.onSelectPlate(null)}>All</button>
            ) : null}
            {loaded.threeMf.plates.map((plate) => (
              <button key={plate.id} type="button" className="caliper-seg-btn" data-active={(activePlateId === plate.id || (loaded.threeMf!.plates!.length === 1 && activePlateId === null)) ? 'true' : 'false'} onClick={() => props.onSelectPlate(plate.id)}>
                {plate.name}
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {(!loaded.furniture || furnitureTab === 'parts') && !isGcodeOnly ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, marginBottom: 10 }}>
          {groupedFurniture ? groupedFurniture.map(([blockName, blockParts]) => (
            <div key={blockName} style={{ marginBottom: 6 }}>
              <div style={{ fontSize: 11, color: 'var(--text-secondary)', padding: '2px 6px', fontWeight: 'var(--caliper-weight-medium)' }}>
                {blockName} ({blockParts.length})
              </div>
              {blockParts.map((part) => {
                const selected = props.selectedPartId === part.id;
                return (
                  <div key={part.id} className="caliper-row" style={{ padding: '3px 6px', borderRadius: 'var(--radius-item)', background: selected ? 'var(--active-bg)' : 'transparent' }}>
                    <button
                      type="button"
                      onClick={() => props.onSelectPart(selected ? null : part.id)}
                      onDoubleClick={() => props.onIsolatePart(part.id)}
                      style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', border: 0, background: 'transparent', color: part.visible ? 'var(--text-primary)' : 'var(--text-tertiary)', fontSize: 12, textAlign: 'left', cursor: 'pointer', padding: 0 }}
                      title={`${part.name}${part.material ? ' · ' + part.material : ''}${part.edgeBanding ? ' · ' + part.edgeBanding : ''}`}
                    >
                      <span style={{ display: 'flex', alignItems: 'center', gap: 6, width: '100%' }}>
                        {part.color ? <span style={{ width: 9, height: 9, borderRadius: 2, background: part.color, border: '1px solid var(--border-strong)', flexShrink: 0 }} /> : null}
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{part.name}</span>
                      </span>
                      <span className="tabular" style={{ fontSize: 11, color: 'var(--text-secondary)', paddingLeft: part.color ? 15 : 0 }}>
                        {part.dimensionsMm[0]}×{part.dimensionsMm[1]}×{part.dimensionsMm[2]} mm
                      </span>
                    </button>
                    <button type="button" className="caliper-icon-btn" style={{ width: 22, height: 22 }} aria-label={part.visible ? `Hide ${part.name}` : `Show ${part.name}`} onClick={() => props.onTogglePartVisible(part.id)}>
                      {part.visible ? <EyeIcon size={13} /> : <EyeOffIcon size={13} />}
                    </button>
                  </div>
                );
              })}
            </div>
          )) : visibleParts.map((part) => {
            const selected = props.selectedPartId === part.id;
            return (
              <div key={part.id} className="caliper-row" style={{ padding: '3px 6px', borderRadius: 'var(--radius-item)', background: selected ? 'var(--active-bg)' : 'transparent' }}>
                <button
                  type="button"
                  onClick={() => props.onSelectPart(selected ? null : part.id)}
                  onDoubleClick={() => props.onIsolatePart(part.id)}
                  style={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 6, border: 0, background: 'transparent', color: part.visible ? 'var(--text-primary)' : 'var(--text-tertiary)', fontSize: 12, textAlign: 'left', cursor: 'pointer', padding: 0 }}
                  title="Click to select, double-click to isolate"
                >
                  {part.color ? <span style={{ width: 9, height: 9, borderRadius: 99, background: part.color, border: '1px solid var(--border-strong)', flexShrink: 0 }} /> : null}
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{part.name}</span>
                </button>
                <button type="button" className="caliper-icon-btn" style={{ width: 22, height: 22 }} aria-label={part.visible ? `Hide ${part.name}` : `Show ${part.name}`} onClick={() => props.onTogglePartVisible(part.id)}>
                  {part.visible ? <EyeIcon size={13} /> : <EyeOffIcon size={13} />}
                </button>
              </div>
            );
          })}
        </div>
      ) : null}

      {loaded.parts.length > 1 && (!loaded.furniture || furnitureTab === 'parts') ? (
        <div style={{ paddingTop: 8, borderTop: '1px solid var(--border-default)', marginBottom: 10 }}>
          <div className="caliper-row">
            <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>Explode</span>
            <span className="tabular" style={{ fontSize: 12 }}>{Math.round(props.explodeAmount * 100)}%</span>
          </div>
          <input type="range" aria-label="Explode assembly amount" className="caliper-range" min={0} max={100} value={Math.round(props.explodeAmount * 100)} onChange={(ev) => props.onExplodeChange(Number(ev.target.value) / 100)} />
        </div>
      ) : null}

      {otherTabs.length > 0 ? (
        <div style={{ paddingTop: 8, borderTop: '1px solid var(--border-default)', marginBottom: 10 }}>
          <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 6 }}>Compare</div>
          <div className="caliper-seg" style={{ marginBottom: 6 }}>
            {([['off', 'Off'], ['overlay', 'Overlay'], ['side-by-side', 'Split']] as const).map(([val, lbl]) => (
              <button key={val} type="button" className="caliper-seg-btn" data-active={props.compareMode === val ? 'true' : 'false'} onClick={() => props.onCompareChange(val, props.compareTabId || otherTabs[0].id)}>
                {lbl}
              </button>
            ))}
          </div>
          {props.compareMode !== 'off' ? (
            <select aria-label="Comparison model" className="caliper-select" value={props.compareTabId || otherTabs[0].id} onChange={(ev) => props.onCompareChange(props.compareMode, ev.target.value)}>
              {otherTabs.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
            </select>
          ) : null}
        </div>
      ) : null}

      {printSpecs || props.buildPlateFit ? (
        <div style={{ paddingTop: 8, borderTop: '1px solid var(--border-default)', display: 'flex', flexDirection: 'column', gap: 5 }}>
          <div className="caliper-subheading" style={{ margin: 0 }}>Print settings & filament</div>
          {printSpecs?.printerModel || props.buildPlateFit?.plateLabel ? (
            <div className="caliper-kv"><span className="caliper-kv-label">Printer</span><span className="caliper-kv-val">{printSpecs?.printerModel || props.buildPlateFit?.plateLabel}</span></div>
          ) : null}
          {printSpecs?.bedType || props.buildPlateFit ? (
            <div className="caliper-kv">
              <span className="caliper-kv-label">Build plate</span>
              <span className="caliper-kv-val" style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                <span>{printSpecs?.bedType || props.buildPlateFit?.surfaceLabel}</span>
                {props.buildPlateFit ? (
                  <span className="caliper-badge" data-tone={props.buildPlateFit.fits ? 'success' : 'warning'}>
                    {props.buildPlateFit.fits ? 'Fits' : `Over ${props.buildPlateFit.overflowAxes.join('/')}`}
                  </span>
                ) : null}
              </span>
            </div>
          ) : null}
          {printSpecs?.bedSizeMm || props.buildPlateFit?.bedSizeMm ? (
            <div className="caliper-kv"><span className="caliper-kv-label">Volume</span><span className="caliper-kv-val tabular">{(printSpecs?.bedSizeMm || props.buildPlateFit!.bedSizeMm)[0]}×{(printSpecs?.bedSizeMm || props.buildPlateFit!.bedSizeMm)[1]}×{(printSpecs?.bedSizeMm || props.buildPlateFit!.bedSizeMm)[2]} mm</span></div>
          ) : null}
          {printSpecs && (printSpecs.nozzleDiameterMm || printSpecs.nozzleTempC || printSpecs.bedTempC) ? (
            <div className="caliper-kv">
              <span className="caliper-kv-label">Nozzle / Bed</span>
              <span className="caliper-kv-val tabular">
                {[printSpecs.nozzleDiameterMm ? `${printSpecs.nozzleDiameterMm} mm` : '', printSpecs.nozzleTempC ? `${printSpecs.nozzleTempC}°C` : '', printSpecs.bedTempC ? `Bed ${printSpecs.bedTempC}°C` : ''].filter(Boolean).join(' · ')}
              </span>
            </div>
          ) : null}
          {printSpecs?.estimatedTimeSec ? (
            <div className="caliper-kv"><span className="caliper-kv-label">Print time</span><span className="caliper-kv-val tabular">{formatDuration(printSpecs.estimatedTimeSec)}</span></div>
          ) : null}
          {printSpecs && (printSpecs.estimatedWeightG || printSpecs.totalFilamentMeters) ? (
            <div className="caliper-kv">
              <span className="caliper-kv-label">Plastic</span>
              <span className="caliper-kv-val tabular" style={{ fontWeight: 'var(--caliper-weight-medium)' }}>
                {[printSpecs.estimatedWeightG ? `${printSpecs.estimatedWeightG.toFixed(1)} g` : '', printSpecs.totalFilamentMeters ? `${printSpecs.totalFilamentMeters.toFixed(2)} m` : '', printSpecs.totalFilamentCm3 ? `${printSpecs.totalFilamentCm3.toFixed(1)} cm³` : ''].filter(Boolean).join(' · ')}
              </span>
            </div>
          ) : null}
          {printSpecs?.estimatedCost ? (
            <div className="caliper-kv"><span className="caliper-kv-label">Est. material cost</span><span className="caliper-kv-val tabular">${printSpecs.estimatedCost.toFixed(2)}</span></div>
          ) : null}
          {printSpecs && (printSpecs.layerCount || printSpecs.layerHeightMm) ? (
            <div className="caliper-kv">
              <span className="caliper-kv-label">Layers</span>
              <span className="caliper-kv-val tabular">
                {[printSpecs.layerCount ? `${printSpecs.layerCount}` : '', printSpecs.layerHeightMm ? `${printSpecs.layerHeightMm} mm` : ''].filter(Boolean).join(' · ')}
              </span>
            </div>
          ) : null}
          {printSpecs && (printSpecs.infillDensity || printSpecs.wallLoops) ? (
            <div className="caliper-kv">
              <span className="caliper-kv-label">Infill / Walls</span>
              <span className="caliper-kv-val tabular">
                {[printSpecs.infillDensity ? `${printSpecs.infillDensity}${printSpecs.infillPattern ? ' ' + printSpecs.infillPattern : ''}` : '', printSpecs.wallLoops ? `${printSpecs.wallLoops} walls` : ''].filter(Boolean).join(' · ')}
              </span>
            </div>
          ) : null}
          {printSpecs && (printSpecs.topShellLayers || printSpecs.bottomShellLayers || printSpecs.supportEnabled || (printSpecs.brimType && printSpecs.brimType !== 'no_brim')) ? (
            <div className="caliper-kv">
              <span className="caliper-kv-label">Shells / Aux</span>
              <span className="caliper-kv-val tabular">
                {[(printSpecs.topShellLayers || printSpecs.bottomShellLayers) ? `${printSpecs.topShellLayers || 0}T/${printSpecs.bottomShellLayers || 0}B` : '', printSpecs.supportEnabled ? (printSpecs.supportType ? `Support (${printSpecs.supportType})` : 'Support') : '', (printSpecs.brimType && printSpecs.brimType !== 'no_brim') ? `Brim ${printSpecs.brimWidthMm ? printSpecs.brimWidthMm + ' mm' : ''}`.trim() : ''].filter(Boolean).join(' · ')}
              </span>
            </div>
          ) : null}
          {printSpecs?.filaments && printSpecs.filaments.length > 0 ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 4 }}>
              {printSpecs.filaments.map((f) => (
                <div key={f.id} className="caliper-card" style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--text-primary)', minWidth: 0 }}>
                      <span style={{ width: 9, height: 9, borderRadius: 99, background: f.color || '#888', border: '1px solid var(--border-strong)', flexShrink: 0 }} />
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.type}{f.vendor ? ` · ${f.vendor}` : ''}</span>
                    </span>
                    {f.usedGrams ? <span className="tabular" style={{ fontSize: 12, flexShrink: 0 }}>{f.usedGrams.toFixed(1)} g</span> : null}
                  </div>
                  {(f.profile || f.usedMeters || f.nozzleTempC) ? (
                    <div className="tabular" style={{ fontSize: 11, color: 'var(--text-secondary)', paddingLeft: 15 }}>
                      {[f.profile, f.usedMeters ? `${f.usedMeters.toFixed(2)} m` : '', f.nozzleTempC ? `${f.nozzleTempC}°C` : ''].filter(Boolean).join(' · ')}
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {!loaded.furniture && !printSpecs && loaded.materials && loaded.materials.length > 0 ? (
        <div style={{ paddingTop: 8, borderTop: '1px solid var(--border-default)', display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div className="caliper-subheading" style={{ margin: 0 }}>Materials ({loaded.materials.length})</div>
          {loaded.materials.slice(0, 12).map((m) => (
            <div key={`${m.name}-${m.color || ''}`} className="caliper-kv">
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                <span style={{ width: 9, height: 9, borderRadius: 2, background: m.color || '#9ea8b8', border: '1px solid var(--border-strong)', flexShrink: 0 }} />
                {m.name}
              </span>
              <span className="tabular" style={{ color: 'var(--text-secondary)', fontSize: 11 }}>
                {m.partCount ? `${m.partCount}×` : ''}{m.textured ? ' · Tex' : ''}
              </span>
            </div>
          ))}
        </div>
      ) : null}
    </aside>
  );
}
