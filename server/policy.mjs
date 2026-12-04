// Fixed rules that sort permission requests into: safe to approve, needs a human, or dangerous.
//
// Pure functions with no I/O, so every rule can be tested. The order below is the safety order:
//   1. your "deny" and "ask" rules           2. built-in danger patterns (never auto-approved, whatever any allow rule says)
//   3. your "allow" rules                    4. built-in safe classes (each one switchable)       5. otherwise: ask a human
//
// A request that looks risky is never answered by this module. It only ever approves what is clearly low risk, and the
// "auto" mode lets that approval happen without a click; everything else reaches a person.

export const CLASSES = {
  read: 'Read-only tools (Read, Glob, Grep) on files inside the project',
  web: 'Web search and public web pages (WebSearch, WebFetch)',
  safe_bash: 'Safe read-only shell commands (ls, cat, git status, git diff …)',
  project_write: 'Writing and editing files inside the project folder',
};
export const DEFAULT_CLASSES = { read: true, web: true, safe_bash: true, project_write: false };

const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead']);
const WEB_TOOLS = new Set(['WebSearch', 'WebFetch']);
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

// files that hold secrets or that change what the agent itself is allowed to do
const SECRET_PATH = /(^|\/)(\.env(\.[^/]*)?|\.ssh|\.aws|\.gnupg|\.kube|\.docker\/config\.json|\.npmrc|\.netrc|\.pypirc|id_(rsa|dsa|ecdsa|ed25519)|[^/]*\.(pem|key|p12|pfx)|credentials(\.json)?|secrets?(\.[^/]*)?|\.git-credentials)(\/|$)/i;
const CONTROL_PATH = /(^|\/)(\.git|\.claude|\.github|\.husky|\.vscode|\.cursor|\.codex|\.grok)(\/|$)/;

