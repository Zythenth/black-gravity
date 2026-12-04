import assert from 'node:assert/strict';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';

// A temporary alias in this logon session. Access to the physical copy is
// still decided by ProcessContainer; this does not change any ACL.
export function taskDrive(koffi) {
  const kernel = koffi.load('kernel32.dll');
  const query = kernel.func('uint32_t QueryDosDeviceW(str16 name, void *buffer, uint32_t characters)');
  const define = kernel.func('int DefineDosDeviceW(uint32_t flags, str16 name, str16 target)');
  const lastError = kernel.func('uint32_t GetLastError()');
  const rawNoBroadcast = 0x0001 | 0x0008;
  const exactRemove = 0x0002 | 0x0004;

  function targets(letter) {
    const buffer = Buffer.alloc(32768 * 2);
    const length = query(letter, buffer, buffer.length / 2);
    if (length) return buffer.subarray(0, length * 2).toString('utf16le').split('\0').filter(Boolean);
    const error = lastError();
    if (error === 2) return [];
    throw new Error(`QueryDosDeviceW(${letter}): Win32 ${error}`);
  }

  return async (work, action) => {
    const physical = await realpath(work);
    assert.match(physical, /^[a-z]:\\/i);
    assert.match(path.basename(physical), /^black-gravity-copy-/);
    const letters = [...'ZYXWVUTSRQPONMLKJIHGFED'].map(letter => `${letter}:`);
    const letter = letters.find(candidate => targets(candidate).length === 0);
    if (!letter) throw new Error('No unused DOS drive letter for the disposable task copy');
    const alias = `${letter}\\`;
    const target = `\\??\\${physical}`;
    if (!define(rawNoBroadcast, letter, target)) throw new Error(`DefineDosDeviceW(${letter}): Win32 ${lastError()}`);
    const verify = async () => {
      assert.deepEqual(targets(letter), [target], 'The task alias was missing or stacked');
      const [expected, observed] = await Promise.all([stat(physical, { bigint: true }), stat(alias, { bigint: true })]);
      assert.ok(expected.ino && expected.ino === observed.ino && expected.dev === observed.dev,
        'The task alias did not resolve to the owned copy');
    };
    try {
      await verify();
      const result = await action(alias);
      await verify();
      return result;
    } finally {
      if (!define(rawNoBroadcast | exactRemove, letter, target)) {
        throw new Error(`Remove task alias ${letter}: Win32 ${lastError()}`);
      }
      assert.ok(!targets(letter).includes(target), 'The task alias remained after exact cleanup');
    }
  };
}
