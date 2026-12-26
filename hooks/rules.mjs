// Guard rules for cli-agentic-coordinator: one source of truth for the Claude Code
// PreToolUse hook (hooks/guard.mjs) and the equivalent Codex hook.
//
// Two rule families:
//  1. WORKER LAUNCH: a worker CLI started directly (opencode run, vibe -p, agy -p/--print,
//     codex exec/review, copilot -p) bypasses orch (no worktree, no record, no lane, no
//     monitor). Denied, with the `orch run` command to use instead. Help/version/list use
//     of the same CLIs and anything launched by orch itself stay allowed.
//  2. DESTRUCTIVE: ported from a guard hook in the author's earlier project (MIT, same
//     author; see orch/THIRD_PARTY.md), keeping the rules that are not repository-specific.
//
// Every check returns { block: boolean, reason?: string, rule?: string }.
import { execFileSync } from 'node:child_process';
import { win32 } from 'node:path';

const ok = { block: false };
const deny = (reason, rule) => ({ block: true, reason, rule });

/* ========================================================================
 * 1. WORKER LAUNCH
 * ===================================================================== */

export const WORKERS = ['opencode', 'vibe', 'agy', 'codex', 'copilot', 'muse', 'aider', 'claude', 'grok'];

/** npm / PyPI package names that install a worker CLI. */
const PACKAGE_ALIASES = {
  'opencode-ai': 'opencode',
  '@openai/codex': 'codex',
  '@github/copilot': 'copilot',
  'mistral-vibe': 'vibe',
  'aider-chat': 'aider',
  'aider': 'aider',
  '@anthropic-ai/claude-code': 'claude',
  '@xai/grok': 'grok',
  'grok-cli': 'grok',
};

const HELP_FLAGS = new Set(['--help', '-h', '--version', '-v', '-V', '/?']);

/** codex global options that take a value (codex --help, 0.154.0). */
const CODEX_VALUE_OPTS = new Set([
  '-c', '--config', '--enable', '--disable', '--remote', '--remote-auth-token-env', '-i', '--image', '-m', '--model',
  '--local-provider', '-p', '--profile', '-s', '--sandbox', '-C', '--cd', '--add-dir', '-a', '--ask-for-approval',
]);

const orchHint = (cli) =>
  `Use orch instead: \`orch run --cli ${cli} --model <id> --dir <worktree> --handoff <file>\` ` +
  '(MCP tool `run`; `orch` = node <kit>/orch/bin/orch.mjs). It creates the record, holds the lane and monitors the run.';

/**
 * Normalise a program token to a bare lowercase name: path, quotes and a Windows
 * executable/script extension removed.
 */
export function programName(token) {
  let t = String(token || '').trim().replace(/^['"]|['"]$/g, '');
  t = t.split(/[\\/]/).pop() || '';
  t = t.toLowerCase().replace(/\.(exe|cmd|bat|ps1|com|js|mjs|cjs|py)$/, '');
  if (/^muse-bin-\d+\.\d+\.\d+-r\d+(?:\.\d+)?$/.test(t)) return 'muse';
  if (t === 'grok-agent') return 'grok';
  return t;
}

/**
 * Quote-aware split of a command line into segments (on ; newline | || & && ( ) { } and
 * a bash backtick), plus the bodies of command substitutions `$( ... )` / `...` found
 * INSIDE double-quoted strings (both bash and PowerShell execute those).
 * @returns {{segments:string[], nested:string[]}}
 */
export function splitSegments(text) {
  const segments = [];
  const nested = [];
  let cur = '';
  let q = null;
  const s = String(text || '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (q === '"' && ch === '$' && s[i + 1] === '(') {
        let depth = 0;
        let j = i + 1;
        for (; j < s.length; j++) {
          if (s[j] === '(') depth++;
          else if (s[j] === ')' && --depth === 0) break;
        }
        nested.push(s.slice(i + 2, j));
      } else if (q === '"' && ch === '`') {
        const j = s.indexOf('`', i + 1);
        if (j > i) nested.push(s.slice(i + 1, j));
      }
      cur += ch;
      if (ch === q) q = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
      cur += ch;
      continue;
    }
    // FIX c1: a PowerShell array subexpression `@( ... )` stays in its segment (it is an
    // argument list, e.g. `Start-Process x -ArgumentList @('run')`); it is ALSO scanned on
    // its own, because PowerShell executes what is inside it.
    if (ch === '@' && s[i + 1] === '(') {
      let depth = 0;
      let j = i + 1;
      let iq = null;
      for (; j < s.length; j++) {
        const c = s[j];
        if (iq) {
          if (c === iq) iq = null;
        } else if (c === '"' || c === "'") iq = c;
        else if (c === '(') depth++;
        else if (c === ')' && --depth === 0) break;
      }
      nested.push(s.slice(i + 2, j));
      cur += s.slice(i, j + 1);
      i = j;
      continue;
    }
    if (';\n\r|&(){}`'.includes(ch)) {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return { segments, nested };
}

/**
 * Whitespace tokenizer that respects quotes. Each token keeps its unquoted value and
 * the offset where it ends in the segment (for "the rest of the line" wrappers).
 * @returns {{value:string, start:number, end:number}[]}
 */
export function tokenize(seg) {
  const out = [];
  let i = 0;
  const s = String(seg);
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i >= s.length) break;
    const start = i;
    let value = '';
    let q = null;
    while (i < s.length) {
      const ch = s[i];
      if (q) {
        if (ch === q) q = null;
        else value += ch;
      } else if (ch === '"' || ch === "'") q = ch;
      else if (/\s/.test(ch)) break;
      else value += ch;
      i++;
    }
    out.push({ value, start, end: i });
  }
  return out;
}

