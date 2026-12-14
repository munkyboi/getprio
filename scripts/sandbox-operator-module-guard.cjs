'use strict';

// Privileged callers authenticate the checkout before starting either child.
const M = require('node:module');
const path = require('node:path');
const allowed = ['backend','scripts','database','node_modules'].map(x => path.resolve(process.cwd(), x));
const original = M._resolveFilename;
M._resolveFilename = function (...args) {
  const result = original.apply(this, args);
  if (typeof result !== 'string') throw new Error('Invalid module');
  if (result.startsWith('node:') || M.builtinModules.includes(result)) return result;
  if (!path.isAbsolute(result) || !allowed.some(root => result.startsWith(root + path.sep))) throw new Error('Invalid module');
  return result;
};
