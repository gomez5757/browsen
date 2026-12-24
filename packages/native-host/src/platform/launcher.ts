import { posix } from 'node:path';

export function posixLauncher(node: string, entry: string) {
  function quote(path: string) {
    if (!posix.isAbsolute(path) || /[\0\r\n]/.test(path)) throw new Error('Invalid absolute executable path');
    return "'" + path.replaceAll("'", "'\\''") + "'";
  }
  return '#!/bin/sh\nexec ' + quote(node) + ' ' + quote(entry) + ' "$@"\n';
}
