import { execFileSync } from 'node:child_process';
import type { KeyStore } from './codec.js';

// Use libsecret directly via GI. A failed secret-tool lookup alone cannot
// reliably distinguish a missing item from a locked collection.
const script = `
import sys, gi
gi.require_version("Secret", "1")
from gi.repository import Secret
service = Secret.Service.get_sync(Secret.ServiceFlags.OPEN_SESSION, None)
collection = Secret.Collection.for_alias_sync(service, "default", Secret.CollectionFlags.NONE, None)
if not collection or collection.get_locked():
    raise RuntimeError()
attrs = {"application": "org.browsen.vault.v1", "account": "master"}
items = collection.search_sync(None, attrs, Secret.SearchFlags.ALL, None)
if len(items) > 1:
    raise RuntimeError()
if items:
    item = items[0]
    if item.get_locked() or not item.load_secret_sync(None):
        raise RuntimeError()
    print(item.get_secret().get_text())
elif sys.argv[1] == "create":
    value = Secret.Value.new(sys.stdin.read(), -1, "text/plain")
    Secret.Item.create_sync(collection, None, attrs, "Browsen", value, Secret.ItemCreateFlags.NONE, None)
else:
    print("ABSENT")
`;

function run(operation: string, input = ''): string {
  return execFileSync('/usr/bin/python3', ['-I', '-c', script, operation], {
    input, encoding: 'utf8', stdio: 'pipe', timeout: 15_000, maxBuffer: 4096,
  }).trim();
}

export const libsecret: KeyStore = {
  load() {
    const value = run('load');
    return value === 'ABSENT' ? null : value;
  },
  create(key) { run('create', key); },
};
