import { describe, expect, it } from "vitest";
import { findExcludedStandaloneFiles } from "./npm-package-rules.mjs";

const standalone = ".next/standalone/";

describe("findExcludedStandaloneFiles", () => {
  it("flags source maps and wasm assets inside the standalone bundle", () => {
    const paths = [
      `${standalone}server.js`,
      `${standalone}.next/server/chunk.js.map`,
      `${standalone}node_modules/some-pkg/dist/engine.wasm`,
    ];
    expect(findExcludedStandaloneFiles(paths)).toEqual([
      `${standalone}.next/server/chunk.js.map`,
      `${standalone}node_modules/some-pkg/dist/engine.wasm`,
    ]);
  });

  it("flags onnxruntime-node and onnxruntime-web files", () => {
    const paths = [
      `${standalone}node_modules/onnxruntime-node/bin/napi-v6/linux/x64/libonnxruntime_providers_cuda.so`,
      `${standalone}node_modules/onnxruntime-web/dist/ort.min.js`,
    ];
    expect(findExcludedStandaloneFiles(paths)).toEqual(paths);
  });

  it("allows the baileys-core wasm that the WhatsApp bridge loads at runtime", () => {
    const paths = [
      `${standalone}node_modules/@whiskeysockets/baileys-core/dist/wasm/simd.wasm`,
      `${standalone}node_modules/@whiskeysockets/baileys-core/dist/wasm/nosimd.wasm`,
      `${standalone}node_modules/baileys-core/dist/wasm/simd.wasm`,
      `${standalone}node_modules/baileys-core/dist/wasm/nosimd.wasm`,
    ];
    expect(findExcludedStandaloneFiles(paths)).toEqual([]);
  });

  it("does not extend the baileys-core allowance to other files or packages", () => {
    const paths = [
      `${standalone}node_modules/@whiskeysockets/baileys-core/dist/index.js.map`,
      `${standalone}node_modules/@whiskeysockets/baileys-core/dist/other/extra.wasm`,
      `${standalone}node_modules/evil/node_modules/@whiskeysockets/baileys-core/dist/wasm/simd.wasm`,
      `${standalone}node_modules/evil/node_modules/baileys-core/dist/wasm/simd.wasm`,
      `${standalone}node_modules/baileys-core/dist/other/extra.wasm`,
      `${standalone}node_modules/onnxruntime-web/dist/ort-wasm.wasm`,
    ];
    expect(findExcludedStandaloneFiles(paths)).toEqual(paths);
  });

  it("ignores files outside the standalone bundle", () => {
    expect(findExcludedStandaloneFiles(["lib/something.wasm", "docs/map.map"])).toEqual([]);
  });
});
