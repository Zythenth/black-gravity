import fs, { statSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import type { TestContext } from 'node:test';

const mockDevice = 1n;
// Include the real device in the synthetic inode so the fixture does not
// alias unrelated real objects when the runner's temp directory is mounted.
const mockInode = (dev: bigint, ino: bigint) => (dev << 64n) | ino;

export function directMountEntry(name: string, mountId = '1') {
  const stat = statSync(name, { bigint: true });
  return { device: '0:1', inode: String(mockInode(stat.dev, stat.ino)), mountId, directory: stat.isDirectory() };
}

export function directMountLayout() {
  return '1 99 0:1 / / rw - ext4 fixture rw\n';
}

// Use unchanged fixture objects and the runtime's real descriptor identity;
// only the synthetic mount inventory, devices, and corresponding mount IDs are mocked.
export function mockBwrapMounts(t: TestContext, layout = directMountLayout,
  mountId: (name: string) => string = () => '1') {
  const originalRead = fs.readFileSync;
  const originalLink = fs.readlinkSync;
  const read = t.mock.method(fs, 'readFileSync', (file: Parameters<typeof originalRead>[0], options?: unknown) => {
    if (file === '/proc/self/mountinfo') return layout();
    if (typeof file === 'string' && /^\/proc\/self\/fdinfo\/\d+$/.test(file)) {
      const target = originalLink(file.replace('/fdinfo/', '/fd/'));
      return `mnt_id:\t${mountId(target)}\n`;
    }
    return Reflect.apply(originalRead, fs, [file, options]);
  });
  const nativeFstat = fs.fstatSync;
  const nativeLstat = fs.lstatSync;
  const sameDevice = <T extends { dev: number | bigint; ino: number | bigint } | undefined>(stat: T) => {
    if (stat && typeof stat.dev === 'bigint' && typeof stat.ino === 'bigint') {
      stat.ino = mockInode(stat.dev, stat.ino);
      stat.dev = mockDevice;
    }
    return stat;
  };
  const fstat = t.mock.method(fs, 'fstatSync', (...args: Parameters<typeof nativeFstat>) =>
    sameDevice(Reflect.apply(nativeFstat, fs, args)));
  const lstat = t.mock.method(fs, 'lstatSync', (...args: Parameters<typeof nativeLstat>) => {
    const stat = Reflect.apply(nativeLstat, fs, args);
    // Keep the real sync/async identity checks for scratch cleanup intact.
    return String(args[0]).includes('/black-gravity-scratch-') ? stat : sameDevice(stat);
  });
  syncBuiltinESMExports();
  t.after(() => { read.mock.restore(); fstat.mock.restore(); lstat.mock.restore(); syncBuiltinESMExports(); });
}
