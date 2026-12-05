// Scripted content for the mock panes: Claude tasks (steps, permission asks) and shell output.
import { C, bg, bold, dim, fg, grey, pick, randInt, sgr } from './ansi';

// ---------- Claude task scripts ----------

export type DiffLine = [line: number, sign: ' ' | '+' | '-', code: string];

export type Step =
  | { k: 'think'; ms: number }
  | { k: 'say'; text: string }
  | { k: 'tool'; name: string; arg: string; result: string[]; ms: number }
  /** Open a permission dialog (picked from the task's AskSpec by mode) and wait for the user. */
  | { k: 'ask' };

export interface AskSpec {
  bash: { cmd: string; desc: string; output: string[] };
  edit: { file: string; diff: DiffLine[] };
  plan: string[];
}

export interface Task {
  topic: string;
  prompt: string;
  steps: Step[];
  ask?: AskSpec;
}

const think = (ms: number): Step => ({ k: 'think', ms });
const say = (text: string): Step => ({ k: 'say', text });

export const read = (file: string, n: number, ms = 1100): Step =>
  ({ k: 'tool', name: 'Read', arg: file, result: [grey(`Read ${bold(String(n))} lines`)], ms });

export const search = (pattern: string, path: string, n: number, ms = 1300): Step => ({
  k: 'tool', name: 'Search', arg: `pattern: "${pattern}", path: "${path}"`,
  result: [grey(`Found ${bold(String(n))} ${n === 1 ? 'file' : 'files'}`)], ms,
});

export const bash = (cmd: string, output: string[], ms = 2200): Step =>
  ({ k: 'tool', name: 'Bash', arg: cmd, result: output.length ? output : [grey('(No content)')], ms });

export const write = (file: string, n: number, ms = 1600): Step =>
  ({ k: 'tool', name: 'Write', arg: file, result: [grey(`Wrote ${bold(String(n))} lines to ${bold(file)}`)], ms });

export function diffLines(diff: DiffLine[], indent: string): string[] {
  return diff.map(([n, sign, code]) => {
    const num = String(n).padStart(5);
    if (sign === '+') return indent + bg(22, `${num} + ${code}`);
    if (sign === '-') return indent + bg(52, `${num} - ${code}`);
    return `${indent}${grey(num)}   ${code}`;
  });
}

export function updateResult(file: string, diff: DiffLine[]): string[] {
  const add = diff.filter((d) => d[1] === '+').length;
  const del = diff.filter((d) => d[1] === '-').length;
  const plural = (n: number, w: string) => `${bold(String(n))} ${w}${n === 1 ? '' : 's'}`;
  const parts = [add ? plural(add, 'addition') : '', del ? plural(del, 'removal') : ''].filter(Boolean);
  return [`Updated ${bold(file)} with ${parts.join(' and ')}`, ...diffLines(diff, '')];
}

export const update = (file: string, diff: DiffLine[], ms = 1500): Step =>
  ({ k: 'tool', name: 'Update', arg: file, result: updateResult(file, diff), ms });

const pass = (file: string, n: number, ms: number) =>
  `${sgr(32, '✓')} ${file} ${dim(`(${n} tests)`)} ${sgr(33, `${ms}ms`)}`;
const summary = (files: number, tests: number) => [
  '',
  ` ${dim('Test Files')}  ${sgr(32, `${files} passed`)} ${grey(`(${files})`)}`,
  `      ${dim('Tests')}  ${sgr(32, `${tests} passed`)} ${grey(`(${tests})`)}`,
];

