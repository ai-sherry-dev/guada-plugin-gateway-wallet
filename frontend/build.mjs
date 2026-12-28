/**
 * 前端构建：每个入口打成一个单文件 CJS 库，再包成 IIFE 注册到 window.__GuaDaModuleLoader__。
 * 产物固定为 frontend/dist/<Component>.js + <Component>.css——宿主按 `<component>.js/.css` 取文件，
 * 一个插件有几个 UI 入口就得有几个产物，所以这里按入口逐个跑 vite build（rollup 的
 * inlineDynamicImports 不允许多入口）。
 *
 *   node build.mjs            全部入口
 *   node build.mjs WalletOverlay
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import vue from '@vitejs/plugin-vue';

const PLUGIN_ID = 'gateway-wallet';
const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, 'dist');
const ENTRIES = [
  { name: 'WalletOverlay', entry: 'src/entries/overlay.ts' },
  { name: 'WalletSettings', entry: 'src/entries/settings.ts' },
];

function wrap(name, code) {
  return `/* ${PLUGIN_ID} ${name} — generated bundle, do not edit by hand */
(function () {
  "use strict";
  var module = { exports: {} };
  var exports = module.exports;
  var require = function (id) {
    if (id === "vue") return window.__GuaDaShared__.vue;
    throw new Error("${PLUGIN_ID}: unexpected external module: " + id);
  };
${code}
  var Component = module.exports && (module.exports.default || module.exports);
  if (!Component) throw new Error("${PLUGIN_ID}: ${name} component export missing");
  window.__GuaDaModuleLoader__.register("${PLUGIN_ID}:${name}", {
    default: Component,
  });
})();
`;
}

const only = process.argv[2];
const targets = only ? ENTRIES.filter((e) => e.name === only) : ENTRIES;
if (targets.length === 0) {
  console.error(`[gateway-wallet] unknown entry: ${only}`);
  process.exit(1);
}
if (!only) fs.rmSync(dist, { recursive: true, force: true });

for (const { name, entry } of targets) {
  const cjsFile = path.join(dist, `${name}.cjs.js`);
  const outFile = path.join(dist, `${name}.js`);
  fs.rmSync(outFile, { force: true });
  await build({
    root: here,
    configFile: false,
    plugins: [vue()],
    logLevel: 'warn',
    build: {
      outDir: dist,
      emptyOutDir: false,
      lib: { entry: path.join(here, entry), formats: ['cjs'], fileName: () => `${name}.cjs.js`, cssFileName: name },
      rollupOptions: { external: ['vue'], output: { inlineDynamicImports: true } },
    },
  });
  if (!fs.existsSync(cjsFile)) throw new Error(`[gateway-wallet] missing build output: ${cjsFile}`);
  const code = fs.readFileSync(cjsFile, 'utf8');
  fs.writeFileSync(outFile, wrap(name, code));
  fs.rmSync(cjsFile, { force: true });
  fs.rmSync(`${cjsFile}.map`, { force: true });
  console.log(`[gateway-wallet] wrote ${path.relative(process.cwd(), outFile)} (${(fs.statSync(outFile).size / 1024).toFixed(1)} kB)`);
}
