'use strict';

// This helper is deliberately unmounted. The caller must authenticate the PM2
// inherited environment and keep writers frozen throughout the release.
const fs = require('node:fs');
const path = require('node:path');
const { effectiveEnvironment } = require('./production-deploy-preflight.cjs');

function readProtectedFile(file, rootUid, parse) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.uid !== rootUid || info.nlink !== 1 || (info.mode & 0o077) !== 0 || info.size > 1024 * 1024) throw new Error('Unsafe environment file');
    return parse(fs.readFileSync(fd, 'utf8'));
  } finally { fs.closeSync(fd); }
}

function measureEffectiveEnvironment(root, inherited, parse, rootUid = 0) {
  if (!path.isAbsolute(root) || typeof parse !== 'function' || !inherited || typeof inherited !== 'object' || Array.isArray(inherited)) throw new Error('Invalid environment measurement');
  // The caller must separately authenticate ancestors and pin the dotenv parser.
  for (const directory of [root, path.join(root, 'backend')]) {
    const info = fs.lstatSync(directory);
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== rootUid || (info.mode & 0o022) !== 0 || fs.realpathSync(directory) !== directory) throw new Error('Unsafe environment directory');
  }
  const names = ['.env', 'backend/.env', '.env.local', 'backend/.env.local'];
  const values = names.map((name) => readProtectedFile(path.join(root, name), rootUid, parse));
  return effectiveEnvironment(inherited, values);
}
module.exports = { measureEffectiveEnvironment };
