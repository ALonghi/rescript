import { readFileSync } from "node:fs";
import type { NextConfig } from "next";

// Crash reports carry the app version, so the client needs it at build time.
// Read from package.json rather than duplicated in a constant that
// `bun pm version` would silently leave stale.
const { version } = JSON.parse(
  readFileSync(new URL("./package.json", import.meta.url), "utf8")
) as { version: string };

// STATIC_EXPORT=1 emits the static bundle shipped to both targets: the web app
// at app.getrescript.com (served by Vercel, which sends the cross-origin
// isolation headers from vercel.json) and the Electron shell (which sets them
// itself in electron/main.ts). Both serve from the root, so there is no
// basePath. The headers() below only covers `next dev`, where neither applies.
const isExport = process.env.STATIC_EXPORT === "1";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // `next dev` otherwise appends a block of Next.js agent rules to AGENTS.md
  // whenever it detects an AI coding agent, leaving an uncommitted change
  // behind. AGENTS.md points at CLAUDE.md, which holds the project's rules.
  agentRules: false,
  // check:build (the pre-push hook) runs `bun run typecheck` first, in under a
  // second, so the build's own ~14 s TypeScript pass would only repeat it. Every
  // other build (release, Vercel, `make app`) keeps that pass: nothing else
  // type-checks them, and a `--no-verify` commit skips the pre-commit check.
  typescript: { ignoreBuildErrors: process.env.RESCRIPT_TYPECHECKED === "1" },
  // Sentry stack traces are unreadable against a minified bundle. The source is
  // public anyway, so serving maps costs no secrecy and saves an upload step for
  // the web build — Sentry fetches them from app.getrescript.com on demand.
  productionBrowserSourceMaps: true,
  // Inlined into the client bundle at build time (both targets are static, so
  // there is no runtime env to read this from).
  env: { NEXT_PUBLIC_APP_VERSION: version },
  // parakeet.js ships as raw ESM from src/; timeline/CFB helpers ship modern
  // syntax. Transpile all three for the Next bundler.
  transpilePackages: ["@chatoctopus/timeline", "cfb", "parakeet.js"],
  ...(isExport
    ? {
        output: "export" as const,
        images: { unoptimized: true },
      }
    : {
        // SharedArrayBuffer (required by ffmpeg.wasm multi-threading and
        // onnxruntime multi-threading) is only available in
        // cross-origin-isolated contexts. It has to be "require-corp" rather
        // than the laxer "credentialless": WebKit never shipped credentialless
        // and treats it as unsafe-none, which left every Safari user staring at
        // "This browser can't run the editor". Model downloads are CORS-mode
        // fetches, which COEP allows regardless.
        async headers() {
          return [
            {
              source: "/(.*)",
              headers: [
                { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
                { key: "Cross-Origin-Embedder-Policy", value: "require-corp" },
              ],
            },
          ];
        },
      }),
};

export default nextConfig;
