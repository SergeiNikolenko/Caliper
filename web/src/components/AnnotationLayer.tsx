import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import * as Tooltip from '@radix-ui/react-tooltip';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import type {
  AnnotationGranularity,
  AnnotationImage,
  AnnotationItem,
  AnnotationTarget,
  CameraSnapshot,
  HoverTargetInfo,
  ScreenRect,
} from '../types';
import {
  AnnotationImageUploadError,
  MAX_ANNOTATION_MESSAGE_BYTES,
  buildAnnotationBatch,
  type AnnotationBatchPayload,
} from './annotationContext';
import {
  AnnotateIcon,
  CameraIcon,
  CheckIcon,
  ChevronDownIcon,
  CloseIcon,
  CompareIcon,
  EyeIcon,
  EyeOffIcon,
  ImageIcon,
  TrashIcon,
} from './AtlasIcons';

const MAX_ANNOTATIONS = 20;
const COMPOSER_WIDTH = 320;

const isMacPlatform = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
export const ANNOTATE_SHORTCUT = isMacPlatform ? '⌘.' : 'Ctrl+.';

interface AnnotateToggleProps {
  onToggle: () => void;
}

export function AnnotateToggle({ onToggle }: AnnotateToggleProps) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild>
        <button
          type="button"
          className="caliper-annotate-toggle"
          aria-label="Annotate this model"
          aria-keyshortcuts={isMacPlatform ? 'Meta+.' : 'Control+.'}
          onMouseDown={(ev) => ev.preventDefault()}
          onClick={onToggle}
        >
          <AnnotateIcon size={16} />
        </button>
      </Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content className="caliper-tooltip" side="left" sideOffset={8}>
          <span>Annotate this model</span>
          <kbd className="caliper-kbd">{ANNOTATE_SHORTCUT}</kbd>
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

export interface InitialDraftSeed {
  key: number;
  rect: ScreenRect;
  pin: { x: number; y: number };
  element: boolean;
  target: AnnotationTarget;
  camera: CameraSnapshot;
  viewSignature: string;
}

type DraftAnnotation = Omit<AnnotationItem, 'id'> & { key: number; id?: number };

type Phase =
  | { kind: 'idle' }
  | { kind: 'attaching' }
  | { kind: 'done'; message: string }
  | { kind: 'error'; message: string; canAddText?: boolean };

interface AnnotationLayerProps {
  active: boolean;
  documentTitle: string;
  sceneKey: string;
  viewSignature: string;
  draftCount: number;
  canAttachToChat: boolean;
  canAttachImage: boolean;
  initialSeed: InitialDraftSeed | null;
  onConsumeInitialSeed: () => void;
  onClose: () => void;
  onHoverAt: (clientX: number, clientY: number, granularity: AnnotationGranularity) => HoverTargetInfo | null;
  onClearHover: () => void;
  onAnnotatedPartsChange: (partIds: string[]) => void;
  onInspectPoint: (clientX: number, clientY: number, granularity: AnnotationGranularity) => {
    target: AnnotationTarget;
    rect: ScreenRect;
    pin: { x: number; y: number };
    element: boolean;
  };
  onInspectRegion: (rect: ScreenRect) => AnnotationTarget;
  onGetCameraSnapshot: () => CameraSnapshot;
  onRestoreCamera: (camera: CameraSnapshot) => void;
  onCaptureScreenshot: (marks: Array<{ index: number; rect: ScreenRect; pin: { x: number; y: number }; element: boolean }>) => AnnotationImage | null;
  onWheelPassthrough: (ev: WheelEvent) => void;
  onPointerNavPassthrough: (ev: PointerEvent) => void;
  onSubmitBatch: (batch: AnnotationBatchPayload) => Promise<'attached' | 'copied'>;
  onClearChatDraft: () => Promise<void>;
}

interface SceneAnnotationsState {
  items: AnnotationItem[];
  snapshot: AnnotationImage | null;
}

const EMPTY_SCENE: SceneAnnotationsState = { items: [], snapshot: null };