// Claude control panel work (%0).
export const PANEL_TASKS: Task[] = [
  {
    topic: 'Reconnect on wake',
    prompt: 'the phone app takes forever to reconnect after the screen wakes up, can you fix that?',
    steps: [
      think(1400),
      say("I'll look at how the client notices that the page came back to the foreground."),
      read('web/src/data/store.ts', 412),
      search('visibilitychange', 'web/src', 2),
      say('iOS freezes background tabs and silently kills their sockets, so the client keeps a dead socket until the 45 s watchdog fires. I\'ll send a `ping` when the page becomes visible and reconnect if nothing comes back within 4 s.'),
      { k: 'ask' },
      think(900),
      bash('npm test -w web -- store', [pass('web/src/data/store.test.ts', 14, 38), ...summary(1, 14)]),
      say("Done. Coming back to the app now sends a ping right away, and if the server doesn't answer within 4 s the client drops the dead socket and reconnects without waiting for the backoff. On a locked phone the panel comes back in about a second instead of up to 45."),
    ],
    ask: {
      bash: { cmd: 'npm run typecheck -w web', desc: 'Typecheck the web app', output: [grey('> @claudetrol/web@0.1.0 typecheck'), grey('> tsc --noEmit -p .')] },
      edit: {
        file: 'web/src/data/store.ts',
        diff: [
          [214, ' ', '  function onForeground(): void {'],
          [215, '-', "    if (state.conn.status !== 'open') reconnectNow();"],
          [215, '+', '    if (sock && sockOpen) return probe(PROBE_MS);'],
          [216, '+', '    reconnectNow();'],
          [217, ' ', '  }'],
        ],
      },
      plan: [
        '1. Send a ping on visibilitychange, pageshow and online while the socket looks open',
        '2. Reconnect immediately when the probe gets no answer within 4 s',
        '3. Skip the backoff wait for that reconnect and keep the subscription',
        '4. Typecheck, then exercise the flow against the mock with __ctMock.disconnect()',
      ],
    },
  },
  {
    topic: 'Pane history overlay',
    prompt: "add a way to scroll back through a pane's history on the phone",
    steps: [
      think(1200),
      say('Let me check what the protocol offers for scrollback first.'),
      read('docs/PROTOCOL.md', 90),
      read('web/src/views/PaneView.tsx', 186),
      say('The server already answers `history` requests with up to 5000 lines, so this is a client-side change: a pull-down at the top of the pane view that loads the scrollback into an overlay.'),
      { k: 'ask' },
      write('web/src/views/HistoryOverlay.tsx', 88),
      say('Added a history overlay. Pulling down at the top of a pane asks the server for the last 2000 lines and shows them above the live screen; tapping "Live" jumps back. The overlay never replaces the live screen, so updates keep flowing underneath.'),
    ],
    ask: {
      bash: {
        cmd: 'npm run build -w web',
        desc: 'Build the web app',
        output: [
          `${sgr(36, 'vite v8.4.1')} ${sgr(32, 'building for production...')}`,
          `${sgr(32, '✓')} 64 modules transformed.`,
          `${grey('dist/')}index.html                 ${bold('1.21 kB')}`,
          `${grey('dist/')}${sgr(36, 'assets/index-Bx3kQ2.js')}    ${bold('212.40 kB')} ${grey('│ gzip: 68.11 kB')}`,
          `${sgr(32, '✓ built in 412ms')}`,
        ],
      },
      edit: {
        file: 'web/src/views/PaneView.tsx',
        diff: [
          [41, ' ', '  const screen = useScreen(paneId);'],
          [42, '+', '  const history = useHistory(paneId);'],
          [43, '+', '  const [showHistory, setShowHistory] = useState(false);'],
          [44, ' ', '  const pane = usePane(paneId);'],
        ],
      },
      plan: [
        '1. Add a pull-down gesture at the top of the pane view',
        '2. Request 2000 lines of history and show them in an overlay',
        '3. Keep the live screen underneath and add a "Live" button to jump back',
      ],
    },
  },
  {
    topic: 'Flaky ws test',
    prompt: 'the ws reconnect test is flaky on CI, please take a look',
    steps: [
      think(1600),
      bash('npx vitest run server/test/ws.test.ts', [
        `${sgr(32, '✓')} upgrade rejects a foreign origin`,
        `${sgr(31, '×')} reconnect resends the subscription`,
        `  ${sgr(31, "AssertionError: expected [] to deep equal [ '%1' ]")}`,
        '',
        `      ${dim('Tests')}  ${sgr(31, '1 failed')} | ${sgr(32, '11 passed')} ${grey('(12)')}`,
      ], 2600),
      read('server/test/ws.test.ts', 240),
      say('The test sends `subscribe` before `hello` arrives, so on a slow runner the server sometimes handles it before the client is registered. The client waits for `hello` before subscribing; the test should do the same.'),
      { k: 'ask' },
      bash('npx vitest run server/test/ws.test.ts --repeat 20', [pass('server/test/ws.test.ts', 240, 2310), ...summary(1, 240)], 3000),
      say('Fixed. The test now waits for `hello` before subscribing, which is what the real client does. I ran it 20 times in a row with no failures.'),
    ],
    ask: {
      bash: { cmd: 'npx vitest run server/test/ws.test.ts --repeat 20', desc: 'Run the ws test 20 times', output: [pass('server/test/ws.test.ts', 240, 2310)] },
      edit: {
        file: 'server/test/ws.test.ts',
        diff: [
          [88, ' ', '    const ws = await connect();'],
          [89, '-', "    ws.send(JSON.stringify({ t: 'subscribe', live: ['%1'], preview: [] }));"],
          [89, '+', "    await nextMessage(ws, 'hello');"],
          [90, '+', "    ws.send(JSON.stringify({ t: 'subscribe', live: ['%1'], preview: [] }));"],
        ],
      },
      plan: [
        '1. Make the test wait for hello before it subscribes',
        '2. Run it 20 times to confirm the flake is gone',
      ],
    },
  },
  {
    topic: 'Dashboard cards',
    prompt: 'tighten up the dashboard cards for small phones',
    steps: [
      think(1100),
      read('web/src/views/Dashboard.css', 132),
      read('web/src/views/PaneCard.tsx', 97),
      say('On a 375 px screen the cards spend about 40 px on padding and the status chip wraps under the title. I\'ll put the header on a single row and clamp the preview to 6 lines.'),
      { k: 'ask' },
      think(800),
      say('Cards are now about 30% shorter on small phones: title, status chip and mode sit on one row, the preview shows the last 6 lines, and long titles truncate with an ellipsis instead of wrapping.'),
    ],
    ask: {
      bash: { cmd: 'npm run build -w web', desc: 'Build the web app', output: [`${sgr(32, '✓ built in 398ms')}`] },
      edit: {
        file: 'web/src/views/Dashboard.css',
        diff: [
          [18, ' ', '.card-head {'],
          [19, '-', '  flex-direction: column;'],
          [20, '-', '  padding: 16px 16px 8px;'],
          [19, '+', '  align-items: center;'],
          [20, '+', '  padding: 10px 12px 6px;'],
          [21, ' ', '}'],
        ],
      },
      plan: [
        '1. Put title, state chip and mode on one header row',
        '2. Clamp the preview to the last 6 lines',
        '3. Truncate long titles with an ellipsis',
      ],
    },
  },
];

