/*
 * board-editor-entry — the ONLY place React/Excalidraw ever runs. Bundled ONCE by
 * build/bundle-excalidraw.js into public/vendor/excalidraw/editor.bundle.js (a single
 * self-contained IIFE), then loaded lazily inside a sandboxed iframe on first board
 * open. The office floor never imports any of this.
 *
 * Bridge (postMessage with the parent window):
 *   parent -> iframe : {type:'load-scene', scene}          seed the canvas
 *   iframe -> parent : {type:'ready'}                      mounted, send me the scene
 *   iframe -> parent : {type:'save-scene', scene, title}   debounced on every change
 */
import React from 'react';
import { createRoot } from 'react-dom/client';
import { Excalidraw, exportToSvg, restore, convertToExcalidrawElements } from '@excalidraw/excalidraw';

const parent = window.parent;
let api = null;
let saveTimer = null;
let pendingScene = null; // a load-scene that arrived before Excalidraw's API was ready

function currentScene() {
  if (!api) return null;
  return {
    type: 'excalidraw',
    version: 2,
    source: 'nimish-office',
    elements: api.getSceneElements(),
    appState: { viewBackgroundColor: (api.getAppState() || {}).viewBackgroundColor || '#ffffff' },
    files: api.getFiles(),
  };
}

function firstText(els) {
  const t = (els || []).find((e) => e.type === 'text' && e.text);
  return t ? String(t.text).split('\n')[0].slice(0, 60) : '';
}

function pushSave() {
  const scene = currentScene();
  if (!scene) return;
  parent.postMessage({ type: 'save-scene', scene, title: firstText(scene.elements) }, '*');
}

function applyScene(s) {
  if (!api || !s) return;
  // Two kinds of input arrive here:
  //   1. Fully-formed .excalidraw scenes (the /diagram + excalidraw-diagram skills, pin.js).
  //      These already have real elements with bound text (a box's boundElements + the
  //      text's containerId). They MUST go through restore() — it normalizes/repairs the
  //      elements and, crucially, keeps the container<->label binding so Excalidraw draws
  //      the label CENTERED INSIDE its box. Running convertToExcalidrawElements on these
  //      detaches the binding, which makes every label float ABOVE its box (the bug).
  //   2. Lean skeletons ({type:'rectangle', label:{text}}) — only convertToExcalidrawElements
  //      understands that shorthand. We only fall back to it if restore() can't handle input.
  let elements = s.elements || [];
  const looksSkeleton = elements.some((e) => e && e.label && typeof e.label === 'object');
  try {
    if (looksSkeleton) {
      elements = convertToExcalidrawElements(elements, { regenerateIds: false });
    } else {
      const restored = restore({ elements, appState: s.appState || {}, files: s.files || {} }, null, null);
      elements = restored.elements;
    }
  } catch (e) {
    try { elements = convertToExcalidrawElements(elements, { regenerateIds: false }); } catch (e2) { /* keep raw */ }
  }
  api.updateScene({ elements, appState: Object.assign({}, s.appState, { collaborators: [] }) });
  if (s.files && Object.keys(s.files).length) { try { api.addFiles(Object.values(s.files)); } catch (e) { /* */ } }
  setTimeout(() => { try { const els = api.getSceneElements(); if (els.length) api.scrollToContent(els, { fitToContent: true }); } catch (e) { /* */ } }, 80);
}

function onApiReady(a) {
  api = a;
  parent.postMessage({ type: 'ready' }, '*'); // now guaranteed the API exists
  if (pendingScene) { applyScene(pendingScene); pendingScene = null; }
}

function App() {
  return React.createElement(
    'div',
    { style: { position: 'fixed', inset: 0 } },
    React.createElement(Excalidraw, {
      excalidrawAPI: onApiReady,
      onChange: () => { clearTimeout(saveTimer); saveTimer = setTimeout(pushSave, 900); },
    })
  );
}

window.addEventListener('message', (ev) => {
  const m = ev.data || {};
  if (m.type === 'load-scene') {
    const s = m.scene || {};
    if (api) applyScene(s); else pendingScene = s; // buffer until the API is ready
  }
});

createRoot(document.getElementById('root')).render(React.createElement(App));
// exportToSvg kept in the bundle so a future "download image" can use it offline.
window.__excalidrawExportToSvg = exportToSvg;
