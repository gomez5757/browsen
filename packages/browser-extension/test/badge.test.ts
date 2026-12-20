import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

it('shows a green dot while agents work, and "!" first while Browsen needs the user', async () => {
  const badge = { text: '', color: '' };
  vi.stubGlobal('chrome', { action: {
    setBadgeText: vi.fn(async ({ text }: { text: string }) => { badge.text = text; }),
    setBadgeBackgroundColor: vi.fn(async ({ color }: { color: string }) => { badge.color = color; }),
  } });
  const { showBadge } = await import('../src/mv3/user-io.js');
  await showBadge({ working: true });
  expect(badge).toEqual({ text: '●', color: '#16a34a' });
  await showBadge({ handover: true });
  expect(badge).toEqual({ text: '!', color: '#d93025' });
  await showBadge({ handover: false });
  expect(badge).toEqual({ text: '●', color: '#16a34a' });
  await showBadge({ working: false });
  expect(badge.text).toBe('');
});
