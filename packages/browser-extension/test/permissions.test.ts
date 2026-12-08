import { afterEach, expect, it, vi } from 'vitest';
import { approvalSource, isDelicate, readLevel, updatePermission, type Level } from '../src/mv3/permissions.js';

afterEach(() => vi.unstubAllGlobals());

it('defaults to asking about delicate actions and allows only the popup to lower the level', async () => {
  const saved: { permissionLevel?: Level } = {};
  vi.stubGlobal('chrome', { storage: { local: { get: async () => ({ ...saved }), set: async (value: object) => Object.assign(saved, value) } } });
  await expect(readLevel()).resolves.toBe('ask_sensitive');
  await expect(updatePermission('ask_all', false)).resolves.toBe('ask_all');
  await expect(updatePermission('no_ask', false)).rejects.toThrow('PERMISSION_LOWERING_REQUIRES_POPUP');
  await expect(updatePermission('no_ask', true)).resolves.toBe('no_ask');
});

it.each([
  ['PÁGAR factura', 'button'], ['Volver y CONFIRMAR', 'button'], ['Delete item', 'link'],
  ['Sign here', 'link'], ['Tramítar', 'button'],
])('treats %s on a %s as delicate', (name, role) => {
  expect(isDelicate(role, name)).toBe(true);
});

it('detects native submissions and leaves ordinary controls alone', () => {
  expect(isDelicate('button', 'Siguiente', true)).toBe(true);
  expect(isDelicate('textbox', '', true)).toBe(true);
  expect(isDelicate('textbox', 'Enviar correo')).toBe(false);
  expect(isDelicate('button', 'Siguiente')).toBe(false);
  expect(isDelicate('button', 'Display options')).toBe(false);
  expect(isDelicate('link', 'Design')).toBe(false);
});

it.each(['127.0.0.1', '[::1]', 'localhost', 'a.b.localhost'])('skips confirmation on %s at the default level only and enforces read-only', host => {
  const url = `http://${host}:8080/`;
  expect(approvalSource('ask_sensitive', url, true, false)).toBe('loopback');
  expect(approvalSource('ask_all', url, true, false)).toBe('user');
  expect(() => approvalSource('read_only', url, true, true)).toThrow('ACTION_NOT_ALLOWED');
});

it('enforces every permission level on a remote site and recognises schedule approval', () => {
  const url = 'https://localhost.example.test';
  expect(approvalSource('ask_all', url, false, false)).toBe('user');
  expect(approvalSource('ask_sensitive', url, true, false)).toBe('user');
  expect(approvalSource('ask_sensitive', url, false, false)).toBe('level');
  expect(approvalSource('no_ask', url, true, false)).toBe('level');
  expect(approvalSource('ask_all', url, true, true)).toBe('schedule');
  expect(approvalSource('ask_all', 'http://localhost', true, true)).toBe('schedule');
});
