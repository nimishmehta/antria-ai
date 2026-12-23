/*
 * One-time vendoring build: bundles React + ReactDOM + Excalidraw + our editor entry
 * into a single self-contained IIFE at public/vendor/excalidraw/editor.bundle.js, plus
 * its CSS. Run once (npm run vendor:excalidraw). The APP has no runtime build — it just
 * ships the prebuilt vendored asset, loaded lazily in a sandboxed iframe on board open.
 */
const esbuild = require('esbuild');
const path = require('path');

esbuild.build({
  entryPoints: [path.join(__dirname, 'board-editor-entry.jsx')],
  bundle: true,
  minify: true,
  format: 'iife',
  target: ['es2019'],
  outfile: path.join(__dirname, '..', 'public', 'vendor', 'excalidraw', 'editor.bundle.js'),
  define: {
    'process.env.NODE_ENV': '"production"',
    'process.env.IS_PREACT': '"false"',
    'import.meta.env.MODE': '"production"',
    'import.meta.env.DEV': 'false',
    'import.meta.env.PROD': 'true',
  },
  loader: { '.js': 'jsx', '.jsx': 'jsx' },
  logLevel: 'info',
}).then(() => console.log('vendored editor.bundle.js')).catch((e) => { console.error(e); process.exit(1); });
