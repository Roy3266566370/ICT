import catalog from '../../../contracts/deck-themes.json' with {type:'json'};
import type {DeckTheme} from './types';

const themes:Record<string,Omit<DeckTheme,'id'|'aspect_ratio'|'fonts'>>=catalog.themes;
const {'academic-paper':defaultTheme,...variants}=catalog.themes;
const option=([id,{name,palette:p}]:[string,typeof defaultTheme])=>
  [id,name,p.background,p.primary,p.accent,p.text,p.surface,p.secondary,p.muted,p.border] as const;
export const THEMES=[option(['academic-paper',defaultTheme]),...Object.entries(variants).map(option)] as const;

export function presetTheme(id:string, aspect_ratio:DeckTheme['aspect_ratio']):DeckTheme|undefined {
  if(!Object.hasOwn(themes,id))return;
  return {id,aspect_ratio,...themes[id]!,fonts:catalog.fonts};
}