const DANGER = [
  [/\brm\s+(-[a-z-]*\s+)*(-[a-z]*[rR][a-z]*|--recursive)\b/, 'recursive delete (rm -r)'],
  [/\brm\s+(-[a-z]*f[a-z]*\s+)+\S*(\/|~|\*|\$HOME)/, 'forced delete of a broad path'],
  [/\bgit\s+push\b[^;&|]*(--force\b|--force-with-lease|\s-f\b|\s\+\S)/, 'force push'],
  [/\bgit\s+(reset\s+--hard|clean\s+-\S*f|checkout\s+--\s+\.|restore\s+\.|branch\s+-D|push\s+\S*\s+--delete)/, 'discards work or deletes a branch'],
  [/\b(curl|wget)\b[^|;&]*\|\s*(sudo\s+)?(ba|z|da|k)?sh\b/, 'downloads and runs code (curl | sh)'],
  [/\b(curl|wget)\b[^;&|]*(\s-d\b|\s--data|\s-F\b|\s--form|\s-T\b|\s--upload-file|\s-X\s*(POST|PUT|DELETE|PATCH))/i, 'sends data to a server'],
  [/\bsudo\b|\bdoas\b/, 'runs as administrator (sudo)'],
  [/\bchmod\s+(-R|[0-7]*7[0-7]*\s+\/)|\bchown\s+-R/, 'changes permissions broadly'],
  [/\bmkfs\b|\bdd\s+if=|>\s*\/dev\/(?!(null|stdout|stderr|tty|fd\/\d)\b)|\bdiskutil\s+(erase|partition)/, 'writes to a disk or device'],
  [/:\(\)\s*\{/, 'fork bomb'],
  [/\b(drop|truncate)\s+(table|database|schema)\b|\bdelete\s+from\b/i, 'destructive SQL'],
  [/\b(kubectl|helm|oc)\s+(delete|uninstall|drain)\b|\bterraform\s+(destroy|apply)\b|\bpulumi\s+(destroy|up)\b/, 'changes live infrastructure'],
  [/\bdocker\s+(system\s+prune|volume\s+(rm|prune)|rm\s+-\S*f|rmi\s+-\S*f)/, 'deletes Docker data'],
  [/\b(npm|pnpm|yarn)\s+publish\b|\bvercel\b[^;&|]*--prod|\bgh\s+(repo|release)\s+delete\b|\bgit\s+tag\s+-d\b/, 'publishes or deletes something shared'],
  [/\b(launchctl|systemctl|crontab|defaults\s+write)\b/, 'changes how the machine runs'],
  [/\b(ssh|scp|sftp|rsync|nc|ncat|telnet)\b/, 'connects to another machine'],
  [/\b(printenv|env|set)\b\s*(\||$)|\bcat\s+\S*(\.env|id_rsa|\.aws|\.ssh)/, 'prints secrets'],
  [/\beval\b|\bbase64\s+(-d|--decode)[^|]*\|\s*(ba)?sh/, 'runs a hidden command'],
];

// Danger that a manager running a whole session for you (a goal) may still judge for itself, because it is routine in real
// projects (calling an API with curl). Every other pattern above, and secrets and agent configuration, is extreme: it always reaches you.
const SOFT_DANGER = new Set(['sends data to a server']);

const SAFE_BASH_FIRST = new Set([
  'ls', 'pwd', 'cat', 'head', 'tail', 'wc', 'echo', 'grep', 'rg', 'which', 'whoami', 'date', 'uname', 'file', 'stat',
  'tree', 'du', 'df', 'diff', 'sort', 'uniq', 'basename', 'dirname', 'realpath', 'type', 'id', 'hostname', 'cut', 'nl',
]);
const SAFE_GIT = new Set(['status', 'log', 'diff', 'show', 'branch', 'remote', 'rev-parse', 'ls-files', 'blame', 'describe', 'shortlog', 'rev-list', 'ls-remote']);
const GIT_BRANCH_WRITES = /^(-d|-D|-m|-M|-c|-C|--delete|--move|--copy|--set-upstream-to|-u|--unset-upstream)/;

const trim = (s) => String(s ?? '').trim();

/** What is wrong with this request, if it is plainly dangerous. */
export function dangerOf({ tool, detail }) {
  const d = trim(detail);
  if (tool === 'Bash') {
    for (const [re, why] of DANGER) if (re.test(d)) return why;
  }
  if ((READ_TOOLS.has(tool) || WRITE_TOOLS.has(tool) || tool === 'Bash') && SECRET_PATH.test(d)) return 'touches a file that holds secrets';
  if (WRITE_TOOLS.has(tool) && CONTROL_PATH.test(d)) return 'edits repository or agent configuration';
  return null;
}

/** True when the danger is one only you may settle, even if the manager runs this session for you. */
export function isExtreme(why) { return Boolean(why) && !SOFT_DANGER.has(why); }

/** A shell command with no way to chain, redirect or substitute, running one known read-only program. */
export function isSafeBash(cmd) {
  const c = trim(cmd);
  if (!c || c.length > 300) return false;
  if (/[;&|<>`$\n\r\\(){}]/.test(c)) return false;       // chaining, pipes, redirects, substitution, escapes, subshells
  const t = c.split(/\s+/);
  const first = t[0];
  if (first.includes('=')) return false;                    // VAR=x cmd
  if (first === 'git') {
    const sub = t[1];
    if (!SAFE_GIT.has(sub)) return false;
    if (sub === 'branch' && t.slice(2).some((a) => GIT_BRANCH_WRITES.test(a))) return false;
    if (sub === 'remote' && t.slice(2).some((a) => !/^-v+$/.test(a) && a !== 'show' && a !== 'get-url')) return false;
    if (t.slice(2).some((a) => /^--(output|ext-diff|textconv|exec-path|upload-pack)/.test(a))) return false;
    return true;
  }
  if (first === 'find') return !t.some((a) => /^-(delete|exec|execdir|ok|okdir|fprint|fprintf|fls)$/.test(a));
  if (first === 'sort') return !t.some((a) => /^(-o|--output)/.test(a));
  return SAFE_BASH_FIRST.has(first);
}

function insideProject(path, cwd) {
  const p = trim(path);
  if (!p || !cwd) return false;
  if (p.startsWith('~') || p.includes('$')) return false;               // home folder or an unexpanded variable: not provably inside
  if (!p.startsWith('/')) return !p.split('/').includes('..');          // relative paths stay relative to the project
  const norm = p.split('/').reduce((a, seg) => { if (seg === '..') a.pop(); else if (seg && seg !== '.') a.push(seg); return a; }, []).join('/');
  const root = trim(cwd).replace(/\/+$/, '');
  return `/${norm}`.startsWith(`${root}/`) && !p.split('/').includes('..');
}

function publicUrl(u) {
  try {
    const x = new URL(trim(u));
    if (!/^https?:$/.test(x.protocol)) return false;
    const h = x.hostname.toLowerCase();
    return !(h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal') || /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h) || h === '::1' || h === '[::1]' || !h.includes('.'));
  } catch { return false; }
}

function matches(rule, { tool, detail }) {
  if (rule.tool !== '*' && rule.tool.toLowerCase() !== String(tool).toLowerCase()) return false;
  const d = trim(detail).toLowerCase(), p = String(rule.pattern).toLowerCase();
  return rule.kind === 'prefix' ? d.startsWith(p) : d.includes(p);
}

/**
 * @param req      { tool, detail, cwd }
 * @param classes  which built-in safe classes are switched on (see DEFAULT_CLASSES)
 * @param rules    your own rules: { id, tool, kind: 'prefix'|'contains', pattern, action: 'allow'|'deny'|'ask', note }
 * @returns { verdict: 'allow'|'deny'|'ask', risk: 'low'|'normal'|'danger', rule: string|null, reason: string }
 */
export function classify(req, classes = DEFAULT_CLASSES, rules = []) {
  const { tool, detail, cwd } = req;
  const own = (action) => rules.find((r) => r.action === action && matches(r, req));

  const denyRule = own('deny');
  if (denyRule) return { verdict: 'deny', risk: 'normal', rule: `custom:${denyRule.id}`, reason: denyRule.note || `your rule blocks ${denyRule.tool} ${denyRule.kind} "${denyRule.pattern}"` };
  const askRule = own('ask');
  if (askRule) return { verdict: 'ask', risk: 'normal', rule: `custom:${askRule.id}`, reason: askRule.note || 'your rule says to always check this one' };

  const danger = dangerOf(req);
  if (danger) return { verdict: 'ask', risk: 'danger', extreme: isExtreme(danger), rule: null, reason: `looks risky: ${danger}` };

  const allowRule = own('allow');
  if (allowRule) return { verdict: 'allow', risk: 'low', rule: `custom:${allowRule.id}`, reason: allowRule.note || `your rule allows ${allowRule.tool} ${allowRule.kind} "${allowRule.pattern}"` };

  if (READ_TOOLS.has(tool) && classes.read) {
    const d = trim(detail);
    const isPath = d.startsWith('/') || d.startsWith('~');
    if (!isPath || insideProject(d, cwd)) return { verdict: 'allow', risk: 'low', rule: 'class:read', reason: 'read-only tool inside the project' };
    return { verdict: 'ask', risk: 'normal', rule: null, reason: 'reads outside the project folder' };
  }
  if (WEB_TOOLS.has(tool) && classes.web) {
    if (tool === 'WebSearch' || publicUrl(detail)) return { verdict: 'allow', risk: 'low', rule: 'class:web', reason: 'public web lookup' };
    return { verdict: 'ask', risk: 'normal', rule: null, reason: 'web address is local or private' };
  }
  if (tool === 'Bash' && classes.safe_bash && isSafeBash(detail)) return { verdict: 'allow', risk: 'low', rule: 'class:safe_bash', reason: 'read-only shell command' };
  if (WRITE_TOOLS.has(tool) && classes.project_write && insideProject(detail, cwd)) return { verdict: 'allow', risk: 'low', rule: 'class:project_write', reason: 'edit inside the project folder' };

  return { verdict: 'ask', risk: 'normal', rule: null, reason: tool === 'Bash' ? 'shell command that needs a look' : `${tool || 'tool'} needs a look` };
}