// A long-running session in another project (%1, auto mode). No asks.
export const LEDGER_TASKS: Task[] = [
  {
    topic: 'Claude Code',
    prompt: 'audit the ledger API for N+1 queries and fix the worst ones',
    steps: [
      think(2400),
      say("I'll start by finding the hot paths. The request logs should show which endpoints issue the most queries per request."),
      search('db.query(', 'src/', 41),
      read('src/routes/accounts.ts', 318),
      read('src/routes/transactions.ts', 452),
      say("Three endpoints stand out. `GET /accounts/:id/transactions` loads each transaction and then fetches its counterparty in a loop, so a page of 50 transactions costs 51 queries. `GET /accounts` does the same for balances, and `GET /reports/monthly` re-reads the currency table once per row.\n\nThe fix has the same shape in all three: collect the ids first, fetch them with one `WHERE id = ANY($1)` query, and join in memory. The currency table is tiny and almost never changes, so a per-request cache is enough for the report."),
      update('src/routes/transactions.ts', [
        [61, '-', '  for (const tx of rows) tx.counterparty = await getAccount(tx.counterpartyId);'],
        [61, '+', '  const parties = await getAccounts(rows.map((tx) => tx.counterpartyId));'],
        [62, '+', '  for (const tx of rows) tx.counterparty = parties.get(tx.counterpartyId);'],
      ]),
      update('src/routes/accounts.ts', [
        [38, '-', '  const balances = await Promise.all(ids.map(getBalance));'],
        [38, '+', '  const balances = await getBalances(ids);'],
      ]),
      bash('npm test -- routes', [pass('test/routes/accounts.test.ts', 22, 410), pass('test/routes/transactions.test.ts', 31, 655), ...summary(2, 53)], 3200),
      say("All three endpoints now issue a constant number of queries. On the seeded test database `GET /accounts/:id/transactions?limit=50` went from 51 queries and 184 ms to 2 queries and 23 ms, and the monthly report from 312 queries to 4.\n\nI also added a test helper that counts queries per request and fails when a route goes over its budget, so this kind of regression shows up in CI instead of production. The budgets live next to each route in `src/routes/budgets.ts`."),
    ],
  },
  {
    topic: 'Postgres 17 migration',
    prompt: 'write a migration plan for moving us to Postgres 17',
    steps: [
      think(1800),
      read('docker-compose.yml', 64),
      bash('psql --version && grep -rln "pg_" migrations | wc -l', ['psql (PostgreSQL) 15.6', '      87']),
      say("We're on 15.6 with 87 migrations that touch Postgres-specific features. The jump to 17 is mostly safe for us, but three things need attention: the `pg_stat_statements` extension changes its columns, logical replication slots don't survive `pg_upgrade` before 17, and our backup job pins `pg_dump` 15.\n\nThe lowest-risk path is a blue/green cutover: restore last night's snapshot into a 17 instance, replay WAL with logical replication until it's caught up, then flip the connection string during the Sunday maintenance window."),
      write('docs/postgres-17-migration.md', 142),
      say('The plan is in `docs/postgres-17-migration.md`. It covers the dry run on staging, the replication setup, a 10-minute cutover checklist, and a rollback that keeps 15 warm for 48 hours. The riskiest step is the extension upgrade, so I put it first in the staging run.'),
    ],
  },
  {
    topic: 'Rate limiter on Redis',
    prompt: 'the rate limiter keeps its buckets in memory, move it to Redis',
    steps: [
      think(1500),
      read('src/middleware/rateLimit.ts', 128),
      search('rateLimit(', 'src/', 9),
      say('The limiter is a token bucket held in a `Map`, so every API replica has its own budget and a client can get 4× the limit by hitting all four. Moving it to Redis with a small Lua script keeps the check atomic and costs one round trip per request.'),
      write('src/middleware/rateLimit.lua', 31),
      update('src/middleware/rateLimit.ts', [
        [12, '-', 'const buckets = new Map<string, Bucket>();'],
        [12, '+', "const script = await redis.scriptLoad(readFileSync(new URL('./rateLimit.lua', import.meta.url)));"],
        [44, '-', '  const ok = take(buckets, key, cost);'],
        [44, '+', '  const ok = (await redis.evalSha(script, { keys: [key], arguments: [String(cost)] })) === 1;'],
      ]),
      bash('npm test -- rateLimit', [pass('test/middleware/rateLimit.test.ts', 12, 288), ...summary(1, 12)], 2600),
      say('The limiter now lives in Redis, and the budget is shared across replicas. If Redis is unreachable it fails open and logs a warning, matching the old behavior during deploys. p99 latency on the hot path went up by 0.4 ms in the load test.'),
    ],
  },
  {
    topic: 'Release notes 2.4',
    prompt: 'draft release notes for 2.4 from the merged PRs',
    steps: [
      think(1300),
      bash('gh pr list --state merged --base main --search "merged:>2026-11-01" --limit 50', [
        '#412  Batch counterparty lookups in transaction lists',
        '#409  Redis-backed rate limiter',
        '#405  Monthly report: cache currency table per request',
        '#401  Bump Node to 22.12',
        grey('… 23 more'),
      ], 2800),
      say('27 PRs went in since 2.3. I grouped them into performance, reliability and housekeeping, and left out the dependency bumps that have no user-visible effect.'),
      write('CHANGELOG.md', 46),
      say("Draft added to the top of `CHANGELOG.md`. Highlights: transaction lists are up to 8× faster, the rate limit is now enforced across all replicas, and the monthly report no longer times out for large accounts. I flagged #401 as needing a deploy note because it changes the minimum Node version."),
    ],
  },
];