export function AnnotationLayer(props: AnnotationLayerProps) {
  const {
    active,
    documentTitle,
    sceneKey,
    viewSignature,
    draftCount,
    canAttachToChat,
    canAttachImage,
    initialSeed,
    onConsumeInitialSeed,
    onClose,
    onHoverAt,
    onClearHover,
    onAnnotatedPartsChange,
    onInspectPoint,
    onInspectRegion,
    onGetCameraSnapshot,
    onRestoreCamera,
    onCaptureScreenshot,
    onWheelPassthrough,
    onPointerNavPassthrough,
    onSubmitBatch,
    onClearChatDraft,
  } = props;

  const composerRef = useRef<HTMLFormElement>(null);
  const layerRef = useRef<HTMLDivElement | null>(null);
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const onClearHoverRef = useRef(onClearHover);
  onClearHoverRef.current = onClearHover;
  const onAnnotatedPartsChangeRef = useRef(onAnnotatedPartsChange);
  onAnnotatedPartsChangeRef.current = onAnnotatedPartsChange;
  const nextIdRef = useRef(1);
  const draftKeyRef = useRef(1);
  const closeTimerRef = useRef(0);

  const [byScene, setByScene] = useState<Map<string, SceneAnnotationsState>>(() => new Map());
  const [draft, setDraft] = useState<DraftAnnotation | null>(null);
  const [drag, setDrag] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const [hoverInfo, setHoverInfo] = useState<HoverTargetInfo | null>(null);
  const [granularity, setGranularity] = useState<AnnotationGranularity>('object');
  const [markersVisible, setMarkersVisible] = useState(true);
  const [previewVisible, setPreviewVisible] = useState(false);
  const [originalHeld, setOriginalHeld] = useState(false);
  const [spaceHeld, setSpaceHeld] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const [bounds, setBounds] = useState({ width: 0, height: 0 });
  const [barOffset, setBarOffset] = useState({ x: 0, y: 0 });

  useLayoutEffect(() => {
    const area = layerRef.current;
    if (!active || !area) return;
    const resize = () => {
      setBounds({ width: area.clientWidth, height: area.clientHeight });
      setBarOffset({ x: 0, y: 0 });
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(area);
    return () => observer.disconnect();
  }, [active]);

  const sceneState = byScene.get(sceneKey) ?? EMPTY_SCENE;
  const annotations = sceneState.items;
  const snapshot = sceneState.snapshot;

  const updateCurrentScene = useCallback((fn: (prev: SceneAnnotationsState) => SceneAnnotationsState) => {
    setByScene((prev) => {
      const before = prev.get(sceneKey) ?? EMPTY_SCENE;
      const after = fn(before);
      if (after === before) return prev;
      const next = new Map(prev);
      if (after.items.length === 0 && !after.snapshot) next.delete(sceneKey);
      else next.set(sceneKey, after);
      return next;
    });
  }, [sceneKey]);

  useLayoutEffect(() => {
    setDraft(null);
    setDrag(null);
    setHoverInfo(null);
    setPreviewVisible(false);
    setConfirmDiscard(false);
    setOriginalHeld(false);
    setSpaceHeld(false);
    setPhase({ kind: 'idle' });
    onClearHoverRef.current();
    window.clearTimeout(closeTimerRef.current);
  }, [sceneKey, active]);

  useEffect(() => {
    if (!active || !initialSeed) return;
    setDraft({
      key: ++draftKeyRef.current,
      rect: initialSeed.rect,
      pin: initialSeed.pin,
      comment: '',
      element: initialSeed.element,
      target: initialSeed.target,
      camera: initialSeed.camera,
      viewSignature: initialSeed.viewSignature,
    });
    setHoverInfo(null);
    onClearHoverRef.current();
    onConsumeInitialSeed();
  }, [active, initialSeed, onConsumeInitialSeed]);

  useEffect(() => {
    const el = surfaceRef.current;
    if (!active || !el) return;
    const handleWheel = (ev: WheelEvent) => {
      onWheelPassthrough(ev);
    };
    el.addEventListener('wheel', handleWheel, { passive: false });
    return () => el.removeEventListener('wheel', handleWheel);
  }, [active, onWheelPassthrough]);

  useEffect(() => {
    if (!active) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      const target = ev.target as HTMLElement | null;
      if (target?.closest('input, textarea, [contenteditable="true"], [role="menu"]')) return;
      if (ev.code === 'Space' && !target?.closest('button, [role="button"]')) {
        ev.preventDefault();
        setSpaceHeld(true);
        setHoverInfo(null);
        onClearHoverRef.current();
        return;
      }
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        if (confirmDiscard) setConfirmDiscard(false);
        else if (draft) setDraft(null);
        else if (drag) setDrag(null);
        else onClose();
      }
    };
    const onKeyUp = (ev: KeyboardEvent) => {
      if (ev.code === 'Space') setSpaceHeld(false);
    };
    const onBlur = () => setSpaceHeld(false);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [active, confirmDiscard, draft, drag, onClose]);

  useEffect(() => () => {
    window.clearTimeout(closeTimerRef.current);
    onAnnotatedPartsChangeRef.current([]);
  }, []);

  const isDetached = useCallback((item: AnnotationItem | DraftAnnotation) => (
    Boolean(item.viewSignature && viewSignature && item.viewSignature !== viewSignature)
  ), [viewSignature]);
  const suspended = originalHeld || spaceHeld;

  useEffect(() => {
    if (!active || suspended || !markersVisible) {
      onAnnotatedPartsChangeRef.current([]);
      return;
    }
    const ids = new Set<string>();
    if (draft?.element && draft.target.partId && !isDetached(draft)) {
      ids.add(draft.target.partId);
    }
    for (const ann of annotations) {
      if (ann.element && ann.target.partId && !isDetached(ann)) {
        ids.add(ann.target.partId);
      }
    }
    onAnnotatedPartsChangeRef.current(Array.from(ids));
  }, [active, suspended, markersVisible, draft, annotations, isDetached]);

  if (!active) return null;

  const busy = phase.kind === 'attaching' || phase.kind === 'done';
  const count = annotations.length;
  const draftDetached = draft && isDetached(draft);
  const currentMarks = () => annotations.flatMap((item, index) =>
    isDetached(item) ? [] : [{ index: index + 1, rect: item.rect, pin: item.pin, element: item.element }],
  );

  const editAnnotation = (item: AnnotationItem) => {
    if (isDetached(item)) onRestoreCamera(item.camera);
    setMarkersVisible(true);
    setPreviewVisible(false);
    setDraft({ ...item, key: ++draftKeyRef.current });
  };

  const commitDraft = (current: DraftAnnotation) => {
    const comment = current.comment.trim().slice(0, 2000);
    setPhase({ kind: 'idle' });
    setPreviewVisible(false);
    if (current.id !== undefined) {
      updateCurrentScene((prev) => ({
        items: comment
          ? prev.items.map((item) => (item.id === current.id ? { ...item, comment } : item))
          : prev.items.filter((item) => item.id !== current.id),
        snapshot: comment ? prev.snapshot : null,
      }));
      setDraft(null);
      return;
    }
    if (!comment) {
      setDraft(null);
      return;
    }
    if (annotations.length >= MAX_ANNOTATIONS) {
      setPhase({ kind: 'error', message: 'This view has ' + MAX_ANNOTATIONS + ' annotations. Add them to chat or remove one before adding another.' });
      return;
    }
    const created: AnnotationItem = {
      id: nextIdRef.current++,
      rect: current.rect,
      pin: current.pin,
      comment,
      element: current.element,
      target: current.target,
      camera: current.camera,
      viewSignature: current.viewSignature,
    };
    updateCurrentScene((prev) => ({ items: [...prev.items, created], snapshot: null }));
    setDraft(null);
  };

  const handleSurfacePointerDown = (ev: ReactPointerEvent<HTMLDivElement>) => {
    if (ev.button === 1 || ev.button === 2) {
      onPointerNavPassthrough(ev.nativeEvent);
      return;
    }
    if (ev.button !== 0 || busy || spaceHeld || confirmDiscard || originalHeld) return;
    setPreviewVisible(false);
    if (draft?.comment.trim()) commitDraft(draft);
    else if (draft) setDraft(null);
    if (annotations.length >= MAX_ANNOTATIONS) {
      setPhase({ kind: 'error', message: 'This view has ' + MAX_ANNOTATIONS + ' annotations. Add them to chat or remove one before adding another.' });
      return;
    }
    const rect = surfaceRef.current?.getBoundingClientRect();
    if (!rect) return;
    const lx = ev.clientX - rect.left;
    const ly = ev.clientY - rect.top;
    ev.currentTarget.setPointerCapture(ev.pointerId);
    setHoverInfo(null);
    onClearHover();
    setDrag({ x0: lx, y0: ly, x1: lx, y1: ly });
  };

  const handleSurfacePointerMove = (ev: ReactPointerEvent<HTMLDivElement>) => {
    const rect = surfaceRef.current?.getBoundingClientRect();
    if (!rect) return;
    if (drag) {
      setDrag({ ...drag, x1: ev.clientX - rect.left, y1: ev.clientY - rect.top });
      return;
    }
    if (busy || spaceHeld || draft || confirmDiscard || originalHeld) {
      if (hoverInfo) {
        setHoverInfo(null);
        onClearHover();
      }
      return;
    }
    const info = onHoverAt(ev.clientX, ev.clientY, granularity);
    setHoverInfo(info);
  };

  const handleSurfacePointerUp = (ev: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag) return;
    const rect = surfaceRef.current?.getBoundingClientRect();
    setDrag(null);
    if (!rect) return;
    const lx = Math.max(4, Math.min(rect.width - 4, ev.clientX - rect.left));
    const ly = Math.max(4, Math.min(rect.height - 4, ev.clientY - rect.top));
    const width = Math.abs(lx - drag.x0);
    const height = Math.abs(ly - drag.y0);
    const camera = onGetCameraSnapshot();
    if (width >= 6 || height >= 6) {
      const screenRect: ScreenRect = {
        left: Math.max(4, Math.min(drag.x0, lx)),
        top: Math.max(4, Math.min(drag.y0, ly)),
        width: Math.max(8, width),
        height: Math.max(8, height),
      };
      const target = onInspectRegion(screenRect);
      setDraft({
        key: ++draftKeyRef.current,
        rect: screenRect,
        pin: { x: screenRect.left + screenRect.width, y: screenRect.top },
        comment: '',
        element: false,
        target,
        camera,
        viewSignature,
      });
      return;
    }
    const inspected = onInspectPoint(ev.clientX, ev.clientY, granularity);
    setDraft({
      key: ++draftKeyRef.current,
      rect: inspected.rect,
      pin: inspected.pin,
      comment: '',
      element: inspected.element,
      target: inspected.target,
      camera,
      viewSignature,
    });
  };

  const handleTakeScreenshot = () => {
    const img = onCaptureScreenshot(currentMarks());
    if (!img) {
      setPhase({ kind: 'error', message: 'This view does not support screenshots.' });
      return;
    }
    updateCurrentScene((prev) => ({ ...prev, snapshot: img }));
    setPreviewVisible(true);
    setPhase({ kind: 'idle' });
  };

  const handleAddToChat = async (mode: 'with-image' | 'text') => {
    if (annotations.length === 0 || busy || draft) return;
    setPhase({ kind: 'attaching' });
    try {
      let img: AnnotationImage | null = null;
      if (mode === 'with-image' && canAttachToChat && canAttachImage) {
        if (snapshot) {
          img = snapshot;
        } else {
          const marks = currentMarks();
          if (marks.length) img = onCaptureScreenshot(marks);
        }
      }
      const batch = buildAnnotationBatch(documentTitle, annotations, img, viewSignature);
      if (new TextEncoder().encode(JSON.stringify({ text: batch.text, context: batch.context })).byteLength > MAX_ANNOTATION_MESSAGE_BYTES) {
        throw new Error('This batch is too large to attach. Shorten the comments or remove a large selection and try again.');
      }
      const delivery = await onSubmitBatch(batch);
      updateCurrentScene(() => EMPTY_SCENE);
      setPreviewVisible(false);
      setPhase({ kind: 'done', message: delivery === 'attached' ? 'Added to chat draft' : 'Copied. Paste into your chat' });
      closeTimerRef.current = window.setTimeout(() => onClose(), 1200);
    } catch (err) {
      setPhase({
        kind: 'error',
        message: err instanceof Error ? err.message : String(err),
        canAddText: mode === 'with-image' && err instanceof AnnotationImageUploadError,
      });
    }
  };

  const handleDiscard = () => {
    setConfirmDiscard(false);
    updateCurrentScene(() => EMPTY_SCENE);
    setDraft(null);
    setDrag(null);
    setPreviewVisible(false);
    setMarkersVisible(true);
    setPhase({ kind: 'idle' });
  };

  const moveBar = (x: number, y: number, barEl: HTMLElement | null) => {
    const maxX = Math.max(0, (bounds.width - (barEl?.clientWidth ?? 0)) / 2 - 8);
    const minY = -Math.max(0, bounds.height - (barEl?.clientHeight ?? 0) - 72);
    setBarOffset({ x: Math.min(maxX, Math.max(-maxX, x)), y: Math.min(8, Math.max(minY, y)) });
  };

  const startBarDrag = (ev: ReactPointerEvent<HTMLSpanElement>) => {
    const origin = { x: ev.clientX - barOffset.x, y: ev.clientY - barOffset.y };
    const target = ev.currentTarget;
    target.setPointerCapture(ev.pointerId);
    const onMove = (next: PointerEvent) => moveBar(next.clientX - origin.x, next.clientY - origin.y, target.parentElement);
    const onEnd = () => {
      target.removeEventListener('pointermove', onMove);
      target.removeEventListener('pointerup', onEnd);
      target.removeEventListener('pointercancel', onEnd);
    };
    target.addEventListener('pointermove', onMove);
    target.addEventListener('pointerup', onEnd);
    target.addEventListener('pointercancel', onEnd);
  };

  const dragRect: ScreenRect | null = drag
    ? {
        left: Math.min(drag.x0, drag.x1),
        top: Math.min(drag.y0, drag.y1),
        width: Math.abs(drag.x1 - drag.x0),
        height: Math.abs(drag.y1 - drag.y0),
      }
    : null;

  const composerLeft = draft
    ? (draft.pin.x + 20 + COMPOSER_WIDTH > bounds.width ? draft.pin.x - 20 - COMPOSER_WIDTH : draft.pin.x + 20)
    : 0;

  const draftTargetBadge = draft
    ? (draft.target.kind === 'object' && draft.target.partName
        ? draft.target.partName
        : draft.target.kind === 'point' && draft.target.point3dMm
          ? (draft.target.partName ? draft.target.partName + ' · ' : '') + 'X ' + draft.target.point3dMm[0] + ' Y ' + draft.target.point3dMm[1] + ' Z ' + draft.target.point3dMm[2]
          : draft.target.kind === 'region' && draft.target.parts && draft.target.parts.length > 0
            ? (draft.target.parts.length === 1 ? draft.target.parts[0].name : draft.target.parts.length + ' objects')
            : null)
    : null;

  const hoverAnchor = hoverInfo
    ? (hoverInfo.anchor ?? {
        x: hoverInfo.rect.left + hoverInfo.rect.width * 0.5,
        y: hoverInfo.rect.top,
      })
    : null;
  const hoverPillFlipped = Boolean(hoverAnchor && hoverAnchor.y < 38);
  const hoverPillLeft = hoverAnchor
    ? Math.max(96, Math.min(bounds.width - 96, hoverAnchor.x))
    : 0;
  const hoverPillTop = hoverAnchor
    ? (hoverPillFlipped ? Math.min(bounds.height - 32, hoverAnchor.y + 14) : Math.max(8, hoverAnchor.y - 10))
    : 0;

  return (
    <Tooltip.Provider delayDuration={250}>
      <div
        ref={surfaceRef}
        className="caliper-ann-surface"
        data-passthrough={spaceHeld ? 'true' : undefined}
        onPointerDown={handleSurfacePointerDown}
        onPointerMove={handleSurfacePointerMove}
        onPointerUp={handleSurfacePointerUp}
        onPointerCancel={() => setDrag(null)}
        onPointerLeave={() => {
          setHoverInfo(null);
          onClearHover();
        }}
        onContextMenu={(ev) => ev.preventDefault()}
      />

      <div ref={layerRef} className="caliper-ann-layer" data-suspended={suspended ? 'true' : undefined}>
        {!suspended && !drag && !draft && hoverInfo ? (
          <>
            {hoverInfo.kind === 'point' ? (
              <div className="caliper-ann-region" data-hover="true" data-point="true" style={hoverInfo.rect} />
            ) : null}
            <span
              className="caliper-ann-hover-pill"
              data-below={hoverPillFlipped ? 'true' : undefined}
              style={{ left: hoverPillLeft, top: hoverPillTop }}
            >
              <span>{hoverInfo.label}</span>
              {hoverInfo.detail ? <span className="caliper-ann-hover-detail tabular">{hoverInfo.detail}</span> : null}
            </span>
          </>
        ) : null}

        {!suspended && markersVisible && annotations.map((ann, idx) => {
          if (draft?.id === ann.id || isDetached(ann)) return null;
          return (
            <div key={ann.id}>
              {!ann.element ? (
                <div
                  className="caliper-ann-region"
                  data-point={ann.target.kind === 'point' ? 'true' : undefined}
                  style={ann.rect}
                />
              ) : null}
              <Tooltip.Root>
                <Tooltip.Trigger asChild>
                  <button
                    type="button"
                    className="caliper-ann-pin"
                    style={{ left: ann.pin.x, top: ann.pin.y }}
                    aria-label={'Edit annotation ' + (idx + 1) + ': ' + ann.comment}
                    disabled={busy || Boolean(draft)}
                    onClick={() => editAnnotation(ann)}
                  >
                    {idx + 1}
                  </button>
                </Tooltip.Trigger>
                <Tooltip.Portal>
                  <Tooltip.Content className="caliper-tooltip" side="top" sideOffset={6}>
                    <span>{ann.comment}</span>
                  </Tooltip.Content>
                </Tooltip.Portal>
              </Tooltip.Root>
            </div>
          );
        })}

        {dragRect && (dragRect.width >= 3 || dragRect.height >= 3) ? (
          <div className="caliper-ann-region" style={dragRect} />
        ) : null}

        {draft ? (
          <>
            {!draftDetached && !suspended ? (
              <>
                {!draft.element ? (
                  <div
                    className="caliper-ann-region"
                    data-point={draft.target.kind === 'point' ? 'true' : undefined}
                    style={draft.rect}
                  />
                ) : null}
                {draftTargetBadge ? (
                  <span
                    className="caliper-ann-hover-pill"
                    data-below={draft.pin.y < 42 ? 'true' : undefined}
                    style={{
                      left: Math.max(96, Math.min(bounds.width - 96, draft.pin.x)),
                      top: draft.pin.y < 42 ? draft.pin.y + 18 : draft.pin.y - 18,
                    }}
                  >
                    <span>{draftTargetBadge}</span>
                  </span>
                ) : null}
                <span className="caliper-ann-pin" aria-hidden="true" style={{ left: draft.pin.x, top: draft.pin.y }}>
                  {draft.id != null ? annotations.findIndex((a) => a.id === draft.id) + 1 : annotations.length + 1}
                </span>
              </>
            ) : null}
            <form
              ref={composerRef}
              key={draft.key}
              className="caliper-ann-composer"
              style={{
                left: draftDetached ? '50%' : Math.max(8, Math.min(composerLeft, bounds.width - COMPOSER_WIDTH - 8)),
                translate: draftDetached ? '-50%' : undefined,
                top: Math.max(8, Math.min(draftDetached ? bounds.height : draft.pin.y - 20, bounds.height - 108)),
              }}
              onSubmit={(ev) => {
                ev.preventDefault();
                if (!busy) commitDraft(draft);
              }}
            >
              <input
                autoFocus
                value={draft.comment}
                maxLength={2000}
                placeholder="Add a comment…"
                autoComplete="off"
                aria-label="Annotation comment"
                onChange={(ev) => setDraft({ ...draft, comment: ev.target.value })}
                onKeyDown={(ev) => {
                  if (ev.key === 'Escape') {
                    ev.stopPropagation();
                    ev.preventDefault();
                    setDraft(null);
                  }
                }}
              />
              {draft.id !== undefined ? (
                <button
                  type="button"
                  className="caliper-ann-tool"
                  aria-label="Delete annotation"
                  onClick={() => commitDraft({ ...draft, comment: '' })}
                >
                  <TrashIcon size={15} />
                </button>
              ) : null}
              <button
                type="submit"
                className="caliper-ann-submit"
                aria-label={draft.id === undefined ? 'Add annotation' : 'Save annotation'}
                disabled={busy || !draft.comment.trim()}
              >
                <CheckIcon size={15} />
              </button>
            </form>
          </>
        ) : null}

        {snapshot && previewVisible && !draft && !suspended ? (
          <figure className="caliper-ann-preview">
            <img src={'data:' + snapshot.mimeType + ';base64,' + snapshot.data} alt="Annotated viewport preview" />
            <figcaption>Screenshot attached</figcaption>
          </figure>
        ) : null}

        <div className="caliper-ann-accessories">
          {phase.kind === 'error' ? (
            <div className="caliper-ann-error" role="alert">
              <span>{phase.message}</span>
              {phase.canAddText ? (
                <button
                  type="button"
                  disabled={busy || Boolean(draft) || count === 0}
                  onClick={() => { void handleAddToChat('text'); }}
                >
                  Add text only
                </button>
              ) : null}
            </div>
          ) : null}

          {!suspended && !draft && draftCount > 0 && phase.kind !== 'done' ? (
            <button
              type="button"
              className="caliper-ann-in-draft"
              disabled={busy}
              aria-label={'Remove ' + draftCount + ' annotations from chat draft'}
              onClick={() => {
                void onClearChatDraft().catch((err) => {
                  setPhase({ kind: 'error', message: err instanceof Error ? err.message : String(err) });
                });
              }}
            >
              <span>{draftCount} in draft</span>
              <CloseIcon size={13} />
            </button>
          ) : null}
        </div>

        {!suspended && !draft && !confirmDiscard && phase.kind !== 'done' ? (
          <div className="caliper-ann-header">
            <div className="caliper-ann-granularity" role="group" aria-label="Select in 3D model">
              {([['object', 'Objects'], ['point', 'Points']] as const).map(([val, lbl]) => (
                <button
                  key={val}
                  type="button"
                  aria-pressed={granularity === val}
                  disabled={busy}
                  onClick={() => setGranularity(val)}
                >
                  {lbl}
                </button>
              ))}
            </div>
            {count > 0 ? (
              <DropdownMenu.Root modal={false}>
                <DropdownMenu.Trigger asChild>
                  <button type="button" className="caliper-ann-count tabular" disabled={busy}>
                    {count} {count === 1 ? 'comment' : 'comments'}
                    <ChevronDownIcon size={12} />
                  </button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Content
                  className="caliper-menu-content caliper-ann-list"
                  aria-label="Comments"
                  sideOffset={8}
                  align="end"
                  collisionBoundary={layerRef.current}
                  collisionPadding={10}
                  onCloseAutoFocus={(ev) => {
                    if (composerRef.current) ev.preventDefault();
                  }}
                >
                  {annotations.map((item, index) => (
                    <DropdownMenu.Item
                      key={item.id}
                      className="caliper-menu-item"
                      onSelect={() => editAnnotation(item)}
                    >
                      <span className="caliper-ann-number tabular">{index + 1}</span>
                      <span className="caliper-tab-label">{item.comment}</span>
                      {isDetached(item) ? <CameraIcon size={14} aria-label="Other view" /> : null}
                    </DropdownMenu.Item>
                  ))}
                </DropdownMenu.Content>
              </DropdownMenu.Root>
            ) : null}
          </div>
        ) : null}

        <div
          className="caliper-ann-bar"
          role="toolbar"
          aria-label="Annotations"
          style={draft || confirmDiscard ? undefined : { translate: 'calc(-50% + ' + barOffset.x + 'px) ' + barOffset.y + 'px' }}
        >
          {confirmDiscard ? (
            <>
              <span className="caliper-ann-bar-label">Discard comments?</span>
              <button type="button" className="caliper-ann-cancel" autoFocus onClick={() => setConfirmDiscard(false)}>Cancel</button>
              <button type="button" className="caliper-ann-send" onClick={handleDiscard}>Discard</button>
            </>
          ) : phase.kind === 'done' ? (
            <span className="caliper-ann-bar-label">{phase.message}</span>
          ) : (
            <>
              <span
                className="caliper-ann-grip"
                role="button"
                aria-disabled={Boolean(draft)}
                tabIndex={draft ? -1 : 0}
                aria-label="Move toolbar"
                title="Drag or use arrow keys to move. Press Home to reset."
                onPointerDown={draft ? undefined : startBarDrag}
                onKeyDown={(ev) => {
                  if (ev.key === 'Home') setBarOffset({ x: 0, y: 0 });
                  else if (ev.key.startsWith('Arrow')) {
                    const dx = Number(ev.key === 'ArrowRight') - Number(ev.key === 'ArrowLeft');
                    const dy = Number(ev.key === 'ArrowDown') - Number(ev.key === 'ArrowUp');
                    moveBar(barOffset.x + dx * 12, barOffset.y + dy * 12, ev.currentTarget.parentElement);
                  } else return;
                  ev.preventDefault();
                }}
              />
              <span className="caliper-ann-bar-label tabular" aria-live="polite" data-error={phase.kind === 'error' ? 'true' : undefined}>
                {spaceHeld ? 'Paused' : phase.kind === 'attaching' ? 'Adding…' : 'Annotating'}
              </span>
              <span className="caliper-ann-divider" aria-hidden="true" />
              <Tooltip.Root>
                <Tooltip.Trigger asChild>
                  <button type="button" className="caliper-ann-tool" aria-label="Take a screenshot" disabled={busy} onClick={handleTakeScreenshot}>
                    <CameraIcon size={16} />
                  </button>
                </Tooltip.Trigger>
                <Tooltip.Portal>
                  <Tooltip.Content className="caliper-tooltip" side="top" sideOffset={8}>Take a screenshot</Tooltip.Content>
                </Tooltip.Portal>
              </Tooltip.Root>
              <Tooltip.Root>
                <Tooltip.Trigger asChild>
                  <button
                    type="button"
                    className="caliper-ann-tool"
                    aria-label={markersVisible ? 'Hide markers' : 'Show markers'}
                    aria-pressed={!markersVisible}
                    disabled={busy}
                    onClick={() => setMarkersVisible((v) => !v)}
                  >
                    {markersVisible ? <EyeIcon size={16} /> : <EyeOffIcon size={16} />}
                  </button>
                </Tooltip.Trigger>
                <Tooltip.Portal>
                  <Tooltip.Content className="caliper-tooltip" side="top" sideOffset={8}>{markersVisible ? 'Hide markers' : 'Show markers'}</Tooltip.Content>
                </Tooltip.Portal>
              </Tooltip.Root>
              <Tooltip.Root>
                <Tooltip.Trigger asChild>
                  <button
                    type="button"
                    className="caliper-ann-tool"
                    aria-label="Toggle screenshot preview"
                    aria-pressed={previewVisible}
                    disabled={!snapshot || busy || Boolean(draft)}
                    onClick={() => setPreviewVisible((v) => !v)}
                  >
                    <ImageIcon size={16} />
                  </button>
                </Tooltip.Trigger>
                <Tooltip.Portal>
                  <Tooltip.Content className="caliper-tooltip" side="top" sideOffset={8}>Toggle screenshot preview</Tooltip.Content>
                </Tooltip.Portal>
              </Tooltip.Root>
              <Tooltip.Root>
                <Tooltip.Trigger asChild>
                  <button
                    type="button"
                    className="caliper-ann-tool"
                    aria-label="Hold to view original"
                    aria-pressed={originalHeld}
                    onPointerDown={(ev) => {
                      ev.currentTarget.setPointerCapture(ev.pointerId);
                      setOriginalHeld(true);
                    }}
                    onLostPointerCapture={() => setOriginalHeld(false)}
                    onBlur={() => setOriginalHeld(false)}
                    onKeyDown={(ev) => { if (ev.key === ' ' || ev.key === 'Enter') setOriginalHeld(true); }}
                    onKeyUp={() => setOriginalHeld(false)}
                  >
                    <CompareIcon size={16} />
                  </button>
                </Tooltip.Trigger>
                <Tooltip.Portal>
                  <Tooltip.Content className="caliper-tooltip" side="top" sideOffset={8}>Hold to view original</Tooltip.Content>
                </Tooltip.Portal>
              </Tooltip.Root>
              <Tooltip.Root>
                <Tooltip.Trigger asChild>
                  <button
                    type="button"
                    className="caliper-ann-tool"
                    aria-label="Discard annotations"
                    disabled={busy || (count === 0 && !draft && !snapshot)}
                    onClick={() => {
                      if (count > 0 || draft?.comment || snapshot) setConfirmDiscard(true);
                      else handleDiscard();
                    }}
                  >
                    <TrashIcon size={15} />
                  </button>
                </Tooltip.Trigger>
                <Tooltip.Portal>
                  <Tooltip.Content className="caliper-tooltip" side="top" sideOffset={8}>Discard annotations</Tooltip.Content>
                </Tooltip.Portal>
              </Tooltip.Root>
              <button
                type="button"
                className="caliper-ann-send"
                disabled={busy || Boolean(draft) || count === 0}
                onClick={() => { void handleAddToChat('with-image'); }}
              >
                {canAttachToChat ? 'Add to chat' : 'Copy'}
              </button>
              <Tooltip.Root>
                <Tooltip.Trigger asChild>
                  <button
                    type="button"
                    className="caliper-ann-tool"
                    aria-label="Close annotations"
                    disabled={phase.kind === 'attaching'}
                    onClick={onClose}
                  >
                    <CloseIcon size={15} />
                  </button>
                </Tooltip.Trigger>
                <Tooltip.Portal>
                  <Tooltip.Content className="caliper-tooltip" side="top" sideOffset={8}>Close annotations</Tooltip.Content>
                </Tooltip.Portal>
              </Tooltip.Root>
            </>
          )}
        </div>
      </div>
    </Tooltip.Provider>
  );
}
