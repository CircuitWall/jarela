// Rules for what the npm tarball must not ship inside `.next/standalone/`.
// Mirrors the `files` exclusions in package.json; used by check-npm-package.mjs.

// Wasm the runtime loads from disk. Baileys core is the Rust/WebAssembly core of
// Baileys (Noise, Signal, binary protocol), so the WhatsApp bridge cannot start
// without these two files. @whiskeysockets/baileys-core is the scoped name used
// through 0.6.0; baileys-core is the unscoped name used from 0.6.1 / baileys 7.2.2.
// Listed by exact path so no other wasm slips through.
const ALLOWED_STANDALONE_WASM = [
  ".next/standalone/node_modules/@whiskeysockets/baileys-core/dist/wasm/simd.wasm",
  ".next/standalone/node_modules/@whiskeysockets/baileys-core/dist/wasm/nosimd.wasm",
  ".next/standalone/node_modules/baileys-core/dist/wasm/simd.wasm",
  ".next/standalone/node_modules/baileys-core/dist/wasm/nosimd.wasm",
];

/** Returns the packed paths under `.next/standalone/` that the tarball must not contain. */
export function findExcludedStandaloneFiles(paths) {
  return paths.filter((path) => path.startsWith(".next/standalone/") && (
    path.endsWith(".map") ||
    (path.endsWith(".wasm") && !ALLOWED_STANDALONE_WASM.includes(path)) ||
    path.startsWith(".next/standalone/node_modules/onnxruntime-node/") ||
    path.startsWith(".next/standalone/node_modules/onnxruntime-web/")
  ));
}
