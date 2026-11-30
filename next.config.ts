import type { NextConfig } from "next";
import withSerwistInit from "@serwist/next";

const releaseReadableClientBundles =
  process.env.JARELA_DISABLE_CLIENT_MINIFICATION === "1";

const nextConfig: NextConfig = {
  // Inline unset public branding values too: browser builds must not depend
  // on a runtime process.env shim to resolve the default logo or app name.
  env: Object.fromEntries([
    "NEXT_PUBLIC_APP_NAME",
    "NEXT_PUBLIC_APP_SHORT_NAME",
    "NEXT_PUBLIC_APP_DESCRIPTION",
    "NEXT_PUBLIC_SYSTEM_NAME",
    "NEXT_PUBLIC_APP_ASSISTANT_NAME",
    "NEXT_PUBLIC_APP_ASSISTANT_IDENTITY",
    "NEXT_PUBLIC_APP_ISSUE_URL",
    "NEXT_PUBLIC_APP_LOGO_LIGHT",
    "NEXT_PUBLIC_APP_LOGO_DARK",
    "NEXT_PUBLIC_APP_FAVICON_SVG",
    "NEXT_PUBLIC_APP_FAVICON_ICO",
    "NEXT_PUBLIC_APP_ICON_192",
    "NEXT_PUBLIC_APP_ICON_512",
    "NEXT_PUBLIC_APP_ICON_192_MASKABLE",
    "NEXT_PUBLIC_APP_ICON_512_MASKABLE",
    "NEXT_PUBLIC_APP_ICON_192_LIGHT",
    "NEXT_PUBLIC_APP_ICON_512_LIGHT",
    "NEXT_PUBLIC_APP_ICON_192_MASKABLE_LIGHT",
    "NEXT_PUBLIC_APP_ICON_512_MASKABLE_LIGHT",
    "NEXT_PUBLIC_APP_APPLE_TOUCH_ICON",
    "NEXT_PUBLIC_APP_ACCENT_COLOR",
    "NEXT_PUBLIC_APP_ACCENT_HOVER_COLOR",
  ].map((key) => [key, process.env[key] ?? ""])),
  // Pin the workspace root to *this* project. Without this, Next walks up
  // looking for a lockfile and trips over the parent ../package-lock.json,
  // emitting a "multiple lockfiles detected" warning every build.
  outputFileTracingRoot: __dirname,
  // Next 16 returns 403 on /_next/static/* when the request's Origin header
  // doesn't match the server's bound host. We bind to 0.0.0.0 by default
  // and contributors hit the dev server via both http://localhost and
  // http://127.0.0.1 — whitelist both so the wizard and other client
  // chunks hydrate either way. Dev-only; prod (`next start`) is unaffected.
  allowedDevOrigins: ["localhost", "127.0.0.1"],
  // Emit a self-contained .next/standalone/ tree (server.js + the minimum
  // node_modules subset Next traced as required). This is what we copy into
  // %LOCALAPPDATA%\Programs\Jarela for the installed app — no repo or
  // `npm install` needed at runtime.
  output: "standalone",
  // `ws` ships a conditional require of the optional native addons
  // (bufferutil / utf-8-validate). Webpack-bundling `ws` mangles that
  // conditional and ends up calling a half-bundled bufferutil at runtime —
  // throws `b.unmask is not a function` on the first WS frame. Marking the
  // whole package as external keeps ws resolved at runtime against the
  // traced node_modules, where its JS fallback works correctly.
  //
  // `@napi-rs/keyring` is invoked from a child node process via
  // `execFileSync` (see lib/crypto/master-key.ts) with a static
  // `require('@napi-rs/keyring/keytar')` inside a script string that nft
  // cannot see. Marking it external + explicitly tracing its node_modules
  // directory ensures the standalone bundle ships the native binding so
  // the installed app can use the OS keychain.
  serverExternalPackages: [
    "ws",
    "bufferutil",
    "utf-8-validate",
    "@napi-rs/keyring",
    "@appthreat/sqlite3",
    // Copilot SDK loads a native runtime and a platform package; bundling it
    // through webpack breaks both the dynamic import and the runtime lookup.
    "@microsoft/copilot-sdk",
    "@whiskeysockets/baileys",
    "baileys",
    // libsignal is a transitive baileys dep that does `require('crypto')`
    // (the Node builtin). Without externalising it, Next 16 webpack tries
    // to bundle it into the instrumentation hook and fails to resolve the
    // bare 'crypto' specifier — every dev request then 500s.
    "libsignal",
    "undici",
    // MCP stdio client and its transitive shell-resolver pull in
    // `child_process`/`fs` via cross-spawn/which/isexe. Keep them external
    // so Next's dev compiler doesn't try to trace them into the browser
    // bundle (which can't resolve node-builtins).
    "@modelcontextprotocol/sdk",
    "@langchain/mcp-adapters",
    "cross-spawn",
    "which",
    "isexe",
    // sharp + detect-libc reach for `fs`/`child_process` via the WhatsApp
    // bridge's media helpers.
    "sharp",
    "detect-libc",
    "@huggingface/transformers",
    "onnxruntime-node",
    "onnxruntime-web",
  ],
  // Workaround for Next 16 + @serwist/next: when the config is wrapped by
  // withSerwist, the built-in default `generateBuildId: () => null` is not
  // merged in, and `next build` throws "TypeError: generate is not a
  // function" at the generate-buildid step. Defining it explicitly here
  // restores the default behaviour (Next falls back to nanoid).
  generateBuildId: async () => null,
  outputFileTracingIncludes: {
    "/**": [
      "./lib/skills/builtins/**/*",
      "./lib/skills/process-owner-*.ps1",
      "./lib/skills/process-owner-*.cjs",
      // Spawned by path at runtime, so Next's tracer cannot see it.
      "./lib/embeddings/local-inference-worker.mjs",
      "./node_modules/@napi-rs/keyring/**/*",
      "./node_modules/@appthreat/sqlite3/**/*",
      "./node_modules/@microsoft/copilot-sdk/**/*",
      "./node_modules/@microsoft/copilot-sdk-*/**/*",
      // Transformers.js uses onnxruntime-node in Node; onnxruntime-web is the
      // browser backend and is never loaded. scripts/postbuild.mjs prunes
      // foreign-platform ONNX binaries the tracer still pulls in.
      "./node_modules/onnxruntime-node/package.json",
      "./node_modules/onnxruntime-node/dist/**/*",
      `./node_modules/onnxruntime-node/bin/napi-v6/${process.platform}/${process.arch}/**/*`,
    ],
  },
  // Optional release-mode knob for supply-chain scanners like Socket that
  // flag heavily minified browser chunks as potential obfuscation.
  productionBrowserSourceMaps: releaseReadableClientBundles,
  webpack: (config, { dev, isServer, nextRuntime }) => {
    if (!dev && !isServer && releaseReadableClientBundles) {
      // Keep browser chunks readable in the published npm tarball.
      if (config.optimization) {
        config.optimization.minimize = false;
      }
    }
    // Next 16 compiles `instrumentation.ts` for every runtime (nodejs +
    // edge + the browser bootstrap). The runtime gate inside the file
    // (`if (NEXT_RUNTIME !== 'nodejs') return`) blocks execution but does
    // not stop webpack from statically tracing `instrumentation-node.ts`
    // and its node-only graph (baileys, libsignal, MCP stdio, sharp, …),
    // which then chokes on `node:child_process` / `node:crypto` / etc.
    // For non-nodejs targets, stub the bootstrap to an empty module.
    if (!isServer || nextRuntime !== "nodejs") {
      const path = require("path") as typeof import("path");
      config.resolve = config.resolve ?? {};
      config.resolve.alias = {
        ...(config.resolve.alias as Record<string, unknown> | undefined),
        [path.resolve(__dirname, "instrumentation-node.ts")]: false,
      };
    }
    return config;
  },
  experimental: {
    agentUpgrade: "security",
    // Backstop for stale clients, service-worker-cached bundles, and direct
    // API callers that still submit inline image blobs to /threads/:id/run.
    // The current browser client preflights oversized images into image_ref
    // uploads, but without this cap increase Next truncates legacy JSON at
    // 10 MB before the route can parse it and spill attachments server-side.
    proxyClientMaxBodySize: "64mb",
    // Keep server route bundles readable for supply-chain scanners and
    // incident-response review. This reduces false positives from
    // obfuscated/minified App Router route.js artifacts.
    serverMinification: false,
    serverSourceMaps: true,
  },
};

// Serwist replaces the abandoned next-pwa. It compiles app/sw.ts into
// public/sw.js as part of `next build` and is compatible with Next 15+ and
// Turbopack (next-pwa is webpack-only).
const withSerwist = withSerwistInit({
  swSrc: "app/sw.ts",
  swDest: "public/sw.js",
  cacheOnNavigation: true,
  // Hard-reload on the browser's `online` event flaps when the network
  // does — Tailscale/VPN reconnects, Wi-Fi suspend/resume, captive portals.
  // Our SW serves all /api/* with NetworkOnly so a reload buys nothing
  // here; leaving it on caused the installed app to refresh repeatedly.
  reloadOnOnline: false,
  disable: process.env.NODE_ENV === "development",
});

export default withSerwist(nextConfig);
