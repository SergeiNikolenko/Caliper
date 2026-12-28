import { formatBytes } from '../engine/geometryMath';
import type { RecentFileEntry } from '../types';
import { CaliperMarkIcon, FolderIcon } from './AtlasIcons';

interface EmptyStateProps {
  recentFiles: RecentFileEntry[];
  hasServerSession: boolean;
  onPickLocalFile: () => void;
  onOpenRecent: (path: string) => void;
  onOpenExample: (example: 'calibration-cube' | 'dovetail-assembly') => void;
}

export function EmptyState({
  recentFiles,
  hasServerSession,
  onPickLocalFile,
  onOpenRecent,
  onOpenExample,
}: EmptyStateProps) {
  return (
    <div
      style={{
        flex: 1,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '24px',
        gap: '18px',
        background: 'var(--surface-canvas)',
      }}
    >
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '10px' }}>
        <div
          style={{
            width: 44,
            height: 44,
            borderRadius: 12,
            background: 'var(--surface-primary)',
            border: '1px solid var(--border-default)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            color: 'var(--text-primary)',
          }}
        >
          <CaliperMarkIcon size={22} />
        </div>
        <h1 style={{ margin: 0, fontSize: 16, fontWeight: 500, color: 'var(--text-primary)' }}>Caliper</h1>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', justifyContent: 'center' }}>
        <button type="button" className="caliper-btn" data-variant="primary" onClick={onPickLocalFile}>
          <FolderIcon size={14} />
          Open 3D file
        </button>
        {hasServerSession ? (
          <>
            <button type="button" className="caliper-btn" onClick={() => onOpenExample('dovetail-assembly')}>
              Dovetail 3MF
            </button>
            <button type="button" className="caliper-btn" onClick={() => onOpenExample('calibration-cube')}>
              Calibration Cube
            </button>
          </>
        ) : null}
      </div>

      {recentFiles.length > 0 ? (
        <div
          style={{
            width: '100%',
            maxWidth: 360,
            background: 'var(--surface-primary)',
            border: '1px solid var(--border-default)',
            borderRadius: 'var(--radius-popover)',
            padding: '6px',
          }}
        >
          {recentFiles.slice(0, 6).map((item) => (
            <button
              key={item.path}
              type="button"
              className="caliper-menu-item"
              style={{ width: '100%', border: 0, background: 'transparent', justifyContent: 'space-between' }}
              onClick={() => onOpenRecent(item.path)}
              title={item.path}
            >
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{item.label}</span>
              <span className="tabular" style={{ fontSize: 12, color: 'var(--text-secondary)', flexShrink: 0 }}>
                {item.format.toUpperCase()} {formatBytes(item.byteCount)}
              </span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
