import styles from '../SpacePage.module.css';

function Icon({ path }: { path: string }) {
  return <svg className={styles.btnIcon} width="14" height="14" viewBox="0 0 16 16" fill="none"
    stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round"
    aria-hidden="true" focusable="false"><path d={path} /></svg>;
}

export const IconEdit = () => <Icon path="M3 10.5 10.8 2.7a1.8 1.8 0 0 1 2.5 2.5l-7.8 7.9L2 14z M9.6 4l2.5 2.5" />;
export const IconPosterCard = () => <Icon path="M3 2h10a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1z M5 6h6 M5 9h6" />;
export const IconPin = () => <Icon path="m9.5 2.5 4 4-2.1 1-.9 4.3-6.3-6.3 4.3-.9z M7.5 8.5l-5 5" />;
export const IconArrowUpRight = () => <Icon path="M4 12 12 4 M5 4h7v7" />;
export const IconDownload = () => <Icon path="M8 2v8 M5 7l3 3 3-3 M2 11v3h12v-3" />;
export const IconUpload = () => <Icon path="M8 10V2 M5 5l3-3 3 3 M2 11v3h12v-3" />;
export const IconCopy = () => <Icon path="M6 6h8v8H6z M2 10V2h8" />;
export const IconCheck = () => <Icon path="m3 8 3.2 3.2L13 4.5" />;
export const IconPlus = () => <Icon path="M8 3v10 M3 8h10" />;
export const IconPlayback = ({ playing }: { playing: boolean }) =>
  <Icon path={playing ? 'M6 3.5v9 M10 3.5v9' : 'M5 3.5 12 8l-7 4.5z'} />;
