import { toolOp } from './tool-op.js';

export type ReadListResult = {
  origin: string; path: string; visible: DocumentVisibilityState; scroll: number; x: number; y: number; by: number;
  rows: { key: string; text: string; date?: string | undefined }[]; gone: boolean;
};

export function readList(dom: boolean, last?: string): ReadListResult {
  return toolOp(13, dom, last) as ReadListResult;
}
