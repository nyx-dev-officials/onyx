'use strict';

/**
 * Build the onyx_core addon without guessing where Node's headers live.
 *
 * Resolution order for the headers (must contain node_api.h):
 *   1. NODE_INCLUDE_DIR, when set and valid
 *   2. the vendored cache in native/.headers
 *   3. an existing node-gyp dev dir (LOCALAPPDATA or ~/.cache)
 *   4. a fresh download from nodejs.org into native/.headers
 *
 * The import library is resolved next to the headers, in the version root's
 * win-x64 directory, or downloaded alongside the headers. Both paths are then
 * passed to CMake explicitly, so the configure step never has to probe.
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const https = require('https');
const os = require('os');
const path = require('path');

const root = path.join(__dirname, '..');
const version = process.versions.node;
const vendorRoot = path.join(root, 'native', '.headers');
const vendorVersionRoot = path.join(vendorRoot, `node-v${version}`);

function log(...args) {
  console.log('[native]', ...args);
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch (_) {
    return false;
  }
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch (_) {
    return false;
  }
}

/** Returns directories named `node` that contain node_api.h, depth-limited. */
function findHeaderDirs(start, maxDepth = 5) {
  const found = [];
  const seen = new Set();
  const walk = (dir, depth) => {
    if (depth > maxDepth || seen.has(dir) || !isDir(dir)) return;
    seen.add(dir);
    if (path.basename(dir) === 'node' && isFile(path.join(dir, 'node_api.h'))) {
      found.push(dir);
      return;
    }
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) walk(path.join(dir, entry.name), depth + 1);
    }
  };
  walk(start, 0);
  return found;
}

function headerCandidates() {
  const list = [];
  if (process.env.NODE_INCLUDE_DIR) list.push(process.env.NODE_INCLUDE_DIR);
  if (process.env.NODE_GYP_DEV_DIR) list.push(process.env.NODE_GYP_DEV_DIR);
  list.push(vendorVersionRoot);
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) list.push(path.join(localAppData, 'node-gyp', 'Cache'));
  list.push(path.join(os.homedir(), '.cache', 'node-gyp'));
  list.push(path.join(os.homedir(), 'AppData', 'Local', 'node-gyp', 'Cache'));
  return list.filter(Boolean);
}

function resolveHeaders() {
  for (const candidate of headerCandidates()) {
    if (isFile(path.join(candidate, 'node_api.h'))) return candidate;
    if (isDir(candidate)) {
      const matches = findHeaderDirs(candidate);
      if (matches.length) return matches.sort().pop();
    }
  }
  return null;
}

function resolveNodeLib(headerDir) {
  if (process.env.NODE_LIB && isFile(process.env.NODE_LIB)) return process.env.NODE_LIB;
  let dir = path.resolve(headerDir);
  const probes = [];
  for (let i = 0; i < 4; i += 1) {
    probes.push(path.join(dir, 'node.lib'));
    probes.push(path.join(dir, 'win-x64', 'node.lib'));
    dir = path.dirname(dir);
  }
  for (const probe of probes) {
    if (isFile(probe)) return probe;
  }
  return null;
}

function download(url, dest, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 6) {
      reject(new Error(`too many redirects for ${url}`));
      return;
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const request = https.get(
      url,
      { headers: { 'User-Agent': 'onyx-build' } },
      (response) => {
        if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
          response.resume();
          download(response.headers.location, dest, redirects + 1).then(resolve, reject);
          return;
        }
        if (response.statusCode !== 200) {
          response.resume();
          reject(new Error(`${url} -> HTTP ${response.statusCode}`));
          return;
        }
        const file = fs.createWriteStream(dest);
        response.pipe(file);
        file.on('finish', () => file.close(() => resolve(dest)));
        file.on('error', (err) => {
          file.destroy();
          reject(err);
        });
      },
    );
    request.on('error', reject);
  });
}

function extract(tarGz, dest) {
  fs.mkdirSync(dest, { recursive: true });
  try {
    execFileSync('tar', ['-xzf', tarGz, '-C', dest], { stdio: 'inherit' });
  } catch (err) {
    throw new Error(
      `could not extract ${tarGz} (tar is required; Windows 10+ ships one): ${err.message}`,
    );
  }
}

async function fetchToolchain() {
  const base = `https://nodejs.org/download/release/v${version}`;
  const tarball = path.join(vendorRoot, `node-v${version}-headers.tar.gz`);
  log(`downloading Node ${version} headers`);
  await download(`${base}/node-v${version}-headers.tar.gz`, tarball);
  extract(tarball, vendorRoot);
  try {
    fs.rmSync(tarball, { force: true });
  } catch (_) {}

  const headerDir = path.join(vendorVersionRoot, 'include', 'node');
  if (!isFile(path.join(headerDir, 'node_api.h'))) {
    throw new Error(`headers were extracted but node_api.h is missing in ${headerDir}`);
  }

  let nodeLib = resolveNodeLib(headerDir);
  if (!nodeLib) {
    nodeLib = path.join(vendorVersionRoot, 'win-x64', 'node.lib');
    log('downloading win-x64/node.lib');
    await download(`${base}/win-x64/node.lib`, nodeLib);
  }
  return { headerDir, nodeLib };
}

function run(command, args) {
  log(`${command} ${args.join(' ')}`);
  execFileSync(command, args, { stdio: 'inherit', cwd: root });
}

async function main() {
  if (process.platform !== 'win32') {
    console.error('[native] the addon is Windows-only (MSVC + Win32 APIs)');
    process.exit(1);
  }

  let headerDir = resolveHeaders();
  let nodeLib = headerDir ? resolveNodeLib(headerDir) : null;

  if (!headerDir || !nodeLib) {
    const fetched = await fetchToolchain();
    headerDir = fetched.headerDir;
    nodeLib = fetched.nodeLib;
  }

  log('headers:', headerDir);
  log('node lib:', nodeLib);

  run('cmake', [
    '-S',
    'native',
    '-B',
    'native/build',
    '-A',
    'x64',
    `-DNODE_INCLUDE_DIR=${headerDir}`,
    `-DNODE_LIB=${nodeLib}`,
  ]);
  run('cmake', ['--build', 'native/build', '--config', 'Release', '--parallel']);
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[native] build failed:', err && err.stack ? err.stack : err);
    process.exit(1);
  });
}

module.exports = { findHeaderDirs, resolveHeaders, resolveNodeLib, headerCandidates };
