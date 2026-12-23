'use strict';
/*
 * App-state home + one-time migration.
 *
 * The app's OWN state (office.json, channels, boards, names, queues, schedules)
 * used to live at ~/.claude/fleetview — inside the Claude engine's home. A
 * Codex-only install must not depend on ~/.claude existing, so app state moves to
 * an engine-neutral home: ~/.founders-office/fleetview.
 *
 * This module runs the migration AT LOAD (idempotent) and exports the constants.
 * It is required before boardstore/channelstore so the new fleetview dir is created
 * by the migration (a faithful copy), never pre-created empty by a consumer's mkdir
 * (which would make the migration think it had already run and orphan the old state).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = os.homedir();
// APP-STATE HOME. Normally ~/.founders-office. FO_APP_DIR lets an isolated test session
// repoint ALL app state (config.json, fleetview channels/boards/office/queues/schedules) to a
// throwaway dir WITHOUT changing HOME — so engine auth (Claude keychain is bound to the real
// HOME) still works while the founder's real office data is never read or written. Engine-
// neutral and inert when the env var is unset (default is unchanged).
const APP_DIR = process.env.FO_APP_DIR ? path.resolve(process.env.FO_APP_DIR) : path.join(HOME, '.founders-office');
const FLEET_DIR = path.join(APP_DIR, 'fleetview');
const OLD_FLEET_DIR = path.join(HOME, '.claude', 'fleetview'); // purity-allow: legacy migration source (one-time copy FROM the old Claude-home location)

// Recursive (file-count, total-byte-size) for verify-before-trust.
function tally(dir) {
  let files = 0, bytes = 0;
  const walk = (d) => {
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) { files++; try { bytes += fs.statSync(p).size; } catch { /* */ } }
    }
  };
  walk(dir);
  return { files, bytes };
}

let _done = false;
function migrateAppState() {
  if (_done) return { migrated: false, skipped: true };
  _done = true;
  // 1) Already migrated → nothing to do.
  if (fs.existsSync(FLEET_DIR)) return { migrated: false, alreadyMigrated: true };
  try { fs.mkdirSync(APP_DIR, { recursive: true }); } catch { /* */ }
  // 2) Existing install with state under the old home → copy it across.
  if (fs.existsSync(OLD_FLEET_DIR)) {
    fs.cpSync(OLD_FLEET_DIR, FLEET_DIR, { recursive: true });
    // 3) Verify: file count + byte size must match, else abort on half-migrated state.
    const src = tally(OLD_FLEET_DIR);
    const dst = tally(FLEET_DIR);
    if (src.files !== dst.files || src.bytes !== dst.bytes) {
      try { fs.rmSync(FLEET_DIR, { recursive: true, force: true }); } catch { /* */ }
      throw new Error('App-state migration verify failed (src ' + src.files + '/' + src.bytes +
        ' vs dst ' + dst.files + '/' + dst.bytes + '). Nothing was deleted from the old location. Please report this.');
    }
    // 4) Leave a pointer; keep the old dir as a backup (never delete).
    try {
      fs.writeFileSync(path.join(OLD_FLEET_DIR, 'MOVED.txt'),
        'State moved to ~/.founders-office/fleetview on ' + new Date().toISOString() + '. This directory is no longer used.\n');
    } catch { /* */ }
    console.log('[appdir] migrated app state ' + OLD_FLEET_DIR + ' -> ' + FLEET_DIR + ' (' + dst.files + ' files, backup kept)');
    return { migrated: true, files: dst.files };
  }
  // 5) Fresh install → just create the new home.
  fs.mkdirSync(FLEET_DIR, { recursive: true });
  return { migrated: false, fresh: true };
}

// Run once, at require time, before any consumer computes a FLEET_DIR-based path.
migrateAppState();

module.exports = { APP_DIR, FLEET_DIR, migrateAppState };
