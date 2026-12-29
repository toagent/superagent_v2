'use strict';
const fs = require('node:fs'),
  os = require('node:os'),
  path = require('node:path');

const within = (child, parent) => {
  const r = path.relative(parent, child);
  return r !== '..' && !r.startsWith('../') && !path.isAbsolute(r);
};
function resolvePath(file) {
  let cursor = file;
  const tail = [];
  while (!fs.existsSync(cursor)) {
    tail.unshift(path.basename(cursor));
    const parent = path.dirname(cursor);
    if (parent === cursor) return file;
    cursor = parent;
  }
  return path.join(fs.realpathSync(cursor), ...tail);
}
const homeOf = env => env.HOME || os.homedir();
const saHome = env => env.SUPERAGENT_HOME || path.join(homeOf(env), '.superagent');
const scratchRoot = (env = process.env) => path.resolve(saHome(env), 'scratch');
const scratchRoots = (env = process.env) => [scratchRoot(env)];
const canonicalRoot = root => path.join(resolvePath(path.dirname(root)), path.basename(root));
const isScratchPath = file => {
  if (!file) return false;
  const root = scratchRoot();
  return within(file, root) || within(file, canonicalRoot(root));
};
const engineProbeRoot = () => {
  const root = scratchRoot(),
    probes = path.join(root, '.engine-probes');
  if ([root, probes].some(dir => fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() === false))
    throw new Error('engine probe root invalid');
  return probes;
};

module.exports = {
  scratchRoot,
  scratchRoots,
  isScratchPath,
  engineProbeRoot,
};
