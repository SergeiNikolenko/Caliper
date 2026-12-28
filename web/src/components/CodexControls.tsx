import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import type { CSSProperties } from 'react';
import { CheckIcon, ChevronDownIcon } from './AtlasIcons';

interface CodexSwitchRowProps {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
}

export function CodexSwitchRow({ label, checked, onChange, disabled }: CodexSwitchRowProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className="caliper-switch-row"
      data-checked={checked ? 'true' : 'false'}
      onClick={() => { if (!disabled) onChange(!checked); }}
    >
      <span className="caliper-switch-label">{label}</span>
      <span className="caliper-switch-track" aria-hidden="true">
        <span className="caliper-switch-thumb" />
      </span>
    </button>
  );
}

interface CodexSwitchInlineProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  ariaLabel: string;
}

export function CodexSwitchInline({ checked, onChange, ariaLabel }: CodexSwitchInlineProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      className="caliper-switch-inline"
      data-checked={checked ? 'true' : 'false'}
      onClick={() => onChange(!checked)}
    >
      <span className="caliper-switch-track" aria-hidden="true">
        <span className="caliper-switch-thumb" />
      </span>
    </button>
  );
}

export interface CodexSelectOption<T extends string> {
  value: T;
  label: string;
}

interface CodexSelectProps<T extends string> {
  value: T;
  options: readonly CodexSelectOption<T>[];
  onChange: (value: T) => void;
  ariaLabel: string;
  style?: CSSProperties;
}

export function CodexSelect<T extends string>({ value, options, onChange, ariaLabel, style }: CodexSelectProps<T>) {
  const active = options.find((o) => o.value === value) || options[0];
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <button type="button" className="caliper-select-trigger" aria-label={ariaLabel} style={style}>
          <span className="caliper-select-value">{active?.label ?? value}</span>
          <ChevronDownIcon size={13} className="caliper-select-chevron" />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content className="caliper-menu-content caliper-select-menu" align="end" sideOffset={4}>
          {options.map((opt) => {
            const selected = opt.value === value;
            return (
              <DropdownMenu.Item
                key={opt.value}
                className="caliper-menu-item caliper-select-option"
                data-selected={selected ? 'true' : undefined}
                onSelect={() => onChange(opt.value)}
              >
                <span className="caliper-select-check" aria-hidden="true">
                  {selected ? <CheckIcon size={13} /> : null}
                </span>
                <span className="caliper-select-opt-label">{opt.label}</span>
              </DropdownMenu.Item>
            );
          })}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

interface CodexSliderProps {
  value: number;
  min: number;
  max: number;
  step?: number;
  disabled?: boolean;
  ariaLabel: string;
  style?: CSSProperties;
  onChange: (value: number) => void;
}

export function CodexSlider({ value, min, max, step = 1, disabled, ariaLabel, style, onChange }: CodexSliderProps) {
  const span = max - min;
  const pct = span > 0 ? Math.max(0, Math.min(100, ((value - min) / span) * 100)) : 0;
  return (
    <input
      type="range"
      aria-label={ariaLabel}
      className="caliper-range"
      min={min}
      max={max}
      step={step}
      disabled={disabled}
      value={value}
      style={{ ...style, '--slider-pct': `${pct}%` } as CSSProperties}
      onChange={(ev) => onChange(Number(ev.target.value))}
    />
  );
}