/** Steps for a reply to something the user typed. */
export function replySteps(text: string): Step[] {
  const flat = text.replace(/\s+/g, ' ').trim();
  const snippet = flat.length > 48 ? `${flat.slice(0, 47)}…` : flat;
  return pick<Step[]>([
    [
      think(1100),
      say('Sure. Let me look at the relevant code first.'),
      read(pick(['web/src/App.tsx', 'web/src/data/store.ts', 'server/src/poller.ts', 'docs/PROTOCOL.md']), randInt(60, 420)),
      say(`Done: I handled "${snippet}". Nothing else needed to change; let me know if you want me to take it further.`),
    ],
    [
      think(1500),
      search(pick(['TODO', 'subscribe', 'needs_input', 'setMode']), 'web/src', randInt(1, 6)),
      say(`Got it. For "${snippet}" the change is small, so I made it directly and checked that the typecheck still passes.`),
    ],
    [
      think(900),
      say(`Good question. Short answer: yes. The client already handles that case, and the server acks it once the keys reach tmux. I can add a test for "${snippet}" if you want.`),
    ],
  ]);
}

export const SPINNER_VERBS = [
  'Mulling', 'Pondering', 'Noodling', 'Cogitating', 'Percolating', 'Brewing', 'Synthesizing',
  'Reticulating', 'Schlepping', 'Simmering', 'Wrangling', 'Clauding', 'Forging', 'Marinating',
];