const restOf = (seg, tok) => (tok ? seg.slice(tok.end).trim() : '');
const unquoteWhole = (s) => {
  const t = s.trim();
  return /^(['"])[\s\S]*\1$/.test(t) ? t.slice(1, -1) : t;
};

/** Decode a PowerShell -EncodedCommand payload (base64 of UTF-16LE), or null. */
function decodeEncoded(b64) {
  try {
    const txt = Buffer.from(String(b64), 'base64').toString('utf16le');
    return /[\x00-\x08\x0e-\x1f]/.test(txt) ? null : txt;
  } catch {
    return null;
  }
}

/**
 * Is this token list (one command segment) a direct worker launch? Wrappers (cmd /c,
 * powershell -Command/-EncodedCommand, bash -c, Invoke-Expression) are unwrapped and
 * scanned recursively; runners (npx, node <script>, uvx, ...) are looked through.
 * @returns {{block:boolean, reason?:string, rule?:string, cli?:string}}
 */
function checkSegment(seg, depth, vars) {
  return checkTokens(tokenize(seg), depth, vars, seg);
}

function checkTokens(toks, depth, vars, rawSeg = null) {
  if (depth > MAX_NESTING) {
    return deny(`Blocked: the command nests shells/wrappers more than ${MAX_NESTING} levels deep, too deep for the guard to inspect. Run it without the extra wrapping.`, 'nesting-too-deep');
  }
  let i = 0;
  // FIX c1: a `$name` / `${name}` token is read through the variables assigned earlier in
  // the same command text (see collectVars).
  const val = (k) => (toks[k] ? resolveVar(toks[k].value, vars) : '');
  if ((toks[1] && toks[1].value === '=') || (toks[0] && /^\$[\w:]+=/.test(toks[0].value))) return ok; // an assignment, not a call
  // leading noise: PowerShell call/dot operators, env assignments, prefix commands
  for (;;) {
    const v = val(i);
    const low = v.toLowerCase();
    if (!v) return ok;
    const prefix = (programName(v) || '').toLowerCase();
    if (v === '&' || v === '.' || SHELL_KEYWORDS.has(v) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(v)) {
      i++;
      continue;
    }
    if (PREFIX_COMMANDS.has(prefix) || PREFIX_COMMANDS.has(low)) {
      const values = toks.map((t) => t.value);
      const skipped = prefixArgs(values, i + 1, PREFIX_COMMANDS.has(prefix) ? prefix : low);
      if (skipped.unknown) return deny('Blocked: a prefix option the guard cannot inspect. Run the command without that option.', 'wrapper-option');
      i = skipped.next;
      continue;
    }
    const wrap = prefix;
    if (WRAPPER_COMMANDS.has(wrap)) {
      const values = toks.map((t) => t.value);
      const skipped = wrapperArgs(values, i + 1, wrap);
      if (skipped.unknown) return deny('Blocked: a wrapper option the guard cannot inspect. Run the command without that option.', 'wrapper-option');
      if (skipped.commandAt !== undefined) {
        const command = skipped.commandAt < values.length ? String(values[skipped.commandAt]) : '';
        const inner = command.startsWith('--command=') ? command.slice('--command='.length) : command;
        return checkText(inner, depth + 1, vars);
      }
      i = skipped.next;
      continue;
    }
    if ((programName(v) || '').toLowerCase() === 'env') {
      const values = toks.map((t) => t.value);
      const r = envArgs(values, i + 1);
      if (r.unknown) return deny('Blocked: an env option the guard cannot inspect. Run the command without that option.', 'env-option');
      if (r.split !== null) {
        // GNU env parses the split words as its own arguments again (options included),
        // so re-read them as `env ...` rather than taking the first word as the program.
        const combined = ['env', ...tokenize(r.split).map((t) => t.value), ...values.slice(r.next)];
        const d = checkTokens(combined.map((value) => ({ value, start: 0, end: 0 })), depth + 1, vars);
        if (d.block) return d;
        return ok;
      }
      i = r.next;
      continue;
    }
    if (low === 'start') {
      // cmd `start ["title"] [/b /wait ...] program ...`
      i++;
      if (toks[i] && rawSeg !== null && /^['"]/.test(rawSeg.slice(toks[i].start, toks[i].start + 1)) && !WORKERS.includes(programName(val(i)))) i++;
      else if (toks[i] && rawSeg === null && !WORKERS.includes(programName(val(i))) && !/^\/[a-z]+$/i.test(val(i)) && toks[i + 1]) i++;
      while (/^\/[a-z]+$/i.test(val(i))) i++;
      continue;
    }
    break;
  }
  const prog = programOf(val(i));
  const args = toks.slice(i + 1).map((t, k) => val(i + 1 + k));

  // orch itself is the sanctioned launcher. Confirming or dismissing an owner
  // action is the owner's command, so a hooked agent shell cannot run it.
  if (prog === 'orch') return ownerConfirmCommand(args) ? denyOwnerConfirm() : ok;

  const restArgvText = (k) => (rawSeg !== null
    ? unquoteWhole(restOf(rawSeg, toks[k]))
    : (toks.length === k + 2 ? val(k + 1) : toks.slice(k + 1).map((t) => valFromString(t.value)).join(' ')));
  function valFromString(s) {
    return s && !/[\s'"`;|&(){}<>$]/.test(s) ? s : `"${String(s).replace(/"/g, '')}"`;
  }
  const wrapped = checkExecWrapper(prog, args, depth, vars);
  if (wrapped) return wrapped;

  // wrappers -> recurse into the wrapped command text
  if (prog === 'cmd') {
    const k = toks.findIndex((t, idx) => idx > i && /^\/[ck]$/i.test(t.value));
    return k > 0 ? checkText(restArgvText(k), depth + 1, vars) : ok;
  }
  if (prog === 'powershell' || prog === 'pwsh') {
    for (let k = i + 1; k < toks.length; k++) {
      const v = toks[k].value.toLowerCase();
      if (/^-(e|ec|en|enc|enco|encod|encode|encoded|encodedc\w*)$/.test(v)) {
        const decoded = decodeEncoded(val(k + 1));
        return decoded ? checkText(decoded, depth + 1, vars) : ok;
      }
      if (/^-c(o(m(m(a(n(d)?)?)?)?)?)?$/.test(v)) return checkText(restArgvText(k), depth + 1, vars);
      if (/^-f(i(le?)?)?$/.test(v)) return ok;
    }
    return ok;
  }
  if (['bash', 'sh', 'zsh', 'dash', 'wsl'].includes(prog)) {
    const k = shellCommandAt(prog, args);
    return k >= 0 ? checkText(args[k], depth + 1, vars) : ok;
  }
  if (prog === 'invoke-expression' || prog === 'iex') return checkText(restArgvText(i), depth + 1, vars);
  if (prog === 'start-process' || prog === 'saps') {
    let file = null;
    let inArgs = false;
    const rest = [];
    const PARAM = /^-(filepath|argumentlist|args|workingdirectory|redirectstandard\w*|windowstyle|verb|credential|wait|nonewwindow|passthru|loaduserprofile|usenewenvironment|environment)$/;
    for (let k = i + 1; k < toks.length; k++) {
      const v = toks[k].value;
      const low = v.toLowerCase();
      if (/^-(filepath|fi\w*)$/.test(low)) {
        file = val(++k);
        inArgs = false;
      } else if (/^-(argumentlist|args|ar\w*)$/.test(low)) inArgs = true;
      else if (/^-(workingdirectory|redirectstandard\w*|windowstyle|verb|credential)$/.test(low)) {
        k++;
        inArgs = false;
      } else if (PARAM.test(low)) inArgs = false;
      else if (inArgs || file) rest.push(...resolveVar(v, vars).split(/[\s,()@]+/).filter(Boolean));
      else file = resolveVar(v, vars);
    }
    if (!file) return ok;
    if (programOf(file) === 'orch') return ownerConfirmCommand(rest) ? denyOwnerConfirm() : ok;
    return judgeWorker(programOf(file), rest);
  }

  // runners that execute a package or a script
  let worker = WORKERS.includes(prog) ? prog : null;
  let wargs = args;
  const SCRIPT_RUNNERS = ['node', 'bun', 'deno', 'python', 'python3', 'py'];
  const findPackage = (from) => {
    for (let k = from; k < args.length; k++) {
      const a = args[k];
      if (a === '--') continue;
      if (/^-/.test(a)) {
        if (['-p', '--package', '-r', '--require', '--import', '--from', '--with'].includes(a)) k++;
        continue;
      }
      // FIX c5: for a script runner, a script is the worker only when it lives in the
      // worker's INSTALLED package - never a local file that merely shares the name.
      const name = SCRIPT_RUNNERS.includes(prog) ? installedWorkerScript(a) : PACKAGE_ALIASES[a.replace(/@[^/@]*$/, '')] || PACKAGE_ALIASES[a] || programName(a);
      return WORKERS.includes(name) ? { name, at: k } : { name: null, at: k };
    }
    return { name: null, at: -1 };
  };
  if (!worker) {
    let from = -1;
    if (['npx', 'bunx', 'pnpx', 'uvx', ...SCRIPT_RUNNERS].includes(prog)) from = 0;
    else if (['pnpm', 'yarn', 'npm'].includes(prog) && ['dlx', 'exec', 'x'].includes(args[0])) from = 1;
    else if (prog === 'pipx' && args[0] === 'run') from = 1;
    else if (prog === 'uv' && (args[0] === 'run' || (args[0] === 'tool' && args[1] === 'run'))) from = args[0] === 'tool' ? 2 : 1;
    if (from >= 0) {
      const p = findPackage(from);
      if (p.at >= 0 && programName(args[p.at]) === 'orch') {
        // node <kit>/orch/bin/orch.mjs ...
        return ownerConfirmCommand(args.slice(p.at + 1)) ? denyOwnerConfirm() : ok;
      }
      if (p.name) {
        worker = p.name;
        wargs = args.slice(p.at + 1);
      }
    }
  }
  return worker ? judgeWorker(worker, wargs) : ok;
}

const OWNER_CONFIRM_DENY = 'Blocked: confirming or dismissing an owner action is the owner\'s command. Ask the owner to confirm or dismiss it in the desktop app, or to run orch foreman pending confirm or dismiss themselves.';

function denyOwnerConfirm() {
  return deny(OWNER_CONFIRM_DENY, 'owner-confirm');
}

/** True when orch argv confirms or dismisses a pending owner action. */
function ownerConfirmCommand(argv) {
  const words = [];
  for (let i = 0; i < argv.length; i++) {
    const tok = String(argv[i] ?? '');
    if (tok === '--') {
      words.push(...argv.slice(i + 1).map((part) => String(part)));
      break;
    }
    if (tok.startsWith('--')) {
      const name = tok.slice(2).split('=')[0];
      if (!tok.includes('=') && (name === 'state-root' || name === 'config' || name === 'roster' || name === 'by')) i++;
      continue;
    }
    words.push(tok);
  }
  const foreman = words.indexOf('foreman');
  return foreman >= 0 && words[foreman + 1] === 'pending' && (words[foreman + 2] === 'confirm' || words[foreman + 2] === 'dismiss');
}

/** Given a worker CLI and its arguments, is this a headless model launch? */
export function judgeWorker(cli, args) {
  const a = args.map((x) => String(x));
  if (a.some((x) => HELP_FLAGS.has(x) || x === 'help')) return ok;
  const hasFlag = (...names) => a.some((x) => names.includes(x) || names.some((n) => n.startsWith('-') && x.startsWith(`${n}=`)));
  let launch = null;
  if (cli === 'opencode') {
    if (a.includes('run')) launch = 'opencode run';
  } else if (cli === 'codex') {
    // the subcommand is the first positional after the global options
    for (let k = 0; k < a.length; k++) {
      const x = a[k];
      if (x.startsWith('-')) {
        if (CODEX_VALUE_OPTS.has(x)) k++;
        continue;
      }
      if (x === 'exec' || x === 'e') launch = 'codex exec';
      else if (x === 'review') launch = 'codex review';
      break;
    }
  } else if (cli === 'vibe') {
    if (hasFlag('-p', '--prompt')) launch = 'vibe -p';
  } else if (cli === 'agy') {
    if (hasFlag('-p', '--print', '--prompt')) launch = 'agy -p';
  } else if (cli === 'copilot') {
    if (hasFlag('-p', '--prompt')) launch = 'copilot -p';
  } else if (cli === 'muse') {
    if (a.includes('exec') || a.includes('serve')) launch = 'muse exec/serve';
  } else if (cli === 'aider') {
    // aider's argument parser also takes unique prefixes (`--mess`, `--message-f`) and glued short values (`-mhello`)
    const messageLike = (x) => (x.startsWith('--') ? x.length > 3 && ['--msg', '--message', '--message-file'].some((o) => o.startsWith(x.split('=')[0])) : /^-[mf]./.test(x));
    if (hasFlag('-m', '--msg', '--message', '--message-file', '-f') || a.some(messageLike)) launch = 'aider --message/--message-file';
  } else if (cli === 'claude') {
    // headless print mode only: interactive `claude`, `claude mcp ...`, `claude auth ...` stay allowed
    if (hasFlag('-p', '--print')) launch = 'claude -p';
  } else if (cli === 'grok') {
    // headless print/exec mode only: interactive `grok`, `grok agent stdio`, `grok login` stay allowed
    if (hasFlag('-p', '--print', '--prompt') || a.includes('exec')) launch = 'grok -p';
  }
  if (!launch) return ok;
  return { ...deny(`Blocked: a direct \`${launch}\` launch bypasses orch. ${orchHint(cli)}`, 'worker-launch'), cli };
}

/** Is this script path inside an installed worker package (node_modules / site-packages)? */
function installedWorkerScript(p) {
  const s = '/' + String(p).replace(/\\/g, '/').toLowerCase();
  for (const [pkg, w] of Object.entries(PACKAGE_ALIASES)) {
    if (s.includes(`/node_modules/${pkg}/`) || s.includes(`/site-packages/${pkg.replace(/-/g, '_')}/`)) return w;
  }
  const name = programName(p);
  if (WORKERS.includes(name) && /\/(node_modules|site-packages)\//.test(s)) return name;
  return null;
}

/**
 * FIX c1: variables assigned in the command text itself, PowerShell (`$exe = 'opencode'`,
 * `$exe = (Get-Command codex).Source`) and POSIX (`exe=opencode`), stored unquoted. In the
 * program position an expression value is read by `programOf` (the worker it names, if any).
 * A variable set in an EARLIER command, a script or a profile is not visible to a text guard.
 */
export function collectVars(text, outer = {}) {
  const vars = { ...outer };
  const s = String(text || '');
  const put = (name, raw) => {
    vars[name.toLowerCase()] = String(raw || '').trim().replace(/^(['"])([\s\S]*)\1$/, '$2');
  };
  for (const m of s.matchAll(/\$(?:env:)?([A-Za-z_]\w*)\s*=\s*([^;\n|&]+)/g)) put(m[1], m[2]);
  for (const m of s.matchAll(/(?:^|[;&|\n]\s*)([A-Za-z_]\w*)=("[^"]*"|'[^']*'|[^\s;|&)]+)/g)) put(m[1], m[2]);
  return vars;
}

const WORKER_WORD = /(?:^|[\\/\s'"(])(opencode|vibe|agy|codex|copilot|muse(?:-bin-\d+\.\d+\.\d+-r\d+(?:\.\d+)?)?|aider|claude|grok(?:-agent)?)(?:\.(?:exe|cmd|bat|ps1))?(?=$|[\s'")])/i;

/** Program name of a (resolved) token; an expression such as `(Get-Command codex).Source` names its worker. */
function programOf(v) {
  const n = programName(v);
  if (!/[\s(]/.test(String(v))) return n;
  const w = WORKER_WORD.exec(String(v));
  return w ? programName(w[1]) : n;
}

function resolveVar(token, vars) {
  const m = /^\$(?:env:)?\{?([A-Za-z_]\w*)\}?$/.exec(String(token));
  if (!m || !vars) return token;
  const v = vars[m[1].toLowerCase()];
  return v === undefined ? token : v;
}

/** Wrapper nesting deeper than this is refused rather than half-inspected (FIX c1). */
export const MAX_NESTING = 8;

function checkText(text, depth, outerVars = {}) {
  if (depth > MAX_NESTING) {
    return deny(`Blocked: the command nests shells/wrappers more than ${MAX_NESTING} levels deep, too deep for the guard to inspect. Run it without the extra wrapping.`, 'nesting-too-deep');
  }
  // Keep a literal PowerShell executable lookup together before parentheses split
  // command segments. This resolves only known worker names, never executes lookup.
  text = String(text).replace(/\(\s*Get-Command\s+("[^"]+"|'[^']+'|[^\s()]+)\s*\)\.Source/gi,
    (expression, literal) => WORKERS.includes(programName(literal)) ? literal : expression);
  const vars = collectVars(text, outerVars);
  const { segments, nested } = splitSegments(text);
  for (const seg of segments) {
    const r = checkSegment(seg, depth, vars);
    if (r.block) return r;
  }
  for (const n of nested) {
    const r = checkText(n, depth + 1, vars);
    if (r.block) return r;
  }
  return ok;
}

/**
 * Worker-launch check for a whole Bash/PowerShell command string.
 * LIMITATION (stated, not hidden): this reads command TEXT. It catches the direct forms and
 * the common wrappers; it cannot see a launch from a script file, an alias or function, or
 * a variable set in an earlier command. It prevents accidents; it is not a sandbox.
 */
export function checkWorkerLaunch(command) {
  return checkText(String(command || ''), 0);
}

/* ========================================================================
 * 2. DESTRUCTIVE (ported; see orch/THIRD_PARTY.md)
 * ===================================================================== */

function git(args, cwd) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 8000,
      windowsHide: true,
    }).trim();
  } catch {
    return null;
  }
}

function destructiveSegments(command) {
  return command
    .split(/&&|\|\||;|\|/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function argsAfter(segment, re) {
  const m = segment.match(re);
  if (!m) return null;
  return m[1]
    .trim()
    .split(/\s+/)
    .map((a) => a.replace(/^['"]|['"]$/g, ''))
    .filter((a) => a && !a.startsWith('-'));
}

// Fails closed: if git cannot answer, the paths are treated as dirty.
function dirtyPaths(paths, cwd) {
  if (paths.length === 0 || paths.some((p) => p === '.' || p.includes('*'))) return true;
  const out = git(['status', '--porcelain', '--', ...paths], cwd);
  return out === null || out.length > 0;
}

// Also catches globs (.env*, .env.?) that would expand to secret files.
const ENV_FILE = /(^|[\s"'=/\\(<@])\.env(\.(?!example\b)[\w.*?-]+|[*?][\w.*?-]*)?(?=$|[\s"'/\\;|&)])/;

// Windows recursive deletes: Remove-Item or an alias with any abbreviation of -Recurse,
// and cmd rmdir/rd/del/erase with /s.
const PS_RECURSIVE_DELETE = /\b(Remove-Item|ri|rm|rmdir|rd|del|erase)\b.*\s-r(e(c(u(r(se?)?)?)?)?)?\b/i;
const CMD_RECURSIVE_DELETE = /\b(rmdir|rd|del|erase)\b.*\s\/s\b/i;

// A delete is exempt only when every target in that segment is inside the Claude
// scratch/temp area (flags such as -rf or /s /q are ignored).
const SCRATCH_PATH = /[/\\]Temp[/\\]claude[/\\]/i;
function onlyScratchTargets(seg) {
  const targets = seg
    .split(' ')
    .slice(1)
    .map((a) => a.replace(/^['"]|['"]$/g, ''))
    .filter((a) => a && !a.startsWith('-') && !/^\/[A-Za-z]{1,2}$/.test(a));
  return targets.length > 0 && targets.every((t) => SCRATCH_PATH.test(t));
}

/** git global options that take a separate value (`git -C <dir> ...`, `git -c k=v ...`). */
const GIT_VALUE_OPTS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--exec-path', '--super-prefix', '--list-cmds', '--attr-source']);

/**
 * FIX c2: bring every git invocation in a segment to the canonical `git <subcommand> ...`
 * form: a `git.exe` / full-path executable becomes `git`, and the global options between
 * the executable and the subcommand (-C, -c, --git-dir, --work-tree, --no-pager, -p, ...)
 * are removed, so every git rule sees the subcommand directly after `git`. A `-C <dir>`
 * also moves the working directory used by the dirty-path checks.
 * @returns {{seg:string, cwd:string}}
 */
export function normalizeGit(seg, cwd) {
  const toks = tokenize(seg);
  const k0 = toks.findIndex((t) => programName(t.value) === 'git');
  if (k0 < 0) return { seg, cwd };
  let dir = cwd;
  let k = k0 + 1;
  while (k < toks.length) {
    const v = toks[k].value;
    if (!v.startsWith('-')) break;
    const name = v.includes('=') ? v.slice(0, v.indexOf('=')) : v;
    if (name === '-C' && !v.includes('=')) {
      const d = toks[k + 1] ? toks[k + 1].value : '';
      dir = d ? (/^([A-Za-z]:|[\\/])/.test(d) ? d : `${dir || '.'}/${d}`) : dir;
      k += 2;
    } else if (GIT_VALUE_OPTS.has(name) && !v.includes('=')) k += 2;
    else k += 1; // --no-pager, -p, -P, --bare, --no-optional-locks, --git-dir=x, ...
  }
  const before = seg.slice(0, toks[k0].start);
  const after = k < toks.length ? seg.slice(toks[k].start) : '';
  return { seg: `${before}git ${after}`.trim(), cwd: dir };
}

export function checkDestructive(rawCommand, cwd) {
  const command = String(rawCommand || '').replace(/\s+/g, ' ');
  for (const rawSeg of destructiveSegments(command)) {
    const scratchOnly = onlyScratchTargets(rawSeg);
    const { seg, cwd: gitCwd } = normalizeGit(rawSeg, cwd);
    if (/\brm\s+(-\w*r\w*f\w*|-\w*f\w*r\w*|-r\s+-f|-f\s+-r|--recursive\s+--force|--force\s+--recursive)\b/.test(seg) && !scratchOnly)
      return deny(
        "Blocked: recursive forced delete (rm -rf). Deleting files needs the owner's explicit consent; stop and explain what would be removed. An orch worktree is removed with `orch worktree remove <id>`.",
        'rm-rf',
      );
    if ((PS_RECURSIVE_DELETE.test(seg) || CMD_RECURSIVE_DELETE.test(seg)) && !scratchOnly)
      return deny("Blocked: recursive delete. Deleting files needs the owner's explicit consent. An orch worktree is removed with `orch worktree remove <id>`.", 'recursive-delete');
    if (/\bgit\s+push\b/.test(seg) && /(\s--force\b|\s-[A-Za-z]*f[A-Za-z]*\b|\s--force-with-lease\b|\s\+[\w/.-]+)/.test(seg))
      return deny('Blocked: force push rewrites shared history.', 'force-push');
    if (/\bgit\s+reset\b.*--hard\b/.test(seg)) return deny('Blocked: git reset --hard discards work irrecoverably.', 'reset-hard');
    if (/\bgit\s+clean\b.*\s-\w*f/.test(seg)) return deny('Blocked: git clean -f deletes untracked files irrecoverably.', 'git-clean');
    if (/\bgit\s+branch\b.*(\s-[A-Za-z]*D[A-Za-z]*\b|\s-(?=[A-Za-z]*d)(?=[A-Za-z]*f)[A-Za-z]+\b|\s-[A-Za-z]*d[A-Za-z]*\b.*(?:\s-[A-Za-z]*f[A-Za-z]*\b|\s--force\b)|(?:\s--delete\b.*(?:\s-[A-Za-z]*f[A-Za-z]*\b|\s--force\b))|(?:\s--force\b.*\s--delete\b))/.test(seg))
      return deny('Blocked: force-deleting a branch. For an orch slice branch use `orch worktree remove <id> --delete-branch` (refuses unmerged work).', 'branch-force-delete');
    if (/\bgit\s+stash\s+(drop|clear)\b/.test(seg)) return deny('Blocked: dropping stashes loses work.', 'stash-drop');

    const checkoutPaths = argsAfter(seg, /\bgit\s+checkout\b[^]*?\s--\s+(.*)$/);
    if (checkoutPaths && dirtyPaths(checkoutPaths, gitCwd))
      return deny(
        'Blocked: git checkout -- over uncommitted changes destroys them. Use `git show <ref>:<path>` to inspect, or commit/stash first.',
        'checkout-dirty',
      );
    if ((/\bgit\s+restore\b/.test(seg) && !/--staged\b/.test(seg)) || /\bgit\s+restore\b.*--worktree\b/.test(seg)) {
      const restorePaths = argsAfter(seg, /\bgit\s+restore\b(.*)$/) || [];
      if (dirtyPaths(restorePaths, gitCwd)) return deny('Blocked: git restore over uncommitted changes destroys them. Commit or stash first.', 'restore-dirty');
    }

    if (/\bdrop\s+(database|schema|table)\b/i.test(seg))
      return deny('Blocked: DROP statement. Schema changes go through a migration with the owner\'s approval.', 'sql-drop');
    if (ENV_FILE.test(seg)) return deny('Blocked: .env files hold secrets. Do not read, print or modify them.', 'env-file');

    if (/\bgit\s+(commit|push)\b/.test(seg) && /(\s--no-verify\b|\bcommit\b.*\s-\w*n\w*\b)/.test(seg))
      return deny("Blocked: --no-verify skips the repository's git hooks.", 'no-verify');
  }
  return ok;
}

/** .env paths for the file tools (Read / Edit / Write / MultiEdit / NotebookEdit). */
export function checkPath(filePath) {
  if (!filePath) return ok;
  const name = win32.basename(String(filePath));
  if (/^\.env(\..+)?$/i.test(name) && name.toLowerCase() !== '.env.example')
    return deny('Blocked: .env files hold secrets. Do not read or modify them.', 'env-file');
  return ok;
}

/**
 * Consume `env`'s own options starting at `start` (the token after `env`).
 * Returns { next, split, unknown }: `next` indexes the executable (or, after
 * -S/--split-string, the trailing arguments), `split` is the split-string
 * template (a command combined with the trailing arguments), and `unknown`
 * marks an option the guard does not know how to skip. Signal options only
 * take attached values (`--block-signal=INT`); without `=` the next token is
 * the executable.
 */
function envArgs(vals, start) {
  let j = start;
  for (; j < vals.length; j++) {
    const o = String(vals[j]);
    if (o === '--') return { next: j + 1, split: null, unknown: false };
    if (o === '-' || o === '-i' || o === '--ignore-environment') continue;
    if (/^--unset=/.test(o) || /^-u./.test(o)) continue;
    if (o === '-u' || o === '--unset') {
      if (!o.includes('=')) j++;
      continue;
    }
    const m = /^(-S|--split-string)(=(.*))?$/.exec(o);
    if (m) {
      const split = m[3] !== undefined ? m[3] : String(vals[j + 1] ?? '');
      // GNU env expands escapes (\_ is a space), ${VAR} and # comments in the split string;
      // the guard's tokenizer does not, so such a string cannot be inspected: refuse it.
      if (/[\\$#]/.test(split)) return { next: j, split: null, unknown: true };
      return { next: m[3] !== undefined ? j + 1 : j + 2, split, unknown: false };
    }
    if (/^--(block|default)-signal(=|$)/.test(o)) continue;
    if (o.startsWith('-')) return { next: j, split: null, unknown: true };
    break;
  }
  return { next: j, split: null, unknown: false };
}

/** Shell words that stand before a command without being one. */
const SHELL_KEYWORDS = new Set(['!', 'if', 'then', 'elif', 'else', 'while', 'until', 'do', 'coproc', '{']);

/**
 * Read a clustered or attached short-option token (`-0r`, `-n1`, `-nu`) against the known
 * options. Returns null when a letter is unknown, else whether the last option still takes
 * its value from the next token, and which value option it was.
 * @param {string} tok
 * @param {Set<string>} valueOpts
 * @param {Set<string>} flagOpts
 * @param {Set<string>} [optionalOpts] options whose value can only be attached
 * @returns {{takesNext: boolean, option: string|null}|null}
 */
function shortCluster(tok, valueOpts, flagOpts, optionalOpts = new Set()) {
  if (!/^-[^-]/.test(tok)) return null;
  for (let n = 1; n < tok.length; n++) {
    const option = `-${tok[n]}`;
    if (valueOpts.has(option)) return { takesNext: n === tok.length - 1, option };
    if (optionalOpts.has(option)) return { takesNext: false, option };
    if (!flagOpts.has(option)) return null;
  }
  return { takesNext: false, option: null };
}

/**
 * Index of the command string of `bash -c`, `bash -lc`, `sh -ec`, ... in a shell's own
 * arguments, or -1. The string is the first operand after the options, wherever the `c` is.
 * wsl passes a command line on, so there the first `-c` cluster anywhere counts.
 */
function shellCommandAt(prog, args) {
  const isCommandFlag = (tok) => /^-[A-Za-z]*c[A-Za-z]*$/.test(tok);
  if (prog === 'wsl') {
    const at = args.findIndex((tok) => isCommandFlag(String(tok)));
    return at < 0 || at + 1 >= args.length ? -1 : at + 1;
  }
  let found = false;
  let k = 0;
  for (; k < args.length; k++) {
    const tok = String(args[k]);
    if (tok === '--' || tok === '-') { k++; break; }
    if (!/^[-+]/.test(tok)) break;
    if (tok === '--rcfile' || tok === '--init-file') { k++; continue; }
    if (tok.startsWith('--')) continue;
    if (isCommandFlag(tok)) found = true;
    // -o and -O (also inside a cluster) read an option name from the next token.
    if (/^[-+][A-Za-z]*[oO]/.test(tok)) k++;
  }
  return found && k < args.length ? k : -1;
}

const PREFIX_COMMANDS = new Set(['call', 'exec', 'nohup', 'time', 'command', 'builtin']);
const WRAPPER_COMMANDS = new Set(['sudo', 'timeout', 'nice', 'setsid', 'stdbuf', 'ionice', 'taskset', 'flock', 'runuser', 'doas', 'pkexec', 'systemd-run']);

function wrapperArgs(parts, start, kind) {
  let j = start;
  let tasksetCpu = false;
  let runuserUser = false;
  const sudoValue = new Set(['-u', '--user', '-g', '--group', '-h', '--host', '-p', '--prompt', '-C', '--close-from', '-T', '--command-timeout', '-R', '--chroot', '-D', '--chdir', '--role', '--type']);
  const sudoFlag = new Set(['-A', '--askpass', '-b', '--background', '-E', '--preserve-env', '-e', '--edit', '-H', '--set-home', '-K', '--remove-timestamp', '-k', '--reset-timestamp', '-n', '--non-interactive', '-P', '--preserve-groups', '-S', '--stdin', '-s', '--shell', '-v', '--validate']);
  const timeoutValue = new Set(['-s', '--signal', '-k', '--kill-after']);
  const timeoutFlag = new Set(['-v', '-f', '-p']);
  const niceValue = new Set(['-n', '--adjustment']);
  const stdbufValue = new Set(['-i', '--input', '-o', '--output', '-e', '--error']);
  const ioniceValue = new Set(['-c', '--class', '-n', '--classdata', '-p', '--pid', '-P', '-u', '--uid']);
  const tasksetValue = new Set(['-c', '--cpu-list', '-p', '--pid']);
  const flockValue = new Set(['-w', '--timeout', '--wait', '-E', '--conflict-exit-code']);
  const runuserValue = new Set(['-u', '--user', '-g', '--group', '-G', '--supp-group', '-s', '--shell', '-w', '--whitelist-environment']);
  const doasValue = new Set(['-u', '-C']);
  const pkexecValue = new Set(['--user']);
  const systemdValue = new Set(['-p', '--property', '-E', '--setenv', '--uid', '--gid', '-u', '--unit', '--description', '--slice', '--nice', '--working-directory', '-d', '--machine', '-M', '--host', '-H', '--service-type']);
  const systemdFlag = new Set(['--scope', '--user', '--system', '--remain-after-exit', '--same-dir', '-t', '--tty', '-q', '--quiet', '--wait', '-G', '--collect', '--no-ask-password']);
  /** @type {Record<string, [Set<string>, Set<string>]>} */
  const clusterOptions = {
    sudo: [sudoValue, sudoFlag],
    timeout: [timeoutValue, timeoutFlag],
    ionice: [ioniceValue, new Set(['-t'])],
    taskset: [tasksetValue, new Set(['-a'])],
    flock: [flockValue, new Set(['-s', '-x', '-u', '-n', '-o', '-F'])],
    runuser: [runuserValue, new Set(['-m', '-p', '-l'])],
    doas: [doasValue, new Set(['-n', '-s', '-L'])],
    'systemd-run': [systemdValue, new Set(['-t', '-q', '-G'])],
  };
  const takeValue = (names) => {
    const o = String(parts[j]);
    const name = o.includes('=') ? o.slice(0, o.indexOf('=')) : o;
    if (!names.has(name)) return false;
    if (!o.includes('=') && !/^-[^-].+/.test(o)) j++;
    return true;
  };
  for (; j < parts.length; j++) {
    const o = String(parts[j]);
    if (o === '--') return { next: j + 1, unknown: false };
    if (!o.startsWith('-') || o === '-') break;
    const name = o.includes('=') ? o.slice(0, o.indexOf('=')) : o;
    if (kind === 'runuser' && (name === '--user' || /^-[mpl]*u/.test(o))) runuserUser = true;
    if (kind === 'sudo' && sudoValue.has(name) && !o.includes('=')) { j++; continue; }
    if (kind === 'timeout' && timeoutValue.has(name) && !o.includes('=')) { j++; continue; }
    if (kind === 'sudo' && (sudoValue.has(name) || sudoFlag.has(name) || sudoFlag.has(o))) continue;
    if (kind === 'timeout' && (timeoutValue.has(name) || o.startsWith('--'))) continue;
    if (kind === 'nice' && (takeValue(niceValue) || /^-\d+$/.test(o) || /^-n\d+$/.test(o))) continue;
    if (kind === 'setsid' && (/^-[cfw]+$/.test(o) || ['--ctty', '--fork', '--wait'].includes(name))) continue;
    if (kind === 'stdbuf' && (takeValue(stdbufValue) || /^-[ioe].+/.test(o))) continue;
    if (kind === 'ionice' && (takeValue(ioniceValue) || o === '-t' || o === '--ignore' || /^-[cn]\d+$/.test(o))) continue;
    if (kind === 'taskset' && takeValue(tasksetValue)) { if (name === '-c' || name === '--cpu-list') tasksetCpu = true; continue; }
    if (kind === 'flock' && (name === '-c' || name === '--command')) return { next: j, unknown: false, commandAt: o.includes('=') ? j : j + 1 };
    if (kind === 'flock' && (takeValue(flockValue) || /^-[sxunoF]+$/.test(o) || ['--shared', '--exclusive', '--unlock', '--nonblock', '--nb', '--close', '--no-fork'].includes(name))) continue;
    if (kind === 'runuser' && (name === '-c' || name === '--command')) return { next: j, unknown: false, commandAt: o.includes('=') ? j : j + 1 };
    if (kind === 'runuser' && (takeValue(runuserValue) || ['-m', '-p', '--preserve-environment', '-l', '--login'].includes(o))) continue;
    if (kind === 'doas' && (takeValue(doasValue) || ['-n', '-s', '-L'].includes(o))) continue;
    if (kind === 'pkexec' && (takeValue(pkexecValue) || ['--disable-internal-agent', '--keep-environment', '--keep-env'].includes(name))) continue;
    if (kind === 'systemd-run' && (takeValue(systemdValue) || systemdFlag.has(name) || systemdFlag.has(o))) continue;
    const cluster = clusterOptions[kind] && shortCluster(o, ...clusterOptions[kind]);
    if (cluster) {
      if (kind === 'taskset' && cluster.option === '-c') tasksetCpu = true;
      if (cluster.takesNext) j++;
      continue;
    }
    return { next: j, unknown: true };
  }
  if (kind === 'timeout' && parts[j] !== undefined && !String(parts[j]).startsWith('-')) j++;
  // taskset MASK command takes a mask operand only when -c/--cpu-list did not already name the CPUs.
  // flock FILE command takes the lock file before the wrapped command.
  if (kind === 'taskset' && !tasksetCpu && parts[j] !== undefined && !String(parts[j]).startsWith('-')) j++;
  if (kind === 'flock' && parts[j] !== undefined && !String(parts[j]).startsWith('-')) j++;
  // flock FILE -c COMMAND puts the lock file before the command string.
  if (kind === 'flock' && parts[j] !== undefined) {
    const tok = String(parts[j]);
    const name = tok.includes('=') ? tok.slice(0, tok.indexOf('=')) : tok;
    if (name === '-c' || name === '--command') return { next: j, unknown: false, commandAt: tok.includes('=') ? j : j + 1 };
  }
  // runuser [options] user [command] takes a positional user when -u/--user was not given.
  // runuser ... -c COMMAND runs that command string.
  if (kind === 'runuser') {
    const commandFlag = (tok) => {
      const name = String(tok).includes('=') ? String(tok).slice(0, String(tok).indexOf('=')) : String(tok);
      return name === '-c' || name === '--command';
    };
    if (parts[j] !== undefined && commandFlag(parts[j])) {
      const tok = String(parts[j]);
      return { next: j, unknown: false, commandAt: tok.includes('=') ? j : j + 1 };
    }
    if (!runuserUser && parts[j] !== undefined && !String(parts[j]).startsWith('-')) {
      j++;
      if (parts[j] !== undefined && commandFlag(parts[j])) {
        const tok = String(parts[j]);
        return { next: j, unknown: false, commandAt: tok.includes('=') ? j : j + 1 };
      }
    }
  }
  return { next: j, unknown: false };
}

function prefixArgs(parts, start, kind) {
  const value = {
    time: new Set(['-o', '--output', '-f', '--format']),
    exec: new Set(['-a']),
  }[kind] || new Set();
  const flags = {
    time: new Set(['-p', '--portability', '-v', '--verbose', '-a', '--append', '-q', '--quiet']),
    command: new Set(['-p', '-v', '-V']),
    exec: new Set(['-c', '-l']),
  }[kind] || new Set();
  let j = start;
  for (; j < parts.length; j++) {
    const o = String(parts[j]);
    if (o === '--') return { next: j + 1, unknown: false };
    if (!o.startsWith('-') || o === '-') break;
    const name = o.includes('=') ? o.slice(0, o.indexOf('=')) : o;
    if (value.has(name)) {
      if (!o.includes('=') && !/^-[^-].+/.test(o)) j++;
      continue;
    }
    if (flags.has(name) || flags.has(o)) continue;
    const cluster = shortCluster(o, value, flags);
    if (cluster) {
      if (cluster.takesNext) j++;
      continue;
    }
    return { next: j, unknown: true };
  }
  return { next: j, unknown: false };
}

const EXEC_WRAPPERS = new Set(['xargs', 'find', 'script', 'chrt', 'nsenter', 'unshare', 'watch']);

/** Inspect a command that an exec wrapper will run. Unknown options fail closed. */
function checkExecWrapper(prog, args, depth, vars) {
  if (!EXEC_WRAPPERS.has(prog)) return null;
  if (prog === 'find') {
    for (let k = 0; k < args.length; k++) {
      if (args[k] !== '-exec' && args[k] !== '-execdir') continue;
      const command = [];
      for (let n = k + 1; n < args.length; n++) {
        const tok = String(args[n]);
        if (tok === ';' || tok === '\\;' || tok === '+') break;
        command.push(tok);
      }
      if (!command.length) return deny('Blocked: a find -exec command the guard cannot inspect. Run the command without find -exec.', 'wrapper-option');
      const inner = checkTokens(command.map((value) => ({ value, start: 0, end: 0 })), depth + 1, vars);
      if (inner.block) return inner;
    }
    return ok;
  }
  if (prog === 'script') {
    for (let k = 0; k < args.length; k++) {
      const tok = String(args[k]);
      if (tok === '-c' || tok === '--command' || (/^-[^-]+$/.test(tok) && tok.endsWith('c'))) {
        const command = args[k + 1];
        if (command === undefined) return deny('Blocked: a script command the guard cannot inspect. Run the command without that option.', 'wrapper-option');
        return checkText(String(command), depth + 1, vars);
      }
      if (tok.startsWith('--command=')) return checkText(tok.slice('--command='.length), depth + 1, vars);
      if (/^-c.+/.test(tok)) return checkText(tok.slice(2), depth + 1, vars);
    }
    return ok;
  }
  const valueOptions = {
    xargs: new Set(['-a', '--arg-file', '-d', '--delimiter', '-E', '-I', '-L', '-n', '-P', '-s', '--max-args', '--max-procs', '--max-chars', '--replace', '--eof', '--process-slot-var']),
    chrt: new Set(['-p', '--pid']),
    nsenter: new Set(['-t', '--target', '-S', '--setuid', '-G', '--setgid', '-r', '--root', '-w', '--wd', '-e', '--env']),
    unshare: new Set(['-R', '--root', '-w', '--wd', '-S', '--setuid', '-G', '--setgid', '--propagation', '--setgroups', '--map-user', '--map-group', '--map-users', '--map-groups']),
    watch: new Set(['-n', '--interval']),
  }[prog];
  const flagOptions = {
    xargs: new Set(['-0', '--null', '-r', '--no-run-if-empty', '-t', '--verbose', '-p', '--interactive', '-x', '--exit', '-o', '--open-tty']),
    chrt: new Set(['-a', '--all-tasks', '-b', '--batch', '-d', '--deadline', '-f', '--fifo', '-i', '--idle', '-o', '--other', '-r', '--rr', '-R', '--reset-on-fork', '-v', '--verbose', '-h', '--help']),
    nsenter: new Set(['-a', '--all', '-m', '--mount', '-u', '--uts', '-i', '--ipc', '-n', '--net', '-p', '--pid', '-U', '--user', '-C', '--cgroup', '-T', '--time', '-F', '--no-fork', '-Z', '--follow-context', '-h', '--help']),
    unshare: new Set(['-m', '--mount', '-u', '--uts', '-i', '--ipc', '-n', '--net', '-p', '--pid', '-U', '--user', '-C', '--cgroup', '-T', '--time', '-f', '--fork', '--kill-child', '--mount-proc', '--propagation', '-h', '--help']),
    // -d takes only an attached value, so the next word is the command.
    watch: new Set(['-d', '--differences', '-b', '--beep', '-e', '--errexit', '-g', '--chgexit', '-c', '--color', '-t', '--no-title', '-x', '--exec', '-h', '--help', '-v', '--version']),
  }[prog];
  let k = 0;
  for (; k < args.length; k++) {
    const tok = String(args[k]);
    if (tok === '--') { k++; break; }
    if (!tok.startsWith('-') || tok === '-') break;
    const name = tok.includes('=') ? tok.slice(0, tok.indexOf('=')) : tok;
    if (prog === 'xargs' && (name === '--replace' || name === '--eof') && !tok.includes('=')) continue;
    if (valueOptions.has(name)) {
      if (!tok.includes('=') && !/^-[^-].+/.test(tok)) k++;
      continue;
    }
    if (flagOptions.has(name) || flagOptions.has(tok)) continue;
    const cluster = shortCluster(tok, valueOptions, flagOptions, prog === 'xargs' ? new Set(['-i', '-e', '-l']) : undefined);
    if (cluster) {
      if (cluster.takesNext) k++;
      continue;
    }
    return deny('Blocked: a wrapper option the guard cannot inspect. Run the command without that option.', 'wrapper-option');
  }
  if (prog === 'chrt' && args[k] !== undefined && !String(args[k]).startsWith('-')) k++;
  const command = args.slice(k).map((part) => String(part));
  if (!command.length) return ok;
  if (prog === 'watch' && command.length === 1 && /\s/.test(command[0])) return checkText(command[0], depth + 1, vars);
  return checkTokens(command.map((value) => ({ value, start: 0, end: 0 })), depth + 1, vars);
}

function shortFlagHas(args, letter) {
  return args.some((a) => a === `-${letter}` || (/^-[^-]/.test(a) && a.slice(1).includes(letter)));
}

function checkDestructiveArgv(argv, cwd, depth = 0) {
  if (depth > MAX_NESTING) {
    return deny(`Blocked: the command nests shells/wrappers more than ${MAX_NESTING} levels deep, too deep for the guard to inspect. Run it without the extra wrapping.`, 'nesting-too-deep');
  }
  const parts = Array.isArray(argv) ? argv.map((x) => String(x)) : [];
  let i = 0;
  for (;;) {
    const v = parts[i];
    if (v === undefined) return ok;
    const low = v.toLowerCase();
    const prefix = (programName(v) || '').toLowerCase();
    if (v === '&' || v === '.' || SHELL_KEYWORDS.has(v) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(v)) {
      i++;
      continue;
    }
    if (PREFIX_COMMANDS.has(prefix) || PREFIX_COMMANDS.has(low)) {
      const skipped = prefixArgs(parts, i + 1, PREFIX_COMMANDS.has(prefix) ? prefix : low);
      if (skipped.unknown) return deny('Blocked: a prefix option the guard cannot inspect. Run the command without that option.', 'wrapper-option');
      i = skipped.next;
      continue;
    }
    const wrap = prefix;
    if (WRAPPER_COMMANDS.has(wrap)) {
      const skipped = wrapperArgs(parts, i + 1, wrap);
      if (skipped.unknown) return deny('Blocked: a wrapper option the guard cannot inspect. Run the command without that option.', 'wrapper-option');
      if (skipped.commandAt !== undefined) {
        const command = skipped.commandAt < parts.length ? String(parts[skipped.commandAt]) : '';
        const inner = command.startsWith('--command=') ? command.slice('--command='.length) : command;
        return checkDestructive(inner, cwd);
      }
      i = skipped.next;
      continue;
    }
    if ((programName(v) || '').toLowerCase() === 'env') {
      const r = envArgs(parts, i + 1);
      if (r.unknown) return deny('Blocked: an env option the guard cannot inspect. Run the command without that option.', 'env-option');
      if (r.split !== null) {
        // the split words are env arguments again (options included), as GNU env reads them
        return checkDestructiveArgv(['env', ...tokenize(r.split).map((t) => t.value), ...parts.slice(r.next)], cwd, depth + 1);
      }
      i = r.next;
      continue;
    }
    break;
  }
  const prog = programName(parts[i]);
  const args = parts.slice(i + 1);
  if (!prog) return ok;

  if (prog === 'cmd') {
    const k = args.findIndex((a) => /^\/[ck]$/i.test(a));
    return k >= 0 ? checkDestructive(args.slice(k + 1).join(' '), cwd) : ok;
  }
  if (prog === 'powershell' || prog === 'pwsh') {
    for (let k = 0; k < args.length; k++) {
      const low = args[k].toLowerCase();
      if (/^-(e|ec|en|enc|enco|encod|encode|encoded|encodedc\w*)$/.test(low)) {
        const decoded = decodeEncoded(args[k + 1] || '');
        return decoded ? checkDestructive(decoded, cwd) : ok;
      }
      if (/^-c(o(m(m(a(n(d)?)?)?)?)?)?$/.test(low)) {
        return checkDestructive(args.slice(k + 1).join(' '), cwd);
      }
    }
    return ok;
  }
  if (['bash', 'sh', 'zsh', 'dash', 'wsl'].includes(prog)) {
    const k = shellCommandAt(prog, args);
    return k >= 0 ? checkDestructive(args[k], cwd) : ok;
  }
  if (prog === 'invoke-expression' || prog === 'iex') {
    return checkDestructive(args.join(' '), cwd);
  }

  if (prog === 'rm') {
    let rec = false;
    let force = false;
    let afterDash = false;
    const targets = [];
    for (const a of args) {
      if (!afterDash && a === '--') { afterDash = true; continue; }
      if (!afterDash && a.startsWith('--')) {
        if (a === '--recursive') rec = true;
        if (a === '--force') force = true;
        continue;
      }
      if (!afterDash && /^-[^-]+$/.test(a)) {
        if (/[rR]/.test(a)) rec = true;
        if (/f/.test(a)) force = true;
        continue;
      }
      targets.push(a);
    }
    if (rec && !(targets.length > 0 && targets.every((t) => SCRATCH_PATH.test(t)))) {
      if (force) {
        return deny(
          "Blocked: recursive forced delete (rm -rf). Deleting files needs the owner's explicit consent; stop and explain what would be removed. An orch worktree is removed with `orch worktree remove <id>`.",
          'rm-rf',
        );
      }
      return deny("Blocked: recursive delete. Deleting files needs the owner's explicit consent. An orch worktree is removed with `orch worktree remove <id>`.", 'recursive-delete');
    }
  }

  if (['remove-item', 'ri', 'rmdir', 'rd', 'del', 'erase'].includes(prog)) {
    const isPsRecurse = args.some((a) => /^-r(e(c(u(r(se?)?)?)?)?)?$/i.test(a));
    const isCmdRecurse = ['rmdir', 'rd', 'del', 'erase'].includes(prog) && args.some((a) => /^\/s$/i.test(a));
    if (isPsRecurse || isCmdRecurse) {
      const targets = args.filter((a) => a && !a.startsWith('-') && !/^\/[A-Za-z]{1,2}$/.test(a));
      if (!(targets.length > 0 && targets.every((t) => SCRATCH_PATH.test(t)))) {
        return deny("Blocked: recursive delete. Deleting files needs the owner's explicit consent. An orch worktree is removed with `orch worktree remove <id>`.", 'recursive-delete');
      }
    }
  }

  let gitSub = null;
  if (prog === 'git') {
    let gitCwd = cwd;
    let k = 0;
    while (k < args.length) {
      const v = args[k];
      if (!v.startsWith('-')) break;
      const name = v.includes('=') ? v.slice(0, v.indexOf('=')) : v;
      if (name === '-C' && !v.includes('=')) {
        const d = args[k + 1] || '';
        gitCwd = d ? (/^([A-Za-z]:|[\\/])/.test(d) ? d : `${gitCwd || '.'}/${d}`) : gitCwd;
        k += 2;
      } else if (GIT_VALUE_OPTS.has(name) && !v.includes('=')) k += 2;
      else k += 1;
    }
    gitSub = args[k] || '';
    const subArgs = args.slice(k + 1);
    const dashDash = subArgs.indexOf('--');
    const preDash = dashDash >= 0 ? subArgs.slice(0, dashDash) : subArgs;
    if (gitSub === 'push') {
      const postDash = dashDash >= 0 ? subArgs.slice(dashDash + 1) : [];
      const refspec = (a) => !a.startsWith('-') || a === '--';
      if (
        preDash.some((a) => a === '--force' || shortFlagHas([a], 'f') || a === '--force-with-lease' || a.startsWith('--force-with-lease=') || /^\+[\w/.-]+/.test(a)) ||
        postDash.filter(refspec).some((a) => /^\+[\w/.-]+:/.test(a))
      ) {
        return deny('Blocked: force push rewrites shared history.', 'force-push');
      }
    }
    if (gitSub === 'reset' && preDash.includes('--hard')) {
      return deny('Blocked: git reset --hard discards work irrecoverably.', 'reset-hard');
    }
    if (gitSub === 'clean' && preDash.some((a) => a === '--force' || /^-[^-]*f/.test(a))) {
      return deny('Blocked: git clean -f deletes untracked files irrecoverably.', 'git-clean');
    }
    if (gitSub === 'branch' && (preDash.some((a) => a === '-D' || (/^-[^-]/.test(a) && a.includes('D'))) || ((preDash.some((a) => a === '--delete' || shortFlagHas([a], 'd'))) && (preDash.includes('--force') || preDash.some((a) => shortFlagHas([a], 'f')))))) {
      return deny('Blocked: force-deleting a branch. For an orch slice branch use `orch worktree remove <id> --delete-branch` (refuses unmerged work).', 'branch-force-delete');
    }
    if (gitSub === 'stash' && (subArgs[0] === 'drop' || subArgs[0] === 'clear')) {
      return deny('Blocked: dropping stashes loses work.', 'stash-drop');
    }
    if (gitSub === 'checkout' && dashDash >= 0) {
      const checkoutPaths = subArgs.slice(dashDash + 1).filter(Boolean);
      if (checkoutPaths.length && dirtyPaths(checkoutPaths, gitCwd)) {
        return deny(
          'Blocked: git checkout -- over uncommitted changes destroys them. Use `git show <ref>:<path>` to inspect, or commit/stash first.',
          'checkout-dirty',
        );
      }
    }
    if (gitSub === 'restore' && (!preDash.includes('--staged') || preDash.includes('--worktree'))) {
      const restorePaths = [];
      for (let m = 0; m < subArgs.length; m++) {
        const a = subArgs[m];
        if (a === '--') {
          restorePaths.push(...subArgs.slice(m + 1).filter(Boolean));
          break;
        }
        if (a === '-s' || a === '--source') { m++; continue; }
        if (!a.startsWith('-')) restorePaths.push(a);
      }
      if (dirtyPaths(restorePaths, gitCwd)) {
        return deny('Blocked: git restore over uncommitted changes destroys them. Commit or stash first.', 'restore-dirty');
      }
    }
    if ((gitSub === 'commit' || gitSub === 'push') && (preDash.includes('--no-verify') || (gitSub === 'commit' && preDash.some((a) => /^-[^-]*n/.test(a))))) {
      return deny("Blocked: --no-verify skips the repository's git hooks.", 'no-verify');
    }
  } else {
    for (const a of args) {
      if (/\bdrop\s+(database|schema|table)\b/i.test(a)) {
        return deny('Blocked: DROP statement. Schema changes go through a migration with the owner\'s approval.', 'sql-drop');
      }
    }
  }

  for (let m = 0; m < args.length; m++) {
    const a = args[m];
    if (prog === 'git' && gitSub === 'commit' && (a === '-m' || a === '--message')) {
      m++;
      continue;
    }
    if (prog === 'git' && gitSub === 'commit' && a.startsWith('--message=')) continue;
    const pCheck = checkPath(a);
    if (pCheck.block) return pCheck;
    if (ENV_FILE.test(` ${a}`)) return deny('Blocked: .env files hold secrets. Do not read, print or modify them.', 'env-file');
  }
  return ok;
}

/** Structured argv check that keeps prompt/message boundaries intact without shell re-quoting. */
export function checkArgv(argv, cwd) {
  const parts = Array.isArray(argv) ? argv.map((x) => String(x)) : [];
  if (!parts.length) return ok;
  const toks = parts.map((value) => ({ value, start: 0, end: 0 }));
  const w = checkTokens(toks, 0, {}, null);
  if (w.block) return w;
  return checkDestructiveArgv(parts, cwd);
}

/** Both families, worker launch first (its reason names the orch command). */
export function checkCommand(command, cwd) {
  const w = checkWorkerLaunch(command);
  if (w.block) return w;
  return checkDestructive(command, cwd);
}
