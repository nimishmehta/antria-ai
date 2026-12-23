/*
 * One-time vendoring build: bundles React + ReactDOM + Excalidraw + our editor entry
 * into a single self-contained IIFE at public/vendor/excalidraw/editor.bundle.js, plus
 * its CSS. Run once (npm run vendor:excalidraw). The APP has no runtime build — it just
 * ships the prebuilt vendored asset, loaded lazily in a sandboxed iframe on board open.
 */
const esbuild = require('esbuild');
const fs = require('fs');
const path = require('path');

const OUT = path.join(__dirname, '..', 'public', 'vendor', 'excalidraw', 'editor.bundle.js');

// Excalidraw inlines the Firebase config of its own hosted site, API key included. The
// editor never reads it, so blank it: other people's keys do not belong in this repo.
function stripFirebaseConfig() {
  const src = fs.readFileSync(OUT, 'utf8');
  const out = src.replace(/VITE_APP_FIREBASE_CONFIG:\s*(['"`])\{.*?\}\1/g, "VITE_APP_FIREBASE_CONFIG:'{}'");
  if (/AIza[0-9A-Za-z_-]{35}/.test(out)) throw new Error('a Google API key is still in the bundle');
  fs.writeFileSync(OUT, out);
}

esbuild.build({
  entryPoints: [path.join(__dirname, 'board-editor-entry.jsx')],
  bundle: true,
  minify: true,
  format: 'iife',
  target: ['es2019'],
  outfile: OUT,
  define: {
    'process.env.NODE_ENV': '"production"',
    'process.env.IS_PREACT': '"false"',
    'import.meta.env.MODE': '"production"',
    'import.meta.env.DEV': 'false',
    'import.meta.env.PROD': 'true',
  },
  loader: { '.js': 'jsx', '.jsx': 'jsx' },
  logLevel: 'info',
}).then(stripFirebaseConfig).then(() => console.log('vendored editor.bundle.js')).catch((e) => { console.error(e); process.exit(1); });
