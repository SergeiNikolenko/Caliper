import type {
  AnnotationImage,
  AnnotationItem,
  AnnotationTarget,
  DocumentDescriptor,
  ModelContextContentBlock,
  ModelContextPayload,
  PartInfo,
} from '../types';

export const MAX_ANNOTATION_MESSAGE_BYTES = 256 * 1024;
export const MAX_ANNOTATION_DRAFT_IMAGES = 8;

export interface AnnotationBatchPayload {
  documentTitle: string;
  text: string;
  context: ModelContextPayload;
  image: AnnotationImage | null;
  itemCount: number;
}

export class AnnotationImageUploadError extends Error {
  constructor(cause?: unknown) {
    super('The chat could not attach this screenshot. Your comments are saved.');
    this.name = 'AnnotationImageUploadError';
    if (cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = cause;
    }
  }
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function formatVec3(v: [number, number, number]): string {
  return 'X ' + round1(v[0]) + ', Y ' + round1(v[1]) + ', Z ' + round1(v[2]) + ' mm';
}

function formatDims(d: [number, number, number]): string {
  return round1(d[0]) + ' × ' + round1(d[1]) + ' × ' + round1(d[2]) + ' mm';
}

function formatScreenPercent(t: AnnotationTarget): string {
  const p = t.screenPercent;
  return 'x: ' + p.left + '–' + p.right + '%, y: ' + p.top + '–' + p.bottom + '%';
}

export function describeAnnotationTarget(target: AnnotationTarget): string {
  const regionTag = '(' + formatScreenPercent(target) + ')';
  if (target.kind === 'object') {
    const bits: string[] = [];
    if (target.dimensionsMm) bits.push(formatDims(target.dimensionsMm));
    if (target.material) bits.push(target.material);
    if (typeof target.plateId === 'number') bits.push('Plate ' + target.plateId);
    if (target.point3dMm) bits.push('hit ' + formatVec3(target.point3dMm));
    bits.push(regionTag);
    return 'Object "' + (target.partName || target.partId || 'Model') + '" — ' + bits.join(', ');
  }
  if (target.kind === 'point') {
    const bits: string[] = [];
    if (target.point3dMm) bits.push('at (' + formatVec3(target.point3dMm) + ')');
    if (target.normal) {
      bits.push('normal (' + round2(target.normal[0]) + ', ' + round2(target.normal[1]) + ', ' + round2(target.normal[2]) + ')');
    }
    if (typeof target.overhangDeg === 'number' && target.overhangDeg > 0) {
      bits.push('overhang ' + Math.round(target.overhangDeg) + '°');
    }
    if (typeof target.gcodeLayer === 'number') bits.push('layer ' + target.gcodeLayer);
    bits.push(regionTag);
    const owner = target.partName ? ' on "' + target.partName + '"' : '';
    return 'Point' + owner + ' ' + bits.join(', ');
  }
  const parts = target.parts || [];
  if (parts.length === 0) {
    return 'Region ' + regionTag + ' — empty viewport space';
  }
  const names = parts.slice(0, 6).map((p) => '"' + p.name + '"').join(', ');
  const more = parts.length > 6 ? ' and ' + (parts.length - 6) + ' more' : '';
  const centerPart = target.point3dMm ? ', center ' + formatVec3(target.point3dMm) : '';
  const layerPart = typeof target.gcodeLayer === 'number' ? ', layer ' + target.gcodeLayer : '';
  const countLabel = parts.length === 1 ? 'object' : parts.length + ' objects';
  return 'Region ' + regionTag + ' — ' + countLabel + ' ' + names + more + centerPart + layerPart;
}

export function formatAnnotationText(
  documentTitle: string,
  annotations: AnnotationItem[],
  currentViewSignature: string,
): string {
  const lines = annotations.map((ann, idx) => {
    const otherView = Boolean(currentViewSignature && ann.viewSignature && ann.viewSignature !== currentViewSignature);
    const prefix = otherView ? '[From another view] ' : '';
    return (idx + 1) + '. ' + prefix + ann.comment + '\n   → ' + describeAnnotationTarget(ann.target);
  });
  return 'Caliper annotations on ' + documentTitle + ':\n\n' + lines.join('\n');
}

function stripTransientBox(target: AnnotationTarget): Omit<AnnotationTarget, 'box'> {
  const { box: _box, ...rest } = target;
  return rest;
}

export function buildAnnotationBatch(
  documentTitle: string,
  annotations: AnnotationItem[],
  image: AnnotationImage | null,
  currentViewSignature: string,
): AnnotationBatchPayload {
  const count = annotations.length;
  const label = 'Caliper · ' + count + ' annotation' + (count === 1 ? '' : 's') + ' · ' + documentTitle;
  const text = formatAnnotationText(documentTitle, annotations, currentViewSignature);
  const items = annotations.map((ann, idx) => ({
    index: idx + 1,
    comment: ann.comment,
    target: stripTransientBox(ann.target),
    camera: {
      position: ann.camera.position,
      target: ann.camera.target,
      projection: ann.camera.projection,
    },
  }));
  const context: ModelContextPayload = {
    content: [{ type: 'text', text, _meta: { 'openai/title': label } }],
    structuredContent: {
      caliper: {
        annotations: {
          document: documentTitle,
          items,
        },
      },
    },
    presentation: {
      composerAttachmentLayout: 'card',
      composerLabel: label,
    },
  };
  return { documentTitle, text, context, image, itemCount: count };
}

export function buildDraftModelContext(batches: AnnotationBatchPayload[]): ModelContextPayload {
  if (batches.length === 0) return { content: [] };
  const imageCount = batches.filter((b) => Boolean(b.image)).length;
  if (imageCount > MAX_ANNOTATION_DRAFT_IMAGES) {
    throw new AnnotationImageUploadError();
  }
  const groups = batches.map((b) => {
    const cal = (b.context.structuredContent?.caliper || {}) as { annotations?: Record<string, unknown> };
    return cal.annotations || { document: b.documentTitle, items: [] };
  });
  const totalCount = batches.reduce((sum, b) => sum + b.itemCount, 0);
  const title = batches.length === 1
    ? (batches[0].context.presentation?.composerLabel || ('Caliper · ' + totalCount + ' annotation' + (totalCount === 1 ? '' : 's')))
    : 'Caliper · ' + totalCount + ' annotations';
  const text = batches.map((b) => b.text).join('\n\n');
  const content: ModelContextContentBlock[] = [
    { type: 'text', text, _meta: { 'openai/title': title } },
  ];
  const basePayload: ModelContextPayload = {
    content,
    structuredContent: {
      caliper: groups.length === 1 ? { annotations: groups[0] } : { annotationGroups: groups },
    },
    presentation: {
      composerAttachmentLayout: 'card',
      composerLabel: title,
    },
  };
  if (new TextEncoder().encode(JSON.stringify(basePayload)).byteLength > MAX_ANNOTATION_MESSAGE_BYTES) {
    throw new Error('The annotation draft is full. Remove it before adding more. Your comments are saved.');
  }
  for (const batch of batches) {
    if (batch.image) {
      content.push({
        type: 'image',
        data: batch.image.data,
        mimeType: batch.image.mimeType,
        _meta: { 'openai/title': batch.context.presentation?.composerLabel || title },
      });
    }
  }
  return basePayload;
}

export function buildSelectionModelContext(
  doc: DocumentDescriptor,
  part: PartInfo,
  extras?: {
    bboxMinMm?: [number, number, number];
    bboxMaxMm?: [number, number, number];
    activePlateId?: number | null;
    gcodeLayer?: number | null;
  },
): ModelContextPayload {
  const label = 'Caliper · ' + part.name + ' · ' + doc.label;
  const lines = [
    'Selected 3D object in ' + doc.label + ' (' + doc.format.toUpperCase() + '):',
    'Object: ' + part.name + ' (' + formatDims(part.dimensionsMm) + ')',
  ];
  const metaBits: string[] = [];
  if (part.triangles > 0) metaBits.push(part.triangles.toLocaleString() + ' triangles');
  if (part.material) metaBits.push('Material: ' + part.material);
  if (part.edgeBanding) metaBits.push('Edge banding: ' + part.edgeBanding);
  if (typeof part.plateId === 'number') metaBits.push('Plate ' + part.plateId);
  if (typeof extras?.gcodeLayer === 'number' && extras.gcodeLayer > 0) metaBits.push('Layer ' + extras.gcodeLayer);
  if (metaBits.length > 0) lines.push(metaBits.join(' | '));
  if (extras?.bboxMinMm && extras?.bboxMaxMm) {
    lines.push('Bounds: min (' + formatVec3(extras.bboxMinMm) + ') to max (' + formatVec3(extras.bboxMaxMm) + ')');
  }
  const text = lines.join('\n');
  return {
    content: [{ type: 'text', text, _meta: { 'openai/title': label } }],
    structuredContent: {
      caliper: {
        documentId: doc.id,
        document: doc.label,
        format: doc.format,
        activeSelection: {
          partId: part.id,
          partName: part.name,
          dimensionsMm: part.dimensionsMm,
          triangles: part.triangles,
          ...(part.material ? { material: part.material } : {}),
          ...(part.color ? { color: part.color } : {}),
          ...(typeof part.plateId === 'number' ? { plateId: part.plateId } : {}),
          ...(extras?.bboxMinMm ? { bboxMinMm: extras.bboxMinMm } : {}),
          ...(extras?.bboxMaxMm ? { bboxMaxMm: extras.bboxMaxMm } : {}),
        },
      },
    },
    presentation: {
      composerAttachmentLayout: 'card',
      composerLabel: label,
    },
  };
}
