import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { mxc } from '../src/mxc-pin.ts';

const destination = fileURLToPath(new URL('../plugin/mxc/', import.meta.url));
const maxTarBytes = 128 * 1024 * 1024;
const assets = [mxc.exe, mxc.license];

async function readBounded(file, maxBytes) {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.size > maxBytes) throw new Error(`Invalid file or size: ${file}`);
  const handle = await open(file, 'r');
  try {
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) throw new Error(`File size changed: ${file}`);
    return bytes.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

function licenseText(bytes) {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes).replaceAll('\r\n', '\n');
  if (![Buffer.byteLength(text), Buffer.byteLength(text.replaceAll('\n', '\r\n'))].includes(mxc.license.bytes) ||
      !/^\s*#*\s*(?:The )?MIT License\b/i.test(text) || !text.includes('Copyright (c) Microsoft Corporation') ||
      !text.includes('Permission is hereby granted') || !text.includes('THE SOFTWARE IS PROVIDED "AS IS"')) {
    throw new Error('MXC MIT license does not match the expected notice');
  }
  return text;
}

export async function verifyInstalledMxc() {
  const dir = path.resolve(destination);
  if (!(await lstat(dir)).isDirectory() || path.relative(dir, await realpath(dir))) throw new Error('Unsafe plugin/mxc directory');
  const entries = await readdir(dir);
  if (entries.length !== assets.length || entries.some(name => !assets.some(asset => asset.name === name))) {
    throw new Error('plugin/mxc does not contain exactly the two pinned release files');
  }
  const exe = await readBounded(path.join(dir, mxc.exe.name), mxc.exe.bytes);
  if (exe.length !== mxc.exe.bytes || createHash('sha256').update(exe).digest('hex') !== mxc.exe.sha256) {
    throw new Error('Bundled MXC executable does not match its pinned SHA-256');
  }
  return licenseText(await readBounded(path.join(dir, mxc.license.name), 2 * mxc.license.bytes));
}

async function download() {
  const response = await fetch(mxc.url, { redirect: 'error', signal: AbortSignal.timeout(120000) });
  if (!response.ok || !response.body) throw new Error(`MXC download failed: HTTP ${response.status}`);
  const result = Buffer.alloc(mxc.bytes);
  let offset = 0;
  for await (const chunk of response.body) {
    if (offset + chunk.length > result.length) throw new Error('MXC download exceeded the pinned size');
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result.subarray(0, offset);
}

function tarString(field) {
  const end = field.indexOf(0);
  if (end >= 0 && field.subarray(end).some(byte => byte !== 0)) throw new Error('Malformed MXC tar string');
  return new TextDecoder('utf-8', { fatal: true }).decode(end < 0 ? field : field.subarray(0, end));
}

function tarNumber(field) {
  const text = field.toString('latin1').replace(/[\0 ]+$/, '').trimStart();
  if (!/^[0-7]+$/.test(text)) throw new Error('Malformed MXC tar number');
  return Number.parseInt(text, 8);
}

function extract(archive) {
  if (archive.length !== mxc.bytes || 'sha512-' + createHash('sha512').update(archive).digest('base64') !== mxc.integrity) {
    throw new Error('MXC tarball size or SHA-512 does not match the official pin');
  }
  const tar = gunzipSync(archive, { maxOutputLength: maxTarBytes });
  const seen = new Set();
  const found = new Map();
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) {
      if (tar.length % 512 || tar.length - offset < 1024 || tar.subarray(offset).some(byte => byte !== 0) ||
          found.size !== assets.length) throw new Error('Invalid MXC tar terminator or missing required files');
      return found;
    }
    const sum = header.reduce((total, byte, index) => total + (index >= 148 && index < 156 ? 32 : byte), 0);
    if (sum !== tarNumber(header.subarray(148, 156)) ||
        !['ustar\0', 'ustar '].includes(header.toString('latin1', 257, 263))) throw new Error('Malformed MXC tar header');
    const type = header[156];
    const directory = type === 53;
    const prefix = tarString(header.subarray(345, 500));
    const name = (prefix ? prefix + '/' : '') + tarString(header.subarray(0, 100));
    const entry = directory ? name.replace(/\/$/, '') : name;
    const key = entry.toLowerCase();
    if ((!directory && type !== 0 && type !== 48) || tarString(header.subarray(157, 257)) ||
        (entry !== 'package' && !entry.startsWith('package/')) || (!directory && entry === 'package') ||
        entry.split('/').some(part => !part || part === '.' || part === '..' || /[\\:\x00-\x1f\x7f]/.test(part)) ||
        seen.has(key)) throw new Error('Unexpected MXC tar entry');
    seen.add(key);
    const size = tarNumber(header.subarray(124, 136));
    const start = offset + 512;
    offset = start + Math.ceil(size / 512) * 512;
    if (!Number.isSafeInteger(size) || offset > tar.length || (directory && size !== 0)) throw new Error('Invalid MXC tar entry size');
    const asset = assets.find(value => value.path === entry);
    if (!asset) continue;
    if (directory || size !== asset.bytes) throw new Error(`Invalid size or type: ${asset.path}`);
    const bytes = tar.subarray(start, start + size);
    if (asset === mxc.exe && createHash('sha256').update(bytes).digest('hex') !== mxc.exe.sha256) {
      throw new Error('Extracted MXC executable does not match its pinned SHA-256');
    }
    if (asset === mxc.license) licenseText(bytes);
    found.set(asset.name, bytes);
  }
  throw new Error('Truncated MXC tar');
}

async function main(args) {
  let check = false, tarball;
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--check' && !check) check = true;
    else if (args[index] === '--tarball' && tarball === undefined && args[index + 1] && !args[index + 1].startsWith('--')) tarball = args[++index];
    else throw new Error('Usage: node scripts/extract-mxc.mjs [--check] [--tarball <file>]');
  }
  const files = extract(tarball ? await readBounded(tarball, mxc.bytes) : await download());
  if (check) {
    if (await verifyInstalledMxc() !== licenseText(files.get(mxc.license.name))) throw new Error('Bundled MXC license differs from the official tarball');
    return;
  }
  await mkdir(destination, { recursive: true });
  const dir = path.resolve(destination);
  if (!(await lstat(dir)).isDirectory() || path.relative(dir, await realpath(dir))) throw new Error('Unsafe plugin/mxc directory');
  for (const [name, bytes] of files) {
    const temporary = path.join(dir, name + '.' + randomUUID() + '.tmp');
    try {
      await writeFile(temporary, bytes, { flag: 'wx', mode: 0o644 });
      await rename(temporary, path.join(dir, name));
    } finally {
      await rm(temporary, { force: true });
    }
  }
}

if (process.argv[1] && path.relative(process.argv[1], fileURLToPath(import.meta.url)) === '') {
  await main(process.argv.slice(2));
}