export const DONE_VERBS = ['Worked', 'Cooked', 'Brewed', 'Churned', 'Crunched', 'Baked', 'Cogitated', 'Sautéed'];

/** Claude Code's start-up header (2.x). */
export function claudeHeader(cwd: string): string[] {
  const home = cwd.replace(/^\/Users\/[^/]+/, '~');
  return [
    ` ${fg(C.logo, '▐▛███▜▌')}   ${bold('Claude Code')} ${grey('v2.1.37')}`,
    `${fg(C.logo, '▝▜█████▛▘')}  ${grey('Opus 4.5 · Claude Max')}`,
    `  ${fg(C.logo, '▘▘ ▝▝')}    ${grey(home)}`,
  ];
}

// ---------- shells ----------

export const USER = 'dev';
export const HOST = 'mac';
export const HOME = '/Users/dev';

export function zshPrompt(cwd: string): string {
  const base = cwd === HOME ? '~' : cwd.split('/').pop() || '/';
  return `${sgr(32, `${USER}@${HOST}`)} ${bold(sgr(34, base))} % `;
}

const LS_ENTRIES = ['README.md', 'docs', 'hooks', 'node_modules', 'package-lock.json', 'package.json', 'scripts', 'server', 'shared', 'tsconfig.base.json', 'web'];
export const DIRS = new Set(['docs', 'hooks', 'node_modules', 'scripts', 'server', 'shared', 'web']);

export function lsShort(): string[] {
  const cells = LS_ENTRIES.map((e) => (DIRS.has(e) ? sgr(34, bold(e)) : e) + ' '.repeat(Math.max(1, 20 - e.length)));
  return [cells.slice(0, 4).join(''), cells.slice(4, 8).join(''), cells.slice(8).join('')].map((l) => l.trimEnd());
}

