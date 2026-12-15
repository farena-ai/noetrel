export const MAX_H: number;
export function fitHeight(el: any, max?: number): boolean | undefined;
export function keepFitted(el: any, o?: { max?: number; RO?: any; later?: (f: () => void) => void; onHeightChange?: (el: any) => void }): () => void;
