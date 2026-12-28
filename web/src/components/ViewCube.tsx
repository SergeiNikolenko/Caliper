import type { RefObject } from 'react';
import type { CameraViewPreset } from '../types';

interface ViewCubeProps {
  cubeRef: RefObject<HTMLDivElement | null>;
  onSelectView: (preset: CameraViewPreset) => void;
}

const FACES: Array<{ preset: CameraViewPreset; label: string; transform: string }> = [
  { preset: 'front', label: 'FRONT', transform: 'rotateX(-90deg) translateZ(17px)' },
  { preset: 'back', label: 'BACK', transform: 'rotateZ(180deg) rotateX(-90deg) translateZ(17px)' },
  { preset: 'right', label: 'RIGHT', transform: 'rotateZ(-90deg) rotateX(-90deg) translateZ(17px)' },
  { preset: 'left', label: 'LEFT', transform: 'rotateZ(90deg) rotateX(-90deg) translateZ(17px)' },
  { preset: 'top', label: 'TOP', transform: 'translateZ(17px)' },
  { preset: 'bottom', label: 'BOT', transform: 'rotateX(180deg) translateZ(17px)' },
];

export function ViewCube({ cubeRef, onSelectView }: ViewCubeProps) {
  return (
    <div className="viewcube-stage" title="Click a face for orthogonal view (0 = Iso)">
      <div ref={cubeRef} className="viewcube">
        {FACES.map((face) => (
          <button
            key={face.preset}
            type="button"
            className="viewcube-face"
            style={{ transform: face.transform }}
            aria-label={`${face.preset} view`}
            onClick={() => onSelectView(face.preset)}
          >
            {face.label}
          </button>
        ))}
      </div>
    </div>
  );
}
