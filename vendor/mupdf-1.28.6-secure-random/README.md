# MuPDF 1.28.6 engine with secure random numbers

Garnet PDF uses MuPDF's WebAssembly engine from the npm package `mupdf` 1.28.6, with one change.

In the published package MuPDF seeds the random numbers behind the keys, salts and IVs of a password-protected PDF
from the clock (`source/fitz/random.c`, `getentropy_fallback`, used for every WebAssembly build). The keys of a
protected file can then be found from the time it was saved, without the password.

`patches/mupdf/1.28.6-random-getentropy.patch` makes the WebAssembly build take its random numbers from
`getentropy()`, which Emscripten backs with `crypto.getRandomValues` (or Node's crypto module), and stop with an
error instead of falling back to the clock. Changed 15 November 2026.

The two files here are MuPDF 1.28.6 built with that patch by `scripts/build-mupdf-engine.sh`, the way MuPDF
builds its own package (Emscripten 4.0.8). The same steps without the patch give files byte for byte identical to
the npm package. `scripts/mupdf-engine.mjs` puts these files in place of the published ones after every install
and refuses to build without them; `scripts/mupdf-engine-probe.mjs` shows the difference: two password-protected
saves made at the same clock time get the same keys with the published engine and different keys with this one.

| File | SHA-256 |
| --- | --- |
| mupdf-wasm.wasm | 7e55b4fd92362e0ff51cf5be07d2ea874cfa231bf03f79c2f951d6e72b248159 |
| mupdf-wasm.js | 189fd3619ff8a4e539721bc804f3ede35ef7659c464cfe0684691e50056bb629 |
| published mupdf-wasm.wasm (replaced) | 931bc5fd7bda904582289e4f1428d0c89d95a90d2bba0be99a773cdbb446e027 |
| published mupdf-wasm.js (replaced) | 44048fd1374dc17677947d8434338d0620f9e2581ab5f371904a931388dc531b |

MuPDF is copyright Artifex Software, Inc., under the GNU Affero General Public License, version 3 or later.
Source: https://github.com/ArtifexSoftware/mupdf (tag 1.28.6).
