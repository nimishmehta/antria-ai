'use strict';
/*
 * TEAM WORK BOX — producer funnel (recordWorkerUpdate). Proves the fix for the founder's
 * complaint: the team's REAL progress prose (lead working narration + each specialist's recap)
 * is mirrored into the activity stream, tagged by role, carrying the actual update TEXT — so the
 * box shows substance, not "picked this up" stubs. Flag-gated; a no-op when FO_ACTIVITY is off.
 *
 * Run:  FO_ACTIVITY=1 bun test/team-work-box.test.js
 */
process.env.FO_ACTIVITY = '1';
const assert = require('assert');
const os = require('os');
const path = require('path');
const fs = require('fs');
const L = require('../public/activity-logic.js');

let passed = 0;
const ok = (c, m) => { assert.ok(c, m); console.log('  ✓ ' + m); passed++; };
const eq = (a, b, m) => { assert.strictEqual(a, b, m + ' (got ' + JSON.stringify(a) + ')'); console.log('  ✓ ' + m); passed++; };

const S = require('../server.js');
const activityStore = S.activityStore;
const recordWorkerUpdate = S.recordWorkerUpdate;

ok(typeof recordWorkerUpdate === 'function', 'server exports recordWorkerUpdate');
ok(activityStore.isEnabled(), 'FO_ACTIVITY on → activity recording enabled');

const sid = 'twb-test-' + Date.now();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  try {
    // Founder messages are NEVER mirrored into the box.
    recordWorkerUpdate(sid, { kind: 'chat', from: 'founder', text: 'which accounts are at risk?' });
    // Lead working narration → lead lane, real text, chat-mirror source.
    recordWorkerUpdate(sid, { kind: 'update', from: 'lead', text: 'Scoped it: 11 active accounts. Flagging any with usage down >20% MoM.' });
    // A heartbeat progress line → also mirrored (short status prose).
    recordWorkerUpdate(sid, { kind: 'heartbeat', from: 'lead', text: 'Cross-checking the two they both flagged.' });
    // A specialist recap (subagent) → ITS OWN role lane, identity verbatim.
    recordWorkerUpdate(sid, { kind: 'update', from: 'lead', text: 'Read 3 months of QBR notes; Northwind and Meridian keep surfacing.',
      meta: { subagent: true, who: { name: 'Cleo', role: 'Content Researcher', roleKey: 'content-researcher', icon: '📚' } } });
    // A done card / question is NOT a progress update → not mirrored.
    recordWorkerUpdate(sid, { kind: 'done', from: 'lead', text: 'All done — the at-risk list is ready.' });
    recordWorkerUpdate(sid, { kind: 'question', from: 'lead', text: 'which quarter?' });
    // An empty update → nothing recorded.
    recordWorkerUpdate(sid, { kind: 'update', from: 'lead', text: '   ' });

    await wait(120); // let the fire-and-forget appends settle

    const events = await activityStore.list(sid, {});
    const mirror = events.filter((e) => e.meta && e.meta.source === 'chat-mirror');
    eq(mirror.length, 3, 'exactly 3 progress updates mirrored (founder/done/question/empty excluded)');

    const lead = mirror.filter((e) => e.role === 'lead');
    eq(lead.length, 2, "lead's own update + heartbeat land in the lead lane");
    ok(lead.some((e) => e.label.indexOf('11 active accounts') >= 0), 'lead lane carries the REAL update text (not a stub)');
    ok(lead.some((e) => e.meta.kind === 'heartbeat'), 'a heartbeat progress line is mirrored too');

    const cleo = mirror.filter((e) => e.role === 'content-researcher');
    eq(cleo.length, 1, 'the specialist recap lands in its OWN role lane');
    eq(cleo[0].who.name, 'Cleo', 'specialist identity carried VERBATIM (name)');
    eq(cleo[0].who.icon, '📚', 'specialist identity carried VERBATIM (icon)');
    ok(cleo[0].label.indexOf('Northwind and Meridian') >= 0, 'specialist lane shows the specialist\'s real words');

    // Renderer: these events render as STACKED lanes (no tabs), each showing real text.
    const lanes = L.groupByRole(events);
    eq(lanes.length, 2, 'two stacked lanes: lead + content-researcher');
    const surf = L.surfaceHTML(events, {});
    ok(/class="box is-live"/.test(surf.html), 'live "Team Work" card (no role-done yet)');
    ok(surf.html.indexOf('11 active accounts') >= 0 && surf.html.indexOf('Northwind and Meridian') >= 0, 'box renders both roles\' real update text');
    ok(surf.html.indexOf('Cleo') >= 0 && surf.html.indexOf('📚') >= 0, 'box renders the specialist identity verbatim');
    ok(!/data-role=|rtab/.test(surf.html), 'box has NO tabs (stacked lanes)');

    // Flag OFF → recordWorkerUpdate is a no-op (no events for a fresh sid).
    process.env.FO_ACTIVITY = '';
    const sid2 = 'twb-off-' + Date.now();
    recordWorkerUpdate(sid2, { kind: 'update', from: 'lead', text: 'should not record' });
    await wait(60);
    const off = await activityStore.list(sid2, {});
    eq(off.length, 0, 'FO_ACTIVITY off → nothing recorded (zero behavior change)');
    process.env.FO_ACTIVITY = '1';

    // cleanup
    try { await activityStore.remove(sid); } catch (e) { /* */ }

    console.log('\nteam-work-box: ' + passed + ' assertions passed');
    process.exit(0);
  } catch (e) {
    console.error('\nFAILED:', e && e.message); console.error(e); process.exit(1);
  }
})();
