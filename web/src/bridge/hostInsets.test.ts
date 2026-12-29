import { expect, it } from 'vitest';
import { CaliperBridge } from './mcpBridge';

it('keeps the composer inset across partial host updates and releases it for inline views', () => {
  const bridge = new CaliperBridge();
  const root = document.documentElement.style;
  const previous = root.getPropertyValue('--host-bottom');
  const insets = { top: 0, left: 0, bottom: 104, right: 0 };
  try {
    bridge['applyHostContext']({ displayMode: 'fullscreen', safeAreaInsets: insets });
    expect(root.getPropertyValue('--host-bottom')).toBe('104px');
    bridge['applyHostContext']({ availableDisplayModes: ['inline', 'fullscreen'] });
    expect(root.getPropertyValue('--host-bottom')).toBe('104px');
    bridge['applyHostContext']({ displayMode: 'inline' });
    expect(root.getPropertyValue('--host-bottom')).toBe('');
    bridge['applyHostContext']({ displayMode: 'inline', safeAreaInsets: { ...insets, bottom: 0 } });
    expect(root.getPropertyValue('--host-bottom')).toBe('0px');
  } finally {
    root.setProperty('--host-bottom', previous);
  }
});
