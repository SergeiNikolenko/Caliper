import { describe, expect, it } from 'vitest';
import type { AnnotationItem, DocumentDescriptor, PartInfo } from '../types';
import {
  AnnotationImageUploadError,
  MAX_ANNOTATION_DRAFT_IMAGES,
  buildAnnotationBatch,
  buildDraftModelContext,
  buildSelectionModelContext,
  describeAnnotationTarget,
  formatAnnotationText,
} from './annotationContext';

const sampleDoc: DocumentDescriptor = {
  id: 'doc-1',
  label: 'PartD_A1mini_PLA.3mf',
  format: '3mf',
  byteCount: 12345,
};

const samplePart: PartInfo = {
  id: 'part-a',
  name: 'PartD_PieceA_Main',
  triangles: 4200,
  visible: true,
  color: '#111111',
  material: 'PLA',
  plateId: 1,
  dimensionsMm: [148.2, 44.0, 23.1],
};

const sampleCam = {
  position: [120, -120, 95] as [number, number, number],
  target: [0, 0, 12] as [number, number, number],
  up: [0, 0, 1] as [number, number, number],
  projection: 'perspective' as const,
  orthoHalfHeight: 60,
};

describe('annotationContext', () => {
  it('builds Codex composer card payload for direct 3D object selection', () => {
    const payload = buildSelectionModelContext(sampleDoc, samplePart, {
      bboxMinMm: [-74.1, -22, 0],
      bboxMaxMm: [74.1, 22, 23.1],
    });
    expect(payload.presentation).toEqual({
      composerAttachmentLayout: 'card',
      composerLabel: 'Caliper · PartD_PieceA_Main · PartD_A1mini_PLA.3mf',
    });
    expect(payload.content[0]?.text).toContain('PartD_PieceA_Main');
    expect(payload.content[0]?.text).toContain('148.2 × 44 × 23.1 mm');
    expect(payload.content[0]?._meta).toEqual({ 'openai/title': 'Caliper · PartD_PieceA_Main · PartD_A1mini_PLA.3mf' });
    const cal = (payload.structuredContent as { caliper: { activeSelection: { partId: string; partName: string } } }).caliper;
    expect(cal.activeSelection.partId).toBe('part-a');
    expect(cal.activeSelection.partName).toBe('PartD_PieceA_Main');
  });

  it('describes object, surface point, and marquee region targets cleanly', () => {
    const objDesc = describeAnnotationTarget({
      kind: 'object',
      partId: 'part-a',
      partName: 'PartD_PieceA_Main',
      dimensionsMm: [148.2, 44, 23.1],
      plateId: 1,
      point3dMm: [12.4, -5.2, 8.0],
      screenPercent: { left: 20, top: 30, right: 65, bottom: 72 },
    });
    expect(objDesc).toContain('Object "PartD_PieceA_Main"');
    expect(objDesc).toContain('Plate 1');
    expect(objDesc).toContain('x: 20–65%, y: 30–72%');

    const ptDesc = describeAnnotationTarget({
      kind: 'point',
      partId: 'part-a',
      partName: 'PartD_PieceA_Main',
      point3dMm: [34.2, -11.5, 12],
      normal: [0, 0, -1],
      overhangDeg: 90,
      screenPercent: { left: 48, top: 55, right: 50, bottom: 57 },
    });
    expect(ptDesc).toContain('Point on "PartD_PieceA_Main"');
    expect(ptDesc).toContain('overhang 90°');

    const regDesc = describeAnnotationTarget({
      kind: 'region',
      parts: [
        { id: 'a', name: 'PieceA', dimensionsMm: [100, 40, 20] },
        { id: 'c', name: 'LockPlate', dimensionsMm: [42, 18, 4] },
      ],
      point3dMm: [10, 0, 8],
      screenPercent: { left: 10, top: 15, right: 80, bottom: 85 },
    });
    expect(regDesc).toContain('2 objects "PieceA", "LockPlate"');
  });

  it('marks annotations from other camera views and strips transient screen box in structured payload', () => {
    const items: AnnotationItem[] = [
      {
        id: 1,
        rect: { left: 100, top: 100, width: 120, height: 80 },
        pin: { x: 220, y: 100 },
        comment: 'Increase fillet radius to 2 mm',
        element: true,
        camera: sampleCam,
        viewSignature: 'sig-old',
        target: {
          kind: 'object',
          partId: 'part-a',
          partName: 'PartD_PieceA_Main',
          dimensionsMm: [148.2, 44, 23.1],
          screenPercent: { left: 20, top: 20, right: 44, bottom: 36 },
          box: { left: 100, top: 100, width: 120, height: 80 },
        },
      },
    ];
    const text = formatAnnotationText('PartD_A1mini_PLA.3mf', items, 'sig-new');
    expect(text).toContain('[From another view] Increase fillet radius to 2 mm');
    const batch = buildAnnotationBatch('PartD_A1mini_PLA.3mf', items, { data: 'QUJD', mimeType: 'image/png' }, 'sig-new');
    const draft = buildDraftModelContext([batch]);
    expect(draft.presentation).toEqual({
      composerAttachmentLayout: 'card',
      composerLabel: 'Caliper · 1 annotation · PartD_A1mini_PLA.3mf',
    });
    expect(draft.content).toHaveLength(2);
    expect(draft.content[1]?.type).toBe('image');
    const sc = draft.structuredContent as { caliper: { annotations: { items: Array<{ target: Record<string, unknown> }> } } };
    expect(sc.caliper.annotations.items[0].target.box).toBeUndefined();
  });

  it('accumulates multiple batches and enforces the image attachment cap', () => {
    const mkItem = (id: number): AnnotationItem => ({
      id,
      rect: { left: 10, top: 10, width: 20, height: 20 },
      pin: { x: 30, y: 10 },
      comment: 'Note ' + id,
      element: false,
      camera: sampleCam,
      viewSignature: 'sig-1',
      target: { kind: 'region', parts: [], screenPercent: { left: 1, top: 1, right: 5, bottom: 5 } },
    });
    const b1 = buildAnnotationBatch('A.stl', [mkItem(1)], { data: 'AA==', mimeType: 'image/png' }, 'sig-1');
    const b2 = buildAnnotationBatch('B.stl', [mkItem(2), mkItem(3)], { data: 'BB==', mimeType: 'image/png' }, 'sig-1');
    const combined = buildDraftModelContext([b1, b2]);
    expect(combined.presentation?.composerLabel).toBe('Caliper · 3 annotations');
    expect(combined.content).toHaveLength(3);

    const tooMany = Array.from({ length: MAX_ANNOTATION_DRAFT_IMAGES + 1 }, (_, i) =>
      buildAnnotationBatch('M' + i + '.stl', [mkItem(i + 1)], { data: 'AA==', mimeType: 'image/png' }, 'sig-1'),
    );
    expect(() => buildDraftModelContext(tooMany)).toThrow(AnnotationImageUploadError);
  });
});