export function lsLong(): string[] {
  const rows: [string, string, string][] = [
    ['drwxr-xr-x', '15', '.'], ['drwxr-xr-x', '9', '..'], ['-rw-r--r--', '412', '.gitignore'],
    ['-rw-r--r--', '2931', 'README.md'], ['drwxr-xr-x', '4', 'docs'], ['drwxr-xr-x', '3', 'hooks'],
    ['drwxr-xr-x', '312', 'node_modules'], ['-rw-r--r--', '182344', 'package-lock.json'],
    ['-rw-r--r--', '688', 'package.json'], ['drwxr-xr-x', '3', 'scripts'], ['drwxr-xr-x', '8', 'server'],
    ['drwxr-xr-x', '4', 'shared'], ['-rw-r--r--', '402', 'tsconfig.base.json'], ['drwxr-xr-x', '9', 'web'],
  ];
  return [
    `total ${rows.length * 8}`,
    ...rows.map(([mode, size, name]) => {
      const isDir = mode.startsWith('d');
      return `${mode}  1 dev  staff  ${size.padStart(7)} Dec  4 18:02 ${isDir ? sgr(34, bold(name)) : name}`;
    }),
  ];
}

export function gitStatus(): string[] {
  return [
    'On branch main',
    "Your branch is up to date with 'origin/main'.",
    '',
    'Changes not staged for commit:',
    '  (use "git add <file>..." to update what will be committed)',
    '  (use "git restore <file>..." to discard changes in working directory)',
    `\t${sgr(31, 'modified:   web/src/data/store.ts')}`,
    `\t${sgr(31, 'modified:   web/src/views/PaneView.tsx')}`,
    '',
    'Untracked files:',
    '  (use "git add <file>..." to include in what will be committed)',
    `\t${sgr(31, 'web/src/views/HistoryOverlay.tsx')}`,
    '',
    'no changes added to commit (use "git add" and/or "git commit -a")',
  ];
}

const COMMITS = [
  'feat(web): history overlay with pull-to-load',
  'fix(server): keep pane order stable across topology polls',
  'feat(server): verify mode after each Shift+Tab press',
  'test(server): isolated tmux integration suite',
  'fix(web): reconnect immediately after a failed foreground probe',
  'feat(hooks): forward Notification events to the panel',
  'chore: bump vite to 8.4.1',
  'feat(web): quick keys row (Esc, ⇧Tab, ^C, arrows)',
  'fix(server): trim trailing blank lines from captures',
  'docs: protocol semantics for history screens',
  'feat(server): cloudflared quick tunnel with QR code',
  'fix(web): keep the prompt above the iOS keyboard',
  'feat(server): per-pane action queues',
  'refactor(web): split store from hooks',
  'feat: initial protocol and workspace layout',
];

export function gitLog(n: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const hash = ((0x9f3a1c7 * (i + 3)) % 0xfffffff).toString(16).padStart(7, '0');
    const ref = i === 0 ? ` ${sgr(33, '(')}${sgr(36, bold('HEAD -> '))}${sgr(32, bold('main'))}${sgr(33, ', ')}${sgr(31, bold('origin/main'))}${sgr(33, ')')}` : '';
    out.push(`${sgr(33, hash)}${ref} ${COMMITS[i % COMMITS.length]}`);
  }
  return out;
}

export function vitestRun(): string[] {
  const files: [string, number, number][] = [
    ['test/status.test.ts', 48, 31], ['test/auth.test.ts', 19, 12], ['test/actions.test.ts', 23, 402],
    ['test/http.test.ts', 27, 188], ['test/ws.test.ts', 34, 611], ['test/poller.test.ts', 41, 940],
    ['test/tmux.integration.test.ts', 12, 3120], ['test/hooks.test.ts', 9, 22],
  ];
  const total = files.reduce((n, f) => n + f[1], 0);
  return [
    '',
    ` ${sgr(46, ' RUN ')} ${sgr(36, 'v3.2.4')} ${grey('/Users/dev/code/claudetrol_panel/server')}`,
    '',
    ...files.map(([f, n, ms]) => ` ${pass(f, n, ms)}`),
    ...summary(files.length, total),
    `   ${dim('Start at')}  09:41:12`,
    `   ${dim('Duration')}  5.62s ${grey('(transform 212ms, setup 0ms, collect 1.48s, tests 5.33s)')}`,
    '',
  ];
}

