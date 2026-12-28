import * as Tooltip from '@radix-ui/react-tooltip';
import type { PartInfo } from '../types';
import { AnnotateIcon, CloseIcon, FocusIcon, IsolateIcon } from './AtlasIcons';

interface SelectionBarProps {
  part: PartInfo;
  totalParts: number;
  isIsolated: boolean;
  onAnnotatePart: () => void;
  onFocusPart: () => void;
  onToggleIsolate: () => void;
  onClear: () => void;
}

export function SelectionBar({
  part,
  totalParts,
  isIsolated,
  onAnnotatePart,
  onFocusPart,
  onToggleIsolate,
  onClear,
}: SelectionBarProps) {
  const dims = part.dimensionsMm[0] + ' × ' + part.dimensionsMm[1] + ' × ' + part.dimensionsMm[2] + ' mm';
  return (
    <Tooltip.Provider delayDuration={250}>
      <div className="caliper-selection-bar" role="toolbar" aria-label={'Selected object: ' + part.name}>
        {part.color ? (
          <span className="caliper-selection-swatch" style={{ background: part.color }} aria-hidden="true" />
        ) : null}
        <span className="caliper-selection-name" title={part.name}>{part.name}</span>
        <span className="caliper-selection-dims tabular">{dims}</span>
        <span className="caliper-selection-divider" aria-hidden="true" />
        <Tooltip.Root>
          <Tooltip.Trigger asChild>
            <button type="button" className="caliper-icon-btn caliper-selection-tool" aria-label="Focus selected object" onClick={onFocusPart}>
              <FocusIcon size={14} />
            </button>
          </Tooltip.Trigger>
          <Tooltip.Portal>
            <Tooltip.Content className="caliper-tooltip" side="top" sideOffset={6}>
              <span>Focus object</span>
            </Tooltip.Content>
          </Tooltip.Portal>
        </Tooltip.Root>
        {totalParts > 1 ? (
          <Tooltip.Root>
            <Tooltip.Trigger asChild>
              <button
                type="button"
                className="caliper-icon-btn caliper-selection-tool"
                data-active={isIsolated ? 'true' : 'false'}
                aria-label={isIsolated ? 'Show all objects' : 'Isolate selected object'}
                aria-pressed={isIsolated}
                onClick={onToggleIsolate}
              >
                <IsolateIcon size={14} />
              </button>
            </Tooltip.Trigger>
            <Tooltip.Portal>
              <Tooltip.Content className="caliper-tooltip" side="top" sideOffset={6}>
                <span>{isIsolated ? 'Show all objects' : 'Isolate object'}</span>
              </Tooltip.Content>
            </Tooltip.Portal>
          </Tooltip.Root>
        ) : null}
        <span className="caliper-selection-divider" aria-hidden="true" />
        <Tooltip.Root>
          <Tooltip.Trigger asChild>
            <button type="button" className="caliper-selection-annotate" aria-label="Annotate selected object" onClick={onAnnotatePart}>
              <AnnotateIcon size={15} />
              <span>Annotate</span>
            </button>
          </Tooltip.Trigger>
          <Tooltip.Portal>
            <Tooltip.Content className="caliper-tooltip" side="top" sideOffset={6}>
              <span>Comment on this object for Codex</span>
            </Tooltip.Content>
          </Tooltip.Portal>
        </Tooltip.Root>
        <Tooltip.Root>
          <Tooltip.Trigger asChild>
            <button type="button" className="caliper-icon-btn caliper-selection-tool" aria-label="Clear selection" onClick={onClear}>
              <CloseIcon size={13} />
            </button>
          </Tooltip.Trigger>
          <Tooltip.Portal>
            <Tooltip.Content className="caliper-tooltip" side="top" sideOffset={6}>
              <span>Clear selection</span>
            </Tooltip.Content>
          </Tooltip.Portal>
        </Tooltip.Root>
      </div>
    </Tooltip.Provider>
  );
}
