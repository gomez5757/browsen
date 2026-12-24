import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix } from 'node:path';

export const HOST_NAME = 'com.browsen.native_host';
const vendors = {
  darwin: { chrome: 'Google/Chrome', chromium: 'Chromium', brave: 'BraveSoftware/Brave-Browser',
    edge: 'Microsoft Edge', firefox: 'Mozilla' },
  linux: { chrome: 'google-chrome', chromium: 'chromium', brave: 'BraveSoftware/Brave-Browser',
    edge: 'microsoft-edge', firefox: '' },
};
export type PosixBrowser = keyof typeof vendors.linux;

export function manifestLocation(browser: PosixBrowser, platform = process.platform, home = homedir()) {
  if (platform !== 'linux' && platform !== 'darwin') throw new Error('Unsupported POSIX platform');
  if (!posix.isAbsolute(home) || /[\0\r\n]/.test(home)) throw new Error('Invalid home directory');
  const directory = platform === 'linux' && browser === 'firefox'
    ? posix.join(home, '.mozilla/native-messaging-hosts')
    : posix.join(home, platform === 'darwin' ? 'Library/Application Support' : '.config',
      vendors[platform][browser], 'NativeMessagingHosts');
  return posix.join(directory, HOST_NAME + '.json');
}

const packages = {
  chrome: ['google-chrome', 'com.google.Chrome'], chromium: ['chromium', 'org.chromium.Chromium'],
  brave: ['brave', 'com.brave.Browser'], edge: ['microsoft-edge', 'com.microsoft.Edge'],
  firefox: ['firefox', 'org.mozilla.firefox'],
} as const;

export function detectConfinement(browser: PosixBrowser, platform = process.platform,
  env = process.env, exists = existsSync, home = homedir()) {
  if (platform !== 'linux') return;
  const [snap, flatpak] = packages[browser];
  if (env.SNAP_NAME === snap || env.SNAP?.startsWith('/snap/' + snap + '/') || exists('/snap/bin/' + snap)) return 'Snap';
  if (env.FLATPAK_ID === flatpak || exists('/var/lib/flatpak/app/' + flatpak) ||
      exists(posix.join(home, '.local/share/flatpak/app', flatpak))) return 'Flatpak';
}
