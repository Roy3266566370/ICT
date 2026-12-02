import type {PageTransition} from './types';

export const DEFAULT_PAGE_TRANSITION_MS = 320;

export const PAGE_TRANSITIONS: readonly (readonly [PageTransition['kind'],string])[] = [
  ['none','无动画'],['fade','淡入'],['slide','水平滑动'],['push','水平推入'],['zoom','轻缩放'],
  ['rise','向上推入'],['wipe','擦入'],['split','居中展开'],
];
