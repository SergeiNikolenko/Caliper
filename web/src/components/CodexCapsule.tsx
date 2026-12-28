import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { ChevronUpIcon, CollapseIcon, ExpandIcon, RefreshIcon } from './AtlasIcons';

interface CodexCapsuleProps {
  displayMode: 'inline' | 'fullscreen';
  canToggleDisplayMode: boolean;
  canReload: boolean;
  hasModel: boolean;
  canShareContext: boolean;
  onToggleDisplayMode: () => void;
  onReload: () => void;
  onCopySummary: () => void;
  onShareSummary: () => void;
}

export function CodexCapsule({
  displayMode,
  canToggleDisplayMode,
  canReload,
  hasModel,
  canShareContext,
  onToggleDisplayMode,
  onReload,
  onCopySummary,
  onShareSummary,
}: CodexCapsuleProps) {
  const expanded = displayMode === 'fullscreen';
  if (!canToggleDisplayMode && !canReload && !hasModel) return null;

  return (
    <div style={{ position: 'absolute', right: 12, bottom: 12, zIndex: 40 }}>
      <DropdownMenu.Root>
        <DropdownMenu.Trigger asChild>
          <button type="button" className="caliper-capsule" aria-label="Codex workspace menu">
            <span>Codex</span>
            <ChevronUpIcon size={13} />
          </button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content className="caliper-menu-content" align="end" side="top" sideOffset={6}>
            {canToggleDisplayMode ? (
              <DropdownMenu.Item className="caliper-menu-item" onSelect={onToggleDisplayMode}>
                {expanded ? <CollapseIcon size={14} /> : <ExpandIcon size={14} />}
                <span>{expanded ? 'Return to chat' : 'Open in side pane'}</span>
              </DropdownMenu.Item>
            ) : null}
            {canReload ? (
              <DropdownMenu.Item className="caliper-menu-item" onSelect={onReload}>
                <RefreshIcon size={14} />
                <span>Reload from disk</span>
              </DropdownMenu.Item>
            ) : null}
            {hasModel ? (
              <DropdownMenu.Item className="caliper-menu-item" onSelect={onCopySummary}>
                <span>Copy view summary</span>
              </DropdownMenu.Item>
            ) : null}
            {hasModel && canShareContext ? (
              <DropdownMenu.Item className="caliper-menu-item" onSelect={onShareSummary}>
                <span>Share summary with chat</span>
              </DropdownMenu.Item>
            ) : null}
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
    </div>
  );
}
