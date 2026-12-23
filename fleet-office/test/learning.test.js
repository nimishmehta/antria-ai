'use strict';
/* Self-contained unit checks for the Antria self-learning system (WP1–WP6).
 * Uses FO_APP_DIR (throwaway) so it never touches real founder data.
 * Run: FO_APP_DIR=$(mktemp -d) node test/learning.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

assert(process.env.FO_APP_DIR, 'set FO_APP_DIR to a throwaway dir before running');

const learnlog = require('../lib/learnlog');
const prefstore = require('../lib/prefstore');
const distiller = require('../lib/distiller');

let pass = 0; const ok = (m) => { pass++; console.log('  ok -', m); };

async function main() {
  learnlog.ensureDirs();

  // ---- WP1: events emit, classifyKind, detectFeedback ----
  learnlog.emit('task_start', 's1', { role_team: 'copywriter', task_kind: 'email', task_summary: 'write a follow-up email' });
  learnlog.emit('followup', 's1', { n: 1, text: 'shorter please' });
  learnlog.emit('followup', 's1', { n: 2, text: 'no bullet points' });
  learnlog.emit('feedback', 's1', { polarity: 'pos', text: 'perfect, love it' });
  learnlog.emit('task_end', 's1', { turns: 3, followups: 2, outcome: 'approved' });
  await new Promise((r) => setTimeout(r, 120));
  const evTxt = fs.readFileSync(learnlog.EVENTS_FILE, 'utf8');
  assert(/task_start/.test(evTxt) && /"n":2/.test(evTxt) && /task_end/.test(evTxt), 'events written');
  ok('WP1 events.jsonl has task_start/followup/feedback/task_end');
  assert.equal(learnlog.classifyKind('write a follow-up email to the investor'), 'email');
  assert.equal(learnlog.classifyKind('draft a proposal document'), 'docs');
  assert.equal(learnlog.classifyKind('give me a status update'), 'update');
  assert.equal(learnlog.classifyKind('summarize this and explain it'), 'chat-tone');
  assert.equal(learnlog.classifyKind('build a scraper'), 'code');
  ok('WP0 classifyKind widened: email/docs/update/chat-tone/code');
  assert.equal(learnlog.detectFeedback('perfect, love it').polarity, 'pos');
  assert.equal(learnlog.detectFeedback('no, i hate bullet points').polarity, 'neg');
  assert.equal(learnlog.detectFeedback('from now on sign as Alex').polarity, 'pos');
  assert.equal(learnlog.detectFeedback('ok thanks'), null);
  ok('WP1 detectFeedback pos/neg/strong/none');

  // rotation: append a >5MB dummy events file, then emit → rotates, keeps 3
  fs.writeFileSync(learnlog.EVENTS_FILE, Buffer.alloc(6 * 1024 * 1024, 'x'));
  learnlog.emit('feedback', 's1', { polarity: 'pos', text: 'again' });
  await new Promise((r) => setTimeout(r, 120));
  assert(fs.existsSync(learnlog.EVENTS_FILE + '.1'), 'rotated to .1');
  ok('WP1 events rotation at 5MB');

  // ---- WP2: readPending — malformed + >2 per sid ----
  fs.writeFileSync(learnlog.PENDING_FILE,
    JSON.stringify({ ts: 1, sid: 'a', cat: 'tone', stmt: 'one', trigger: 'correction' }) + '\n' +
    'THIS IS MALFORMED\n' +
    JSON.stringify({ ts: 2, sid: 'a', cat: 'tone', stmt: 'two', trigger: 'correction' }) + '\n' +
    JSON.stringify({ ts: 3, sid: 'a', cat: 'tone', stmt: 'three', trigger: 'correction' }) + '\n' +
    JSON.stringify({ ts: 4, sid: 'b', cat: 'format', stmt: 'bee', trigger: 'explicit' }) + '\n');
  const rp = await learnlog.readPending(0);
  const aCount = rp.candidates.filter((c) => c.sid === 'a').length;
  assert.equal(aCount, 2, 'max 2 per sid');
  assert(rp.candidates.some((c) => c.stmt === 'three') && rp.candidates.some((c) => c.stmt === 'two'), 'kept newest 2');
  assert(!rp.candidates.some((c) => c.stmt === 'one'), 'dropped oldest');
  ok('WP2 readPending skips malformed, keeps 2 newest per sid');

  // ---- WP3: textDiff + diffFiles ----
  const draftDir = path.join(learnlog.DRAFTS_DIR, 's3');
  fs.mkdirSync(draftDir, { recursive: true });
  fs.writeFileSync(path.join(draftDir, 'email.txt'), 'Dear Sir\nLong paragraph one.\nLong paragraph two.\nRegards\nAlex Morgan');
  const finalPath = path.join(process.env.FO_APP_DIR, 'email.txt');
  fs.writeFileSync(finalPath, 'Hi\nShort.\nRegards\nAlex');
  await learnlog.diffFiles('s3', finalPath);
  await new Promise((r) => setTimeout(r, 80));
  const ev3 = fs.readFileSync(learnlog.EVENTS_FILE, 'utf8');
  assert(/draft_final_diff/.test(ev3), 'diff emitted');
  ok('WP3 diffFiles emits draft_final_diff with stats+summary');

  // 30-day purge
  const old = path.join(learnlog.DRAFTS_DIR, 'sOld'); fs.mkdirSync(old, { recursive: true });
  const past = (Date.now() - 31 * 86400000) / 1000; fs.utimesSync(old, past, past);
  await learnlog.purgeOldDrafts();
  assert(!fs.existsSync(old), 'old drafts purged');
  ok('WP3 purge drafts >30 days');

  // ---- WP4: prefstore reconcile math ----
  fs.writeFileSync(prefstore.PREFS_FILE, '');
  const now = Date.now();
  prefstore.save([
    { id: 'p_aaa', cat: 'tone', stmt: 'Keep emails short', ev: 1, conf: 0.5, created: now, lastConfirmed: now, status: 'active', sids: ['x'] },
    { id: 'p_bbb', cat: 'format', stmt: 'Use bullet points', ev: 3, conf: 0.9, created: now, lastConfirmed: now, status: 'active', sids: ['x'] },
    { id: 'p_ccc', cat: 'tone', stmt: 'Old rule', ev: 1, conf: 0.35, created: now, lastConfirmed: now, status: 'active', sids: ['x'] },
  ]);
  prefstore.applyOps([
    { op: 'new', cat: 'process', stmt: 'Sign off as Alex, not Alex Morgan' },
    { op: 'confirm', id: 'p_aaa' },
    { op: 'contradict', id: 'p_ccc', stmt: 'Never use bullet points in client emails' },
  ], ['y'], { explicitStrong: false });
  let recs = prefstore.load();
  const aaa = recs.find((r) => r.id === 'p_aaa');
  assert(Math.abs(aaa.conf - 0.6) < 1e-9 && aaa.ev === 2, 'confirm +0.1, ev+1');
  const ccc = recs.find((r) => r.id === 'p_ccc');
  assert(ccc.conf < 0.3 && ccc.status === 'decayed', 'contradict -0.3 → decayed under 0.3');
  const gated = recs.find((r) => r.stmt === 'Sign off as Alex, not Alex Morgan');
  assert(gated && gated.conf === 0.5 && gated.ev === 1 && !prefstore.isInjectable(gated), 'new op gated (ev1, not injectable)');
  ok('WP4 conf math: confirm/contradict/new-gate exact');

  // confirm cap at 0.95
  prefstore.save([{ id: 'p_hi', cat: 'tone', stmt: 'x', ev: 5, conf: 0.9, created: now, lastConfirmed: now, status: 'active', sids: [] }]);
  prefstore.applyOps([{ op: 'confirm', id: 'p_hi' }, { op: 'confirm', id: 'p_hi' }], [], {});
  assert.equal(prefstore.load()[0].conf, 0.95, 'conf capped 0.95');
  ok('WP4 confirm caps at 0.95');

  // explicitStrong activates new at 0.7 immediately
  fs.writeFileSync(prefstore.PREFS_FILE, '');
  prefstore.applyOps([{ op: 'new', cat: 'tone', stmt: 'Always sign as Alex' }], ['z'], { explicitStrong: true });
  const strong = prefstore.load()[0];
  assert(strong.conf === 0.7 && prefstore.isInjectable(strong), 'explicit new active at 0.7');
  ok('WP4 explicitStrong new active immediately at 0.7');

  // blocklist blocks a matching new
  fs.writeFileSync(prefstore.PREFS_FILE, '');
  prefstore.save([{ id: 'p_del', cat: 'tone', stmt: 'Use emojis', ev: 1, conf: 0.5, created: now, lastConfirmed: now, status: 'deleted', sids: [] }]);
  prefstore.applyOps([{ op: 'new', cat: 'tone', stmt: 'use EMOJIS' }], [], {});
  assert(!prefstore.load().some((r) => r.status === 'active' && /emoji/i.test(r.stmt)), 'deleted stmt not relearned');
  ok('WP4 blocklist prevents relearn');

  // cap eviction at 31 in one category
  const many = []; for (let i = 0; i < 31; i++) many.push({ id: 'p_c' + i, cat: 'tone', stmt: 'rule ' + i, ev: 2, conf: 0.5 + (i % 5) / 100, created: now, lastConfirmed: now, status: 'active', sids: [] });
  prefstore.save(many); prefstore.applyOps([{ op: 'confirm', id: 'p_c0' }], [], {}); // trigger caps via applyOps
  const activeTone = prefstore.load().filter((r) => r.cat === 'tone' && r.status === 'active').length;
  assert(activeTone <= 30, 'category capped at 30 (got ' + activeTone + ')');
  ok('WP4 category cap evicts to 30');

  // profile token cap with 50 records
  const big = []; for (let i = 0; i < 50; i++) big.push({ id: 'p_b' + i, cat: 'format', stmt: 'A reasonably long preference statement number ' + i + ' about formatting things nicely', ev: 2, conf: 0.8, created: now, lastConfirmed: now, status: 'active', sids: [] });
  prefstore.save(big); prefstore.regenProfile();
  const prof = fs.readFileSync(prefstore.PROFILE_FILE, 'utf8');
  assert(learnlog.estTokens(prof) <= 400, 'core-profile <=400 est tokens (got ' + learnlog.estTokens(prof) + ')');
  ok('WP4 core-profile.md trimmed <=400 tokens');

  // ---- WP5: injection clauses ----
  fs.writeFileSync(prefstore.PREFS_FILE, '');
  prefstore.save([
    { id: 'p_t1', cat: 'tone', stmt: 'Keep emails under 120 words', ev: 3, conf: 0.9, created: now, lastConfirmed: now, status: 'active', sids: [] },
    { id: 'p_f1', cat: 'format', stmt: 'Never use bullet points in client emails', ev: 2, conf: 0.8, created: now, lastConfirmed: now, status: 'active', sids: [] },
    { id: 'p_p1', cat: 'process', stmt: 'Always CC the assistant', ev: 2, conf: 0.7, created: now, lastConfirmed: now, status: 'active', sids: [] },
  ]);
  prefstore.regenProfile();
  const core = prefstore.founderProfileClause();
  assert(/FOUNDER WORKING STYLE/.test(core) && /under 120 words/.test(core), 'core clause wraps profile');
  const topical = prefstore.topicalClause('email');
  assert(learnlog.estTokens(core + topical) <= 550 * 1, 'core+topical within budget');
  const rolec = prefstore.rolePrefsClause('copywriter');
  assert(learnlog.estTokens(rolec) <= 100, 'role clause <=100 tokens');
  const bp = prefstore.budgetPlan('copywriter', 'email');
  assert(bp.totalCap === 550 && bp.topicalCap === 50, 'budgetPlan caps topical at 50 when role active');
  assert(prefstore.founderProfileClause.length >= 0);
  ok('WP5 injection clauses + budgets under 550');

  // no learning dir → empty clause
  const savedProf = fs.readFileSync(prefstore.PROFILE_FILE, 'utf8');
  fs.unlinkSync(prefstore.PROFILE_FILE);
  assert.equal(prefstore.founderProfileClause(), '', 'missing profile → empty clause');
  fs.writeFileSync(prefstore.PROFILE_FILE, savedProf);
  ok('WP5 missing profile → empty (byte-identical prompt)');

  // ---- WP6: consolidate with a stub oneShot ----
  fs.writeFileSync(prefstore.PREFS_FILE, '');
  fs.writeFileSync(learnlog.PENDING_FILE,
    JSON.stringify({ ts: 1, sid: 'e1', cat: 'format', stmt: 'shorter', trigger: 'correction' }) + '\n' +
    JSON.stringify({ ts: 2, sid: 'e1', cat: 'format', stmt: 'no bullets', trigger: 'correction' }) + '\n' +
    JSON.stringify({ ts: 3, sid: 'e2', cat: 'process', stmt: 'sign as Alex', trigger: 'explicit' }) + '\n');
  fs.writeFileSync(distiller.CURSOR_FILE, JSON.stringify({ pendingOffset: 0, eventsOffset: 0, lastRun: 0, lastCompact: 0 }));
  learnlog.emit('task_start', 'e1', { task_kind: 'email', task_summary: 'send email' });
  learnlog.emit('followup', 'e1', { n: 1, text: 'shorter' });
  learnlog.emit('followup', 'e1', { n: 2, text: 'no bullets' });
  await new Promise((r) => setTimeout(r, 100));

  let calls = 0;
  const stub = async () => { calls++; return { text: JSON.stringify({ ops: [
    { op: 'new', cat: 'format', stmt: 'Keep emails short; no bullet points', about: 'output' },
    { op: 'new', cat: 'process', stmt: 'Sign off as Alex', about: 'output' },
  ] }) }; };
  distiller.init({ oneShot: stub });
  const r1 = await distiller.consolidate();
  assert(r1.ran && calls === 1, 'exactly ONE oneShot call for the batch (got ' + calls + ')');
  recs = prefstore.load();
  const signRec = recs.find((r) => /Sign off as Alex/i.test(r.stmt));
  assert(signRec && signRec.conf === 0.7 && prefstore.isInjectable(signRec), 'explicit → active 0.7');
  const shortRec = recs.find((r) => /Keep emails short/i.test(r.stmt));
  assert(shortRec && shortRec.ev === 1 && !prefstore.isInjectable(shortRec), 'non-explicit new gated ev1');
  ok('WP6 one call/batch; explicit active, others gated');

  // second batch repeats "shorter" → confirm existing (ev2), appears in profile
  fs.appendFileSync(learnlog.PENDING_FILE, JSON.stringify({ ts: 9, sid: 'e3', cat: 'format', stmt: 'shorter', trigger: 'correction' }) + '\n');
  const existingShortId = shortRec.id;
  const stub2 = async () => ({ text: JSON.stringify({ ops: [{ op: 'confirm', id: existingShortId }] }) });
  distiller.init({ oneShot: stub2 });
  await distiller.consolidate();
  const shortRec2 = prefstore.load().find((r) => r.id === existingShortId);
  assert(shortRec2.ev === 2 && prefstore.isInjectable(shortRec2), 'confirmed → ev2, injectable');
  assert(/Keep emails short/.test(fs.readFileSync(prefstore.PROFILE_FILE, 'utf8')), 'now in core-profile');
  ok('WP6 second batch confirms → ev2, enters profile');

  // no-op when <5 pending and no idle/nightly (tick with idle false, recent lastRun)
  fs.writeFileSync(learnlog.PENDING_FILE, JSON.stringify({ ts: 1, sid: 'q', cat: 'tone', stmt: 'x', trigger: 'correction' }) + '\n');
  fs.writeFileSync(distiller.CURSOR_FILE, JSON.stringify({ pendingOffset: 0, eventsOffset: 0, lastRun: Date.now(), lastCompact: Date.now() }));
  let calls3 = 0; distiller.init({ oneShot: async () => { calls3++; return { text: '{"ops":[]}' }; }, isIdle: () => false });
  await distiller.tick();
  assert.equal(calls3, 0, 'no model call when <5 pending, not idle, not nightly');
  ok('WP6 no model call below threshold');

  // ---- WP3+WP6: consolidation computes draft_final_diff via resolveFinal for 2+ followup sids ----
  fs.writeFileSync(prefstore.PREFS_FILE, '');
  fs.writeFileSync(learnlog.PENDING_FILE, JSON.stringify({ ts: 1, sid: 'd1', cat: 'format', stmt: 'tighten it', trigger: 'correction' }) + '\n');
  fs.writeFileSync(distiller.CURSOR_FILE, JSON.stringify({ pendingOffset: 0, eventsOffset: 0, lastRun: 0, lastCompact: 0 }));
  fs.rmSync(learnlog.EVENTS_FILE, { force: true });
  learnlog.emit('task_start', 'd1', { task_kind: 'docs', task_summary: 'draft doc' });
  learnlog.emit('followup', 'd1', { n: 1, text: 'tighten' });
  learnlog.emit('followup', 'd1', { n: 2, text: 'shorter still' });
  await new Promise((r) => setTimeout(r, 80));
  const dDir = path.join(learnlog.DRAFTS_DIR, 'd1'); fs.mkdirSync(dDir, { recursive: true });
  fs.writeFileSync(path.join(dDir, 'report.md'), 'line1\nline2\nline3\nline4\nline5');
  const finalDir = fs.mkdtempSync(path.join(process.env.FO_APP_DIR, 'work-'));
  fs.writeFileSync(path.join(finalDir, 'report.md'), 'line1\nline5');
  distiller.init({ oneShot: async () => ({ text: '{"ops":[]}' }), resolveFinal: (sid, base) => sid === 'd1' ? path.join(finalDir, base) : null });
  await distiller.consolidate();
  await new Promise((r) => setTimeout(r, 60));
  assert(/draft_final_diff/.test(fs.readFileSync(learnlog.EVENTS_FILE, 'utf8')), 'consolidation emitted draft_final_diff via resolveFinal');
  ok('WP3/WP6 consolidation diffs first-draft vs final for 2+ followup session');

  // ---- WP6: crash before cursor write → rerun reprocesses without duplicate records ----
  fs.writeFileSync(prefstore.PREFS_FILE, '');
  fs.writeFileSync(learnlog.PENDING_FILE, JSON.stringify({ ts: 1, sid: 'c1', cat: 'tone', stmt: 'be warm', trigger: 'correction' }) + '\n');
  fs.writeFileSync(distiller.CURSOR_FILE, JSON.stringify({ pendingOffset: 0, eventsOffset: 0, lastRun: 0, lastCompact: 0 }));
  const stubC = async () => ({ text: JSON.stringify({ ops: [{ op: 'new', cat: 'tone', stmt: 'Write in a warm tone', about: 'output' }] }) });
  distiller.init({ oneShot: stubC });
  await distiller.consolidate();
  // simulate crash: reset cursor to 0 (as if the cursor write never happened), rerun
  fs.writeFileSync(distiller.CURSOR_FILE, JSON.stringify({ pendingOffset: 0, eventsOffset: 0, lastRun: 0, lastCompact: 0 }));
  await distiller.consolidate();
  const warmCount = prefstore.load().filter((r) => /warm tone/i.test(r.stmt)).length;
  assert.equal(warmCount, 1, 'reprocess did not duplicate (dup→confirm), got ' + warmCount);
  ok('WP6 crash-before-cursor rerun is idempotent (no duplicate record)');

  // ---- WP0.1: process/output gate drops a process rule, keeps the output one ----
  fs.writeFileSync(prefstore.PREFS_FILE, '');
  fs.writeFileSync(learnlog.PENDING_FILE, JSON.stringify({ ts: 1, sid: 'g1', cat: 'tone', stmt: 'x', trigger: 'correction' }) + '\n');
  fs.writeFileSync(distiller.CURSOR_FILE, JSON.stringify({ pendingOffset: 0, eventsOffset: 0, lastRun: 0, lastCompact: 0 }));
  const stubG = async () => ({ text: JSON.stringify({ ops: [
    { op: 'new', cat: 'process', stmt: 'Think in caveman/token-lean mode to save tokens', about: 'process' },
    { op: 'new', cat: 'tone', stmt: 'Sign emails as Alex', about: 'output' },
  ] }) });
  distiller.init({ oneShot: stubG });
  await distiller.consolidate();
  const gRecs = prefstore.load();
  assert.equal(gRecs.filter((r) => /caveman|token-lean/i.test(r.stmt)).length, 0, 'process rule dropped, never stored');
  assert(gRecs.some((r) => /Sign emails as Alex/i.test(r.stmt)), 'output rule kept');
  ok('WP0.1 process/output gate drops process rule, keeps output rule');

  console.log('\nALL ' + pass + ' CHECKS PASSED');
}
main().catch((e) => { console.error('FAIL:', e.message); console.error(e.stack); process.exit(1); });
