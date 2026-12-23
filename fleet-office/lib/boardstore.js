'use strict';
/*
 * boardstore — one whiteboard per channel (sessionId), in Excalidraw scene format.
 *
 * The CORE value: an agent auto-DRAWS a diagram (a valid .excalidraw scene) and the
 * founder just GLANCES at it. The heavy Excalidraw editor mounts only on click, in
 * the browser (public/vendor/excalidraw, sandboxed iframe). The desk chip + channel
 * top-bar previews are painted CLIENT-SIDE on a tiny read-only canvas straight from
 * the scene JSON — so nothing here renders images; the server just persists the scene.
 *
 * Files, mirroring channelstore's per-sid layout under ~/.claude/fleetview/:
 *   boards/<sid>.excalidraw   the scene json ({type:'excalidraw',elements,appState,files})
 *   boards/<sid>.meta.json    {title,updatedAt}
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const { FLEET_DIR } = require('./appdir'); // engine-neutral app-state home (+ one-time migration)

const BOARDS_DIR = path.join(FLEET_DIR, 'boards');
try { fs.mkdirSync(BOARDS_DIR, { recursive: true }); } catch { /* */ }

const scenePath = (sid) => path.join(BOARDS_DIR, sid + '.excalidraw');
const metaPath = (sid) => path.join(BOARDS_DIR, sid + '.meta.json');

function safeSid(sessionId) {
  const sid = String(sessionId || '').trim();
  // sids are opaque tokens the office mints; keep them filesystem-safe and jailed.
  if (!sid || sid.includes('/') || sid.includes('\\') || sid.includes('..')) throw new Error('bad sessionId');
  return sid;
}

// A scene is valid when it's the shape Excalidraw itself writes: a typed envelope
// with an elements array. appState/files are optional (agents often omit them).
function validateScene(scene) {
  if (!scene || typeof scene !== 'object') throw new Error('scene must be an object');
  if (scene.type !== 'excalidraw') throw new Error("scene.type must be 'excalidraw'");
  if (!Array.isArray(scene.elements)) throw new Error('scene.elements must be an array');
  return {
    type: 'excalidraw',
    version: scene.version || 2,
    source: scene.source || 'nimish-office',
    elements: scene.elements,
    appState: (scene.appState && typeof scene.appState === 'object') ? scene.appState : {},
    files: (scene.files && typeof scene.files === 'object') ? scene.files : {},
  };
}

function has(sessionId) { try { fs.accessSync(scenePath(safeSid(sessionId))); return true; } catch { return false; } }

async function read(sessionId) {
  const sid = safeSid(sessionId);
  let scene = null, meta = { title: '', updatedAt: 0 };
  try { scene = JSON.parse(await fsp.readFile(scenePath(sid), 'utf8')); } catch { /* no board yet */ }
  try { meta = { ...meta, ...JSON.parse(await fsp.readFile(metaPath(sid), 'utf8')) }; } catch { /* */ }
  return { scene, title: meta.title || '', updatedAt: meta.updatedAt || 0, hasContent: meta.hasContent || false };
}

async function write(sessionId, rawScene, title) {
  const sid = safeSid(sessionId);
  const scene = validateScene(rawScene);
  const updatedAt = Date.now();
  const t = String(title || '').slice(0, 120);
  const hasContent = Array.isArray(scene.elements) && scene.elements.length > 0;
  await fsp.mkdir(BOARDS_DIR, { recursive: true });
  await fsp.writeFile(scenePath(sid), JSON.stringify(scene));
  await fsp.writeFile(metaPath(sid), JSON.stringify({ title: t, updatedAt, hasContent }));
  return { ok: true, updatedAt, title: t, count: scene.elements.length, hasContent };
}

async function remove(sessionId) {
  const sid = safeSid(sessionId);
  for (const f of [scenePath(sid), metaPath(sid)]) { try { await fsp.unlink(f); } catch { /* */ } }
}

module.exports = { BOARDS_DIR, has, read, write, remove, validateScene, safeSid };
