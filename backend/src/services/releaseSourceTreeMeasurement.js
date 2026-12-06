'use strict';

// Measures a caller-supplied, quiescent source tree. The digest is evidence of
// files observed during this call, not proof of code loaded by a process.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { TextDecoder } = require('node:util');

function sameVersion(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode &&
    a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

function measureSourceTree(root) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || fs.realpathSync(root) !== root) {
    throw new Error('source root must be canonical and absolute');
  }
  const hash = crypto.createHash('sha256');
  hash.update('getprio-source-tree-v1\0');
  let count = 0;
  let total = 0;
  function entry(relative, kind, mode, bytes = Buffer.alloc(0)) {
    const name = Buffer.from(relative, 'utf8');
    const header = Buffer.alloc(13);
    header.writeUInt8(kind, 0);
    header.writeUInt32BE(name.length, 1);
    header.writeUInt32BE(mode & 0o777, 5);
    header.writeUInt32BE(bytes.length, 9);
    hash.update(header).update(name).update(bytes);
  }
  function visit(absolute, relative) {
    const before = fs.lstatSync(absolute);
    if (before.isSymbolicLink()) throw new Error('source symlink refused');
    if (before.isDirectory()) {
      entry(relative, 1, before.mode);
      const names = fs.readdirSync(absolute, { encoding: 'buffer' }).sort(Buffer.compare);
      const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
      for (const raw of names) {
        let name;
        try { name = decoder.decode(raw); } catch { throw new Error('invalid source filename'); }
        if (!Buffer.from(name, 'utf8').equals(raw)) throw new Error('invalid source filename');
        visit(path.join(absolute, name), relative ? `${relative}/${name}` : name);
      }
      if (!sameVersion(before, fs.lstatSync(absolute))) throw new Error('source directory changed');
      return;
    }
    if (!before.isFile() || before.nlink !== 1 || before.size > 8 * 1024 * 1024) throw new Error('unsafe source file');
    count += 1;
    total += before.size;
    if (count > 10000 || total > 64 * 1024 * 1024) throw new Error('source tree exceeds limits');
    const fd = fs.openSync(absolute, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const opened = fs.fstatSync(fd);
      if (!sameVersion(before, opened)) throw new Error('source file changed');
      const bytes = fs.readFileSync(fd);
      if (bytes.length !== opened.size || !sameVersion(opened, fs.fstatSync(fd)) || !sameVersion(opened, fs.lstatSync(absolute))) {
        throw new Error('source file changed');
      }
      entry(relative, 2, opened.mode, bytes);
    } finally {
      fs.closeSync(fd);
    }
  }
  visit(root, '');
  return { algorithm: 'getprio-source-tree-v1-sha256', digest: hash.digest('hex'), files: count };
}

module.exports = { measureSourceTree };
