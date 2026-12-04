import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";
import security from "eslint-plugin-security";
import noUnsanitized from "eslint-plugin-no-unsanitized";

/**
 * Electron's security checklist (electronjs.org/docs/latest/tutorial/security),
 * as syntax rules for electron/**. A rule fires on the insecure *literal*; the
 * BrowserWindow rule also makes the secure settings explicit rather than
 * relying on defaults that have changed between Electron versions.
 */
const electronRestrictedSyntax = [
  {
    selector:
      "Property[key.name=/^(nodeIntegration|nodeIntegrationInWorker|nodeIntegrationInSubFrames|webviewTag|allowRunningInsecureContent|experimentalFeatures)$/][value.value=true]",
    message:
      "Insecure webPreferences: this gives page content Node.js or weakens isolation.",
  },
  {
    selector:
      "Property[key.name=/^(contextIsolation|sandbox|webSecurity|safeDialogs)$/][value.value=false]",
    message: "Insecure webPreferences: keep contextIsolation, sandbox and webSecurity on.",
  },
  {
    selector: "Property[key.name=/^(enableBlinkFeatures|disableBlinkFeatures)$/]",
    message: "Don't toggle Blink features from the shell.",
  },
  {
    selector:
      "NewExpression[callee.name='BrowserWindow']:not(:has(Property[key.name='contextIsolation'][value.value=true])), NewExpression[callee.name='BrowserWindow']:not(:has(Property[key.name='sandbox'][value.value=true])), NewExpression[callee.name='BrowserWindow']:not(:has(Property[key.name='nodeIntegration'][value.value=false]))",
    message:
      "Every BrowserWindow sets webPreferences { contextIsolation: true, sandbox: true, nodeIntegration: false } explicitly.",
  },
  {
    selector: "Property[key.name='action'][value.value='allow']",
    message:
      "Window open handlers deny: a child window inherits the preload. Open windows from the main process instead.",
  },
  {
    selector: "CallExpression[callee.object.name='shell'][callee.property.name='openExternal']",
    message:
      "Open links through confineToApp() in electron/security.ts, which only lets http(s) URLs through.",
  },
  {
    selector: "CallExpression[callee.property.name='executeJavaScript'][arguments.0.type!='Literal']",
    message: "executeJavaScript only runs literal code; pass data over IPC instead.",
  },
  {
    selector: "CallExpression[callee.object.name='session'][callee.property.name='fromPartition']",
    message: "A new session skips the protocol and header setup in electron/main.ts.",
  },
];

/** eslint-plugin-security's recommended set warns; warnings don't fail the
 *  hook, so they'd pile up unread. Each finding is fixed or suppressed inline
 *  with a reason instead. */
const securityAsErrors = Object.fromEntries(
  Object.keys(security.configs.recommended.rules).map((rule) => [rule, "error"])
);

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  security.configs.recommended,
  noUnsanitized.configs.recommended,
  {
    // A suppression that no longer suppresses anything is reported, so the
    // reasons next to them stay true.
    linterOptions: { reportUnusedDisableDirectives: "error" },
    rules: securityAsErrors,
  },
  {
    // Same file set as eslint-config-next, which is where the react plugin
    // comes from.
    files: ["**/*.{js,jsx,mjs,ts,tsx,mts,cts}"],
    rules: {
      // Flags every `obj[key]`: ~300 hits here, all typed index access
      // (records keyed by unions, arrays by number). Noise that drowns the
      // other rules; untrusted input is validated at the parsers instead.
      "security/detect-object-injection": "off",
      // Code-from-string sinks, everywhere.
      "no-eval": "error",
      "no-implied-eval": "error",
      "no-new-func": "error",
      "no-script-url": "error",
      "react/no-danger": "error",
      "react/jsx-no-script-url": "error",
      "react/jsx-no-target-blank": ["error", { allowReferrer: false }],
    },
  },
  {
    // Build scripts, tests and config read and write repo paths they compute
    // themselves, and the web app has no filesystem: only the Electron main
    // process handles paths at runtime.
    ignores: ["electron/**"],
    rules: { "security/detect-non-literal-fs-filename": "off" },
  },
  {
    files: ["electron/**/*.ts"],
    rules: {
      "no-restricted-syntax": ["error", ...electronRestrictedSyntax],
    },
  },
  {
    // Every path these touch is built in the main process (userData, the
    // session temp dir, ids it issued, the static export root) — except
    // media:register-path, which only accepts an absolute path to an existing
    // file of the size the page claims, and only ever reads it. New Electron
    // files still get the rule.
    files: [
      "electron/main.ts",
      "electron/media.ts",
      "electron/sentry.ts",
      "electron/appProtocol.ts",
    ],
    rules: { "security/detect-non-literal-fs-filename": "off" },
  },
  {
    // Project bundle writer: it writes only to the path the user picked in the
    // native Save dialog (plus a `.partial` beside it, renamed into place), and
    // reads only media the page registered through media.ts. The page names
    // neither: it refers to writes and media by ids issued here.
    files: ["electron/bundle.ts"],
    rules: { "security/detect-non-literal-fs-filename": "off" },
  },
  {
    // Export audio preparation, and the export render media.ts runs: they
    // write, read back and delete only paths media.ts hands them from the
    // session temp dir, and read only the registered media.
    files: ["electron/audioJob.ts", "electron/exportRender.ts"],
    rules: { "security/detect-non-literal-fs-filename": "off" },
  },
  {
    // Configured here rather than inline to keep this file untouched while
    // export work is in flight on other branches. Both regexes read ffmpeg's
    // own output one line at a time: the stream-line pattern is bounded by the
    // line, and the RegExp is built from the REQUIRED_* encoder/filter names.
    files: ["electron/ffmpegRunner.ts"],
    rules: {
      "security/detect-unsafe-regex": "off",
      "security/detect-non-literal-regexp": "off",
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Electron packaged output. (electron/ itself is linted, with the
    // Electron rules above.)
    "electron-dist/**",
    "dist/**",
    // Runtime assets copied from node_modules on postinstall.
    "public/vendor/**",
  ]),
]);

export default eslintConfig;
