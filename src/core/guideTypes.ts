import type { TargetBox } from './safetyTypes.js';

export const GUIDE_SHAPES = ['box', 'ring', 'arrow', 'label', 'clear'] as const;
export type GuideShapeKind = typeof GUIDE_SHAPES[number];

export interface GuideAnnotation {
  id: string;
  pageId: number;
  shape: Exclude<GuideShapeKind, 'clear'>;
  box?: TargetBox;
  from?: { x: number; y: number };
  to?: { x: number; y: number };
  label?: string;
  color?: string;
  createdAt: string;
  expiresAt?: number;
}

export interface GuideRenderState {
  pageId: number;
  annotations: GuideAnnotation[];
}

export interface GuideOverlayPort {
  render(pageId: number, annotations: GuideAnnotation[]): Promise<boolean> | boolean;
  clear(pageId: number): Promise<void> | void;
}
