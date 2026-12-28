import { describe, expect, it } from 'vitest';
import { partSetsEqual, resolvePartOutlineStyles } from './PartOutlinePass';

describe('PartOutlinePass helpers', () => {
  it('compares part ID sets cleanly', () => {
    expect(partSetsEqual(new Set(), new Set())).toBe(true);
    expect(partSetsEqual(new Set(['a', 'b']), new Set(['b', 'a']))).toBe(true);
    expect(partSetsEqual(new Set(['a']), new Set(['a', 'b']))).toBe(false);
    expect(partSetsEqual(new Set(['a']), new Set(['c']))).toBe(false);
  });

  it('returns distinct contour styles for dark and light themes', () => {
    const dark = resolvePartOutlineStyles('dark');
    const light = resolvePartOutlineStyles('light');
    expect(dark.selected.outerWidthCss).toBeGreaterThan(dark.viewportHover.outerWidthCss);
    expect(dark.annotateHover.opacity).toBeGreaterThan(dark.viewportHover.opacity);
    expect(dark.selected.fillOpacity).toBeLessThan(0.15);
    expect(light.selected.fillOpacity).toBeLessThan(0.15);
    expect(dark.selected.color).not.toBe(light.selected.color);
  });
});