export function packageJson(): string[] {
  return `{
  "name": "claudetrol-panel",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "workspaces": ["shared", "server", "web"],
  "scripts": {
    "dev:server": "npm run dev -w server",
    "dev:web": "npm run dev -w web",
    "build": "npm run build -w web",
    "start": "tsx server/src/index.ts",
    "test": "npm test -w server",
    "typecheck": "npm run typecheck -w server && npm run typecheck -w web"
  }
}`.split('\n');
}

export function formatDate(d = new Date()): string {
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  let tz = '';
  try {
    tz = new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' }).formatToParts(d)
      .find((p) => p.type === 'timeZoneName')?.value ?? '';
  } catch { /* no Intl */ }
  const p = (n: number) => String(n).padStart(2, '0');
  const time = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  // "Fri Dec  4 18:42:07 PST 2026", like macOS date(1).
  return [days[d.getDay()], months[d.getMonth()], String(d.getDate()).padStart(2), time, tz, String(d.getFullYear())]
    .filter(Boolean).join(' ');
}

/** One line of the fake Claudetrol dev server log (%2). */
export function devLogLine(time: string): string {
  const ts = dim(time);
  const pane = pick(['%0', '%1', '%2', '%3']);
  const tag = (name: string, color: number) => sgr(color, `[${name}]`);
  return pick<() => string>([
    () => `${ts} ${tag('http', 32)} GET /api/session ${sgr(32, '200')} ${grey(`${randInt(1, 4)}ms`)}`,
    () => `${ts} ${tag('http', 32)} GET /assets/index-Bx3kQ2.js ${sgr(32, '200')} ${grey(`${randInt(1, 3)}ms`)}`,
    () => `${ts} ${tag('ws', 35)} subscribe live=[%0] preview=[%1,%2,%3]`,
    () => `${ts} ${tag('ws', 35)} client connected ${grey(`(${randInt(1, 2)} open)`)}`,
    () => `${ts} ${tag('poller', 36)} ${pane} screen changed ${grey(`seq=${randInt(800, 4000)}`)}`,
    () => `${ts} ${tag('poller', 36)} ${pane} screen changed ${grey(`seq=${randInt(800, 4000)}`)}`,
    () => `${ts} ${tag('poller', 36)} %0 state ${sgr(34, 'working')} → ${sgr(33, 'needs_input')}`,
    () => `${ts} ${tag('poller', 36)} %1 state ${sgr(34, 'working')} → idle`,
    () => `${ts} ${tag('poller', 36)} ${sgr(33, `capture ${pane} took ${randInt(28, 60)}ms (slow)`)}`,
    () => `${ts} ${tag('hooks', 33)} Stop from %1 ${grey('session 4f2c9a1e')}`,
    () => `${ts} ${tag('hooks', 33)} Notification from %0 ${grey('"Claude needs your permission to use Bash"')}`,
    () => `${ts} ${tag('tmux', 34)} list-panes: 4 panes ${grey(`${randInt(3, 9)}ms`)}`,
    () => `${ts} ${tag('actions', 31)} %0 keys [Enter] ${grey(`${randInt(4, 12)}ms`)}`,
    () => `${ts} ${tag('actions', 31)} %1 setMode auto → ok ${grey(`${randInt(300, 700)}ms`)}`,
  ])();
}

export function devServerBanner(): string[] {
  return [
    '',
    `${grey('>')} claudetrol-panel@0.1.0 dev:server`,
    `${grey('>')} npm run dev -w server`,
    '',
    `${grey('>')} @claudetrol/server@0.1.0 dev`,
    `${grey('>')} tsx watch src/index.ts --socket ct-test`,
    '',
    `${sgr(36, bold('claudetrol'))} ${grey('v0.1.0')}  listening on ${sgr(36, 'http://127.0.0.1:7777')}`,
    `  ${grey('auth')}  http://127.0.0.1:7777/auth?token=${'•'.repeat(12)}`,
    `  ${grey('tmux')}  socket ct-test · 4 panes`,
    '',
  ];
}
