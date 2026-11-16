#!/usr/bin/env node
// Puts the MuPDF engine with secure random numbers in place of the published one, and checks that it is there.
//
// The npm package "mupdf" 1.28.6 seeds the random numbers behind the keys of a password-protected PDF from the
// clock (MuPDF's source/fitz/random.c in its WebAssembly build), so those keys can be found from the time a file
// was saved. vendor/mupdf-1.28.6-secure-random holds the same engine built from the same MuPDF source with
// patches/mupdf/1.28.6-random-getentropy.patch: its random numbers come from crypto.getRandomValues.
// scripts/build-mupdf-engine.sh rebuilds those two files from source.
//
//   node scripts/mupdf-engine.mjs                 after every install (postinstall): replace the published files
//   node scripts/mupdf-engine.mjs --check         before a build: refuse to build with the published engine
//   node scripts/mupdf-engine.mjs --check-built   after a build: the engine in out/ is the secure one
import console from 'node:console';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const VERSION = '1.28.6';
const VENDOR = join(ROOT, 'vendor', `mupdf-${VERSION}-secure-random`);
const DIST = join(ROOT, 'node_modules', 'mupdf', 'dist');
export const ENGINE_FILES = {
  'mupdf-wasm.wasm': {
    published: '931bc5fd7bda904582289e4f1428d0c89d95a90d2bba0be99a773cdbb446e027',
    secure: '7e55b4fd92362e0ff51cf5be07d2ea874cfa231bf03f79c2f951d6e72b248159',
  },
  'mupdf-wasm.js': {
    published: '44048fd1374dc17677947d8434338d0620f9e2581ab5f371904a931388dc531b',
    secure: '189fd3619ff8a4e539721bc804f3ede35ef7659c464cfe0684691e50056bb629',
  },
};

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const fail = (message) => {
  console.error(`mupdf engine: ${message}`);
  process.exit(1);
};

function checkBuilt() {
  const assets = join(ROOT, 'out', 'renderer', 'assets');
  const built = existsSync(assets)
    ? readdirSync(assets).filter((name) => /^mupdf-wasm.*\.wasm$/.test(name))
    : [];
  if (built.length === 0) fail('no engine in out/renderer/assets: build first');
  for (const name of built) {
    if (sha(readFileSync(join(assets, name))) !== ENGINE_FILES['mupdf-wasm.wasm'].secure)
      fail(`out/renderer/assets/${name} is not the secure engine`);
  }
  console.log(
    `mupdf engine: the built application carries the secure engine (${built.join(', ')})`,
  );
}

function install(check) {
  const pkg = join(ROOT, 'node_modules', 'mupdf', 'package.json');
  if (!existsSync(pkg)) fail('node_modules/mupdf is missing: run npm install first');
  const installed = JSON.parse(readFileSync(pkg, 'utf8')).version;
  if (installed !== VERSION)
    fail(
      `mupdf ${installed} is installed, but the secure engine is made for ${VERSION}. Rebuild it for the new ` +
        'version with scripts/build-mupdf-engine.sh, prove it with scripts/mupdf-engine-probe.mjs and update this script.',
    );
  for (const [name, want] of Object.entries(ENGINE_FILES)) {
    const own = readFileSync(join(VENDOR, name));
    if (sha(own) !== want.secure)
      fail(`vendor/mupdf-${VERSION}-secure-random/${name} is not the secure engine file`);
    const target = join(DIST, name);
    const now = sha(readFileSync(target));
    // The package also carries compressed copies; they must not keep the published engine either.
    const compressed = `${target}.br`;
    const compressedOk =
      !existsSync(compressed) ||
      sha(brotliDecompressSync(readFileSync(compressed))) === want.secure;
    if (now === want.secure && compressedOk) continue;
    if (check)
      fail(
        `${name} in node_modules/mupdf is not the secure engine: run npm install (or this script without --check)`,
      );
    if (now !== want.published && now !== want.secure)
      fail(`${name} in node_modules/mupdf is neither the published file nor the secure one`);
    copyFileSync(join(VENDOR, name), target);
    if (existsSync(compressed))
      writeFileSync(
        compressed,
        brotliCompressSync(own, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }),
      );
    console.log(`mupdf engine: ${name} replaced with the secure build`);
  }
  if (check) console.log('mupdf engine: the secure engine is in place');
}

if (process.argv.includes('--check-built')) checkBuilt();
else install(process.argv.includes('--check'));
