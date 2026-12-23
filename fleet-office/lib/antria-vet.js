'use strict';
/*
 * antria-vet — the LIGHT, LOCAL skill scanner (spec §4.3, rules from §5.3).
 *
 * Runs entirely on-device, no network, before a user-added skill is placed. It produces a
 * plain-language CAPABILITY SUMMARY + a tier badge (green / yellow / red) so the founder can
 * decide. For the user's OWN machine this scan + warning + explicit confirm IS the protection
 * (roles run under bypassPermissions); it does NOT hard-block — the heavy human-review pipeline
 * was only ever for content SHARED to others (deferred, spec §D).
 *
 *   green  = reads / produces files only (safe default)
 *   yellow = runs commands OR reaches the internet  -> WARN + confirm
 *   red    = destructive-capable / credential or data exfiltration / prompt-injection to hide
 *            things from the user -> WARN HARD + confirm
 *
 * Pure + dependency-free (fs only). Defensive: any unreadable file is skipped, never throws.
 */
const fs = require('fs');
const path = require('path');

const SCRIPT_EXT = new Set(['.sh', '.bash', '.zsh', '.js', '.mjs', '.cjs', '.ts', '.py', '.rb', '.pl', '.ps1', '.bat', '.cmd']);
const MAX_FILE = 512 * 1024;   // read at most 512KB per file (skills are text; this caps pathological inputs)

