const paths = {
  undo:'M9 7 4 12l5 5 M4 12h10a5 5 0 0 1 5 5', redo:'m15 7 5 5-5 5 M20 12H10a5 5 0 0 0-5 5',
  text:'M4 7V4h16v3 M12 4v16 M8 20h8', image:'M3 4h18v16H3z M3 16l5-5 4 4 3-3 6 6 M16 8h.01',
  formula:'M19 4H6l7 8-7 8h13', shapes:'M3 4h9v9H3z M14 12a4 4 0 1 1-4 4 M16 4h5 M18.5 1.5v5',
  line:'M4 20 20 4', arrow:'M4 20 20 4 M12 4h8v8',
  table:'M3 5h18v14H3z M3 10h18 M3 14h18 M10 10v9 M15 10v9', chart:'M3 4v16h18 M7 16v-4 M12 16V8 M17 16V5',
  plugin:'M4 5h16v14H4z M7 10h10 M7 15h10 M10 8v4 M14 13v4', brush:'M3 4h13v5H3z M16 6.5h4v6h-8V16 M10 16h4v5h-4z',
  copy:'M8 8h12v12H8z M16 4H4v12', trash:'M4 6h16 M9 6V3h6v3 M6 6l1 14h10l1-14 M10 10v6 M14 10v6',
  smaller:'m2 17 5-12 5 12 M4 13h6 M15 12h6', larger:'m2 17 5-12 5 12 M4 13h6 M15 12h6 M18 9v6',
  bold:'M6 4h6a4 4 0 0 1 0 8H6z M6 12h7a4 4 0 0 1 0 8H6z', italic:'M11 4h9 M4 20h9 M15 4 9 20',
  underline:'M6 4v8a6 6 0 0 0 12 0V4 M4 21h16', crop:'M6 3v15h15 M3 6h15v15', replace:'M3 7h15l-3-3 M21 17H6l3 3',
  left:'M4 3v18 M7 8h12 M7 15h8', center:'M12 3v18 M5 8h14 M8 15h8', right:'M20 3v18 M5 8h12 M9 15h8',
  top:'M3 4h18 M8 7v12 M15 7v8', middle:'M3 12h18 M8 5v14 M15 8v8', bottom:'M3 20h18 M8 5v12 M15 9v8',
  inside:'M10 4H4v16h16v-6 M20 4l-9 9 M11 8v5h5',
  distributeH:'M3 4v16 M21 4v16 M8 7h2v10H8z M14 7h2v10h-2z', distributeV:'M4 3h16 M4 21h16 M7 8h10v2H7z M7 14h10v2H7z',
  group:'M3 3h18v18H3z M6 6h6v6H6z M12 12h6v6h-6z', ungroup:'M4 4h6v6H4z M14 14h6v6h-6z M13 3h8v8 M3 13v8h8',
  front:'M4 4h16 M12 20V8 M7 13l5-5 5 5', up:'M12 20V4 M7 9l5-5 5 5',
  down:'M12 4v16 M7 15l5 5 5-5', back:'M4 20h16 M12 4v12 M7 11l5 5 5-5',
  lock:'M5 10h14v11H5z M8 10V7a4 4 0 0 1 8 0v3 M12 14v3', unlock:'M5 10h14v11H5z M8 10V7a4 4 0 0 1 7-3 M12 14v3',
  show:'M2 12s4-6 10-6 10 6 10 6-4 6-10 6-10-6-10-6z M12 10a2 2 0 1 0 0 4 2 2 0 0 0 0-4',
  hide:'M3 3l18 18 M10 6h2c6 0 10 6 10 6s-1 2-4 4 M6 8l-4 4s4 6 10 6h2',
  help:'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z M9.5 9a2.5 2.5 0 1 1 3.5 2.3c-1 .5-1 1-1 2.2 M12 17h.01',
  chevron:'m6 9 6 6 6-6', save:'M4 3h13l3 3v15H4z M8 3v6h8V3 M8 21v-7h8v7',
} as const;
export type EditorIconName = keyof typeof paths;

export function EditorIcon({name}:{name:EditorIconName}){
  return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75}
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false"><path d={paths[name]}/></svg>;
}

export const ALIGN_ACTIONS = [
  ['left','左对齐'],['center','水平居中'],['right','右对齐'],
  ['top','顶端对齐'],['middle','垂直居中'],['bottom','底端对齐'],
] as const;
