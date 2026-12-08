import { setTimeout as delay } from 'node:timers/promises';
import { sameDocument } from '@browsen/core-protocol';
import type { ElementRef } from '@browsen/core-protocol';
import { requireAuthority } from './authority.js';
import { DriverError } from './transport.js';
import type { CdpTransport, DriverScope, LiveTarget } from './transport.js';

export interface Rect { x: number; y: number; width: number; height: number }
export interface Bitmap { width: number; height: number; rgba: Uint8ClampedArray }
export type ScreenshotFormat = 'webp' | 'jpeg';
export interface ScreenshotResult {
  mediaType: 'image/webp' | 'image/jpeg';
  width: number;
  height: number;
  bytes: Uint8Array;
}

export interface ScreenshotBackend {
  /** Raw local compositor pixels. Geometry and classification must describe this exact frame in bitmap pixels. */
  capture(scope: DriverScope, target: LiveTarget, element: ElementRef, signal: AbortSignal): Promise<{
    bitmap: Bitmap;
    elementBounds: Rect;
    sensitive: Rect[];
    unredactable: boolean;
  }>;
  /** Runs locally and receives only the cropped, masked and scaled bitmap. */
  encode(bitmap: Bitmap, format: ScreenshotFormat): Promise<Uint8Array>;
}

export interface VideoBackend extends Pick<ScreenshotBackend, 'capture'> {
  encode(frames: readonly Bitmap[], fps: number, signal: AbortSignal): Promise<Uint8Array>;
}

/** Encoder for the trusted browser host, called after redaction. */
export async function encodeBrowserBitmap(bitmap: Bitmap, format: ScreenshotFormat): Promise<Uint8Array> {
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const context = canvas.getContext('2d');
  if (!context) throw new DriverError('INTERNAL_ERROR', 'Bitmap encoder is unavailable');
  context.putImageData(new ImageData(Uint8ClampedArray.from(bitmap.rgba), bitmap.width, bitmap.height), 0, 0);
  const type = format === 'webp' ? 'image/webp' : 'image/jpeg';
  const blob = await canvas.convertToBlob({ type });
  if (blob.type !== type) throw new DriverError('CAPABILITY_INCOMPATIBLE', 'Requested image encoding is unavailable');
  return new Uint8Array(await blob.arrayBuffer());
}

function isRect(rect: Rect): boolean {
  return [rect.x, rect.y, rect.width, rect.height, rect.x + rect.width, rect.y + rect.height].every(Number.isFinite)
    && rect.width > 0 && rect.height > 0;
}

function maskAndScale(source: Bitmap, crop: Rect, sensitive: Rect[]): Bitmap {
  const scale = Math.min(1, 1024 / Math.max(crop.width, crop.height));
  const width = Math.max(1, Math.floor(crop.width * scale));
  const height = Math.max(1, Math.floor(crop.height * scale));
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    const srcY = crop.y + Math.floor(y * crop.height / height);
    const start = (srcY * source.width + crop.x) * 4;
    for (let x = 0; x < width; x++) {
      const src = start + Math.floor(x * crop.width / width) * 4;
      rgba.set(source.rgba.subarray(src, src + 4), (y * width + x) * 4);
    }
  }

  // Round outwards, including fractional geometry and pixels skipped by downsampling.
  for (const rect of sensitive) {
    const left = Math.max(0, Math.floor((Math.floor(rect.x) - crop.x) * width / crop.width));
    const top = Math.max(0, Math.floor((Math.floor(rect.y) - crop.y) * height / crop.height));
    const right = Math.min(width, Math.ceil((Math.ceil(rect.x + rect.width) - crop.x) * width / crop.width));
    const bottom = Math.min(height, Math.ceil((Math.ceil(rect.y + rect.height) - crop.y) * height / crop.height));
    if (right <= left || bottom <= top) continue;
    for (let y = top; y < bottom; y++) {
      for (let x = left; x < right; x++) {
        const index = (y * width + x) * 4;
        rgba.fill(0, index, index + 3);
        rgba[index + 3] = 255;
      }
    }
  }
  return { width, height, rgba };
}

export async function screenshot(
  transport: CdpTransport, backend: ScreenshotBackend, scope: DriverScope,
  element: ElementRef, format: ScreenshotFormat, signal: AbortSignal,
): Promise<ScreenshotResult> {
  validateElement(element, scope);
  if (format !== 'webp' && format !== 'jpeg') throw new DriverError('INVALID_REQUEST', 'Unsupported image format');
  const masked = await captureMasked(transport, backend, scope, element, 'screenshot', signal);
  const bytes = await backend.encode(masked, format);
  signal.throwIfAborted();
  requireAuthority(transport, scope, { kind: 'screenshot' });
  return { mediaType: format === 'webp' ? 'image/webp' : 'image/jpeg', bytes, width: masked.width, height: masked.height };
}