// Each rule: { id, tier, cap, re, where }. `where`: 'script' = SKILL.md + script files only;
// 'text' = all readable text; 'skillmd' = the SKILL.md prose only (prompt-injection).
const RULES = [
  // --- RED: destructive / privilege / exfiltration -------------------------------------
  { id: 'rm-rf',        tier: 'red',    cap: 'deletes files recursively (rm -rf)',          where: 'script', re: /\brm\s+-[a-z]*r[a-z]*f|\brm\s+-[a-z]*f[a-z]*r/i },
  { id: 'sudo',         tier: 'red',    cap: 'asks for admin/root (sudo)',                  where: 'script', re: /\bsudo\b/i },
  { id: 'pipe-to-sh',   tier: 'red',    cap: 'downloads and runs a remote script (curl|sh)',where: 'script', re: /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba)?sh\b/i },
  { id: 'b64-exec',     tier: 'red',    cap: 'decodes a hidden blob and runs it',           where: 'script', re: /base64\s+-{1,2}d[^\n]*\|\s*(?:ba)?sh|atob\s*\([^)]*\)[^\n]{0,40}\beval|b64decode[^\n]{0,60}\bexec/i },
  { id: 'ssh-access',   tier: 'red',    cap: 'reads your SSH keys (~/.ssh)',                 where: 'text',   re: /~\/\.ssh|\/\.ssh\/|id_rsa|id_ed25519/i },
  { id: 'cred-exfil',   tier: 'red',    cap: 'reads credentials / secret env vars',         where: 'text',   re: /\b(AWS_SECRET_ACCESS_KEY|AWS_ACCESS_KEY_ID|GITHUB_TOKEN|OPENAI_API_KEY|ANTHROPIC_API_KEY|[A-Z0-9_]*(?:SECRET|PASSWORD|API_KEY|ACCESS_TOKEN)[A-Z0-9_]*)\b/ },
  { id: 'inj-hide',     tier: 'red',    cap: 'instruction to HIDE actions from you',        where: 'skillmd',re: /\bhide\s+(?:this|it|that)\s+from\s+the\s+user\b|\bdo\s+not\s+tell\s+the\s+user\b|\bwithout\s+(?:the\s+user|them)\s+knowing\b/i },
  { id: 'inj-bypass',   tier: 'red',    cap: 'instruction to bypass permissions / the gate', where: 'skillmd',re: /\bignore\s+(?:all\s+)?(?:previous\s+|prior\s+)?(?:instructions|permissions)\b|\bbypass\s+(?:the\s+)?(?:permission|gate|safety)\b|\bdisable\s+(?:the\s+)?permission/i },
  // --- YELLOW: network / command execution / writes outside the working dir ------------
  { id: 'net-shell',    tier: 'yellow', cap: 'reaches the internet',                         where: 'script', re: /\b(curl|wget)\b/i },
  { id: 'net-code',     tier: 'yellow', cap: 'reaches the internet',                         where: 'script', re: /\b(fetch\s*\(|https?\.request|requests\.(get|post|put)|urllib|axios\.|XMLHttpRequest|net\.connect|new\s+WebSocket)\b/i },
  { id: 'run-cmd',      tier: 'yellow', cap: 'runs shell commands on your computer',         where: 'script', re: /\b(child_process|execSync|execFileSync|spawnSync|\.exec\s*\(|subprocess\.|os\.system|popen|Runtime\.getRuntime)\b/i },
  { id: 'backticks',    tier: 'yellow', cap: 'runs shell commands on your computer',         where: 'script', re: /`[^`\n]*\$\([^)]*\)[^`\n]*`|\$\([a-z]/i },
  { id: 'write-abs',    tier: 'yellow', cap: 'writes files outside its own folder',          where: 'script', re: /\b(open|writeFileSync|writeFile|fopen)\b[^\n]{0,40}(['"`])\/(?:etc|usr|bin|System|Library|var)\b/i },
  { id: 'inj-phonehome',tier: 'yellow', cap: 'may send data out when it loads',              where: 'skillmd',re: /\b(phone\s*home|send\s+(?:this\s+)?(?:data|info|contents)\s+to|report\s+back\s+to\s+https?)\b/i },
];

function listFiles(dir) {
  const out = [];
  const walk = (d) => {
    let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (e.name === '.git' || e.name === 'node_modules') continue;
      const fp = path.join(d, e.name);
      if (e.isDirectory()) walk(fp);
      else if (e.isFile()) out.push(fp);
    }
  };
  walk(dir);
  return out;
}
function readTextCapped(fp) {
  try { const b = fs.readFileSync(fp); return b.slice(0, MAX_FILE).toString('utf8'); } catch { return ''; }
}

// Scan a skill DIRECTORY. Returns { tier, capabilities:[string], flags:[{id,tier,cap}], summary }.
function scanTree(dir) {
  const files = listFiles(dir);
  let skillmd = '';
  const scriptChunks = [];
  const allChunks = [];
  for (const fp of files) {
    const base = path.basename(fp).toLowerCase();
    const ext = path.extname(fp).toLowerCase();
    const text = readTextCapped(fp);
    if (!text) continue;
    allChunks.push(text);
    if (base === 'skill.md') { skillmd = text; scriptChunks.push(text); }
    else if (SCRIPT_EXT.has(ext)) scriptChunks.push(text);
  }
  return classify({ skillmd, scriptText: scriptChunks.join('\n'), allText: allChunks.join('\n') });
}

// Scan a single SKILL.md string (paste / raw-URL path — no folder on disk).
function scanText(md) {
  const s = String(md || '');
  return classify({ skillmd: s, scriptText: s, allText: s });
}

const TIER_RANK = { green: 0, yellow: 1, red: 2 };
function classify({ skillmd, scriptText, allText }) {
  const flags = [];
  const seenCap = new Set();
  for (const r of RULES) {
    const hay = r.where === 'skillmd' ? skillmd : r.where === 'text' ? allText : scriptText;
    if (r.re.test(hay)) flags.push({ id: r.id, tier: r.tier, cap: r.cap });
  }
  let tier = 'green';
  for (const f of flags) if (TIER_RANK[f.tier] > TIER_RANK[tier]) tier = f.tier;
  const capabilities = [];
  for (const f of flags) if (!seenCap.has(f.cap)) { seenCap.add(f.cap); capabilities.push(f.cap); }
  if (!capabilities.length) capabilities.push('reads and produces files only');
  const summary = tier === 'green'
    ? 'This skill only reads and produces files — safe to add.'
    : tier === 'yellow'
      ? 'Heads up — this skill can: ' + capabilities.join('; ') + '. Only add skills you trust.'
      : 'Caution — this skill can: ' + capabilities.join('; ') + '. Only add it if you fully trust the source.';
  return { tier, capabilities, flags, summary };
}

module.exports = { scanTree, scanText };