function validateElement(element: ElementRef, scope: DriverScope): void {
  if (!sameDocument(element.document, scope.document) || !/^@e[1-9][0-9]*$/.test(element.ref)) {
    throw new DriverError('STALE_REF', 'Element reference is stale');
  }
}

async function captureMasked(
  transport: CdpTransport, backend: Pick<ScreenshotBackend, 'capture'>, scope: DriverScope,
  element: ElementRef, kind: 'screenshot' | 'video', signal: AbortSignal,
): Promise<Bitmap> {
  signal.throwIfAborted();
  const operation = { kind };
  const target = requireAuthority(transport, scope, operation);
  const frame = await backend.capture(scope, target, element, signal);
  signal.throwIfAborted();
  requireAuthority(transport, scope, operation);

  const { bitmap, elementBounds, sensitive } = frame;
  if (frame.unredactable !== false || !isRect(elementBounds) || !sensitive.every(isRect) ||
      !Number.isSafeInteger(bitmap.width) || !Number.isSafeInteger(bitmap.height) ||
      bitmap.width < 1 || bitmap.height < 1 || bitmap.rgba.length !== bitmap.width * bitmap.height * 4) {
    throw new DriverError('POLICY_DENIED', 'Screenshot cannot be safely redacted');
  }
  const x = Math.max(0, Math.floor(elementBounds.x));
  const y = Math.max(0, Math.floor(elementBounds.y));
  const width = Math.min(bitmap.width, Math.ceil(elementBounds.x + elementBounds.width)) - x;
  const height = Math.min(bitmap.height, Math.ceil(elementBounds.y + elementBounds.height)) - y;
  if (width <= 0 || height <= 0) throw new DriverError('INVALID_REQUEST', 'Element is outside the captured frame');

  return maskAndScale(bitmap, { x, y, width, height }, sensitive);
}

/** Collects a short clip and releases only fully masked frames to the encoder. */
export async function recordVideo(
  transport: CdpTransport, backend: VideoBackend, scope: DriverScope, element: ElementRef,
  { frameCount, fps }: { frameCount: number; fps: number }, signal: AbortSignal,
) {
  validateElement(element, scope);
  if (!Number.isSafeInteger(frameCount) || frameCount < 2 || frameCount > 30 ||
      !Number.isSafeInteger(fps) || fps < 1 || fps > 10 || frameCount / fps > 5) {
    throw new DriverError('INVALID_REQUEST', 'Invalid video duration or frame rate');
  }
  const frames: Bitmap[] = [];
  for (let index = 0; index < frameCount; index++) {
    if (index > 0) await delay(1000 / fps, undefined, { signal });
    const next = await captureMasked(transport, backend, scope, element, 'video', signal);
    const first = frames[0];
    if (first && (next.width !== first.width || next.height !== first.height)) {
      throw new DriverError('POLICY_DENIED', 'Video geometry changed during capture');
    }
    frames.push(next);
  }
  signal.throwIfAborted();
  requireAuthority(transport, scope, { kind: 'video' });
  const bytes = await backend.encode(frames, fps, signal);
  signal.throwIfAborted();
  requireAuthority(transport, scope, { kind: 'video' });
  return { mediaType: 'video/webm' as const, bytes };
}

/** Browser-side encoder for the masked clip produced by recordVideo. */
export async function encodeBrowserVideo(frames: readonly Bitmap[], fps: number): Promise<Uint8Array> {
  const first = frames[0];
  if (!first || !MediaRecorder.isTypeSupported('video/webm;codecs=vp8')) {
    throw new DriverError('CAPABILITY_INCOMPATIBLE', 'Browser WebM encoding is unavailable');
  }
  const canvas = document.createElement('canvas');
  canvas.width = first.width;
  canvas.height = first.height;
  const context = canvas.getContext('2d');
  if (!context) throw new DriverError('INTERNAL_ERROR', 'Video encoder is unavailable');
  const stream = canvas.captureStream(fps);
  try {
    const recorder = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp8' });
    const chunks: Blob[] = [];
    const completed = new Promise<Blob>((resolve, reject) => {
      recorder.addEventListener('dataavailable', event => { if (event.data.size) chunks.push(event.data); });
      recorder.addEventListener('stop', () => resolve(new Blob(chunks)), { once: true });
      recorder.addEventListener('error', () => reject(new Error('Video encoding failed')), { once: true });
    });
    const paintFrames = async () => {
      try {
        for (const frame of frames) {
          context.putImageData(new ImageData(Uint8ClampedArray.from(frame.rgba), frame.width, frame.height), 0, 0);
          await new Promise<void>(resolve => setTimeout(resolve, 1000 / fps));
        }
      } finally {
        if (recorder.state !== 'inactive') recorder.stop();
      }
    };
    recorder.start();
    const [blob] = await Promise.all([completed, paintFrames()]);
    if (blob.size === 0) throw new DriverError('INTERNAL_ERROR', 'Video encoder returned an empty clip');
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    for (const track of stream.getTracks()) track.stop();
  }
}
