#!/usr/bin/env node
/**
 * jwcli — 广州工商学院教务系统 命令行工具
 *
 * 实测结论（决定了本工具的设计）：
 *   1. CAS 登录页有图形验证码 —— 「登录」这一步必须人工做一次；
 *   2. 该校 CAS 的 TGC 是 **JWT 且绑定 User-Agent**：换 UA 就续不上，所以要把浏览器 UA 一起存下来；
 *   3. 教务系统的 JSESSIONID 很短命（实测 20 分钟出头就失效），失效后要用 TGC 自动换新的；
 *   4. 换取成功后整条链都是普通 HTTP，不需要浏览器。
 *
 * 命令：
 *   login [--attach=<port>] [--paste]   一次性：登录并保存凭证
 *   status                              检查凭证 / 当前第几周
 *   kb [--json]                         拉课表
 *   sync [--dry-run]                    同步到飞书日历
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STATE_DIR = path.join(os.homedir(), '.jwcli');
const CRED_FILE = path.join(STATE_DIR, 'credentials.json');
const CONFIG_FILE = path.join(__dirname, 'config.json');
const CONFIG_EXAMPLE = path.join(__dirname, 'config.example.json');

const APP = 'https://jwc.gzgs.edu.cn';
const CAS = 'https://cas.gzgs.edu.cn';
const SERVICE = `${APP}/caslogin`;

// 该校 CAS 的 TGC 绑定 UA，首次登录时会被真实 UA 覆盖
const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36 Edg/156.0.0.0';

const log = (...a) => console.error(...a);

/** 业务错误：抛出去，由 CLI 或 MCP 层决定怎么呈现（不能在这里直接退出进程） */
class UserError extends Error {
  constructor(msg, code = 1) {
    super(msg);
    this.name = 'UserError';
    this.code = code;
  }
}
const die = (msg, code = 1) => {
  throw new UserError(msg, code);
};

// 没有 config.json 时回退到 config.example.json，开箱即可跑
const loadConfig = () => JSON.parse(fs.readFileSync(
  fs.existsSync(CONFIG_FILE) ? CONFIG_FILE : CONFIG_EXAMPLE, 'utf8'));
const decodeGBK = (buf) => new TextDecoder('gbk').decode(buf);

// ---------------------------------------------------------------- 凭证存取

function loadCred() {
  try {
    return JSON.parse(fs.readFileSync(CRED_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function saveCred(cred) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(CRED_FILE, JSON.stringify({ ...cred, savedAt: new Date().toISOString() }, null, 1), {
    mode: 0o600,
  });
}

// ---------------------------------------------------------------- cookie jar（按 domain+name 归键）

class Jar {
  constructor(list = []) {
    this.items = list.filter((c) => c && c.name && c.value).map((c) => ({ ...c }));
  }
  has(domain, name) {
    return this.items.some((c) => c.domain === domain && c.name === name);
  }
  header(url) {
    const host = new URL(url).hostname;
    return this.items
      .filter((c) => host.endsWith(c.domain.replace(/^\./, '')))
      .map((c) => `${c.name}=${c.value}`)
      .join('; ');
  }
  absorb(url, setCookies) {
    const host = new URL(url).hostname;
    for (const raw of setCookies) {
      const [pair, ...attrs] = raw.split(';');
      const i = pair.indexOf('=');
      if (i < 0) continue;
      const name = pair.slice(0, i).trim();
      const value = pair.slice(i + 1).trim();
      const domAttr = attrs.find((a) => /^\s*domain=/i.test(a));
      const domain = (domAttr ? domAttr.split('=')[1].trim().replace(/^\./, '') : host).toLowerCase();
      const expired = attrs.some(
        (a) => /^\s*max-age=0/i.test(a) || /expires=\w{3}, \d{2} \w{3} 1970/i.test(a)
      );
      const idx = this.items.findIndex((c) => c.domain === domain && c.name === name);
      if (expired || value === '') {
        if (idx >= 0) this.items.splice(idx, 1);
        continue;
      }
      const rec = { name, value, domain };
      if (idx >= 0) this.items[idx] = rec;
      else this.items.push(rec);
    }
  }
  toList() {
    return this.items;
  }
}

// ---------------------------------------------------------------- HTTP

async function fetchJar(url, jar, { ua, headers = {}, method = 'GET', body, maxHops = 15 } = {}) {
  let cur = url;
  const hops = [];
  for (let hop = 0; hop < maxHops; hop++) {
    const h = {
      'User-Agent': ua || DEFAULT_UA,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      ...headers,
    };
    const ck = jar.header(cur);
    if (ck) h.Cookie = ck;
    const res = await fetch(cur, {
      method,
      headers: h,
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(25000),
    });
    const sets = res.headers.getSetCookie?.() ?? [];
    if (sets.length) jar.absorb(cur, sets);
    hops.push(`${res.status} ${new URL(cur).pathname}`);

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) return { res, url: cur, buf: Buffer.alloc(0), hops };
      const next = new URL(loc, cur);
      if (!/^https?:$/.test(next.protocol)) return { res, url: cur, buf: Buffer.alloc(0), hops };
      cur = next.href;
      continue;
    }
    const buf = Buffer.from(await res.arrayBuffer());
    return { res, url: cur, buf, hops };
  }
  throw new Error(`跳转次数超过 ${maxHops}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 数据类 JSP 在短时间高频访问时会「软限流」：返回 HTTP 200 但 0 字节。
 * 这里统一做退避重试，并把节流节奏放慢，避免触发。
 */
async function fetchData(what, doFetch, attempts = 3) {
  let last = Buffer.alloc(0);
  for (let i = 0; i < attempts; i++) {
    last = await doFetch();
    if (last.length > 0) return last;
    if (i < attempts - 1) {
      const wait = 4000 * (i + 1);
      log(`· ${what} 返回空（可能被限流），${wait / 1000}s 后重试…`);
      await sleep(wait);
    }
  }
  return last;
}

/** 有效会话的特征：homes.action 里含 KINGOSOFT 字样（ASCII，跨编码可靠） */
async function probeSession(jar, ua) {
  try {
    const { buf } = await fetchJar(`${APP}/frame/homes.action`, jar, { ua });
    return buf.includes(Buffer.from('KINGOSOFT'));
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- 凭证 + 会话

function requireCred() {
  const cred = loadCred();
  if (!cred || !cred.cookies?.length) {
    die(
      `还没有登录凭证。\n\n  跑一次：  node jwcli.mjs login\n  浏览器已经开着的话：  node jwcli.mjs login --attach=<端口>\n\n  （登录后凭证存在 ${CRED_FILE}，以后都不需要浏览器）`
    );
  }
  return cred;
}

async function ensureSession({ quiet = false } = {}) {
  const cred = requireCred();
  const ua = cred.ua || DEFAULT_UA;
  const jar = new Jar(cred.cookies);

  if (jar.has('jwc.gzgs.edu.cn', 'JSESSIONID') && (await probeSession(jar, ua))) {
    if (!quiet) log('· 复用现有会话');
    return { jar, ua };
  }

  if (!quiet) log('· 会话已过期，正在用 TGC 自动续期…');
  // 注意：必须带登录时那个 UA，否则 CAS 不认这个 JWT TGC
  await fetchJar(`${APP}/`, jar, { ua });
  let ok = await probeSession(jar, ua);
  if (!ok) {
    // 有些情况下要先走 /caslogin 才能拿到 app 会话
    await fetchJar(SERVICE, jar, { ua });
    ok = await probeSession(jar, ua);
  }
  if (!ok) {
    die(
      `TGC 已失效，需要重新登录一次：\n  node jwcli.mjs login\n\n  （CAS 的 TGC 是 JWT 且绑 UA，通常能撑几天到两周；过期后再登录一次即可）`
    );
  }
  saveCred({ ua, cookies: jar.toList() });
  if (!quiet) log('· 已用 TGC 换到新会话');
  return { jar, ua };
}

// ---------------------------------------------------------------- 课表

const semesterGuess = (now = new Date()) => {
  const y = now.getFullYear();
  const m = now.getMonth() + 1;
  if (m >= 8) return { xn: y, xq: 0 };
  if (m === 1) return { xn: y - 1, xq: 0 };
  return { xn: y - 1, xq: 1 };
};

const b64Params = ({ xn, xq, xh }) =>
  encodeURIComponent(Buffer.from(`xn=${xn}&xq=${xq}&xh=${xh}`, 'utf8').toString('base64'));

async function fetchKbHtml({ jar, ua }, { xn, xq, xh }) {
  const url = `${APP}/wsxk/xkjg.ckdgxsxdkchj_data10319.jsp?params=${b64Params({ xn, xq, xh })}`;
  const buf = await fetchData('课表数据', async () => {
    const r = await fetchJar(url, jar, { ua, headers: { Referer: `${APP}/student/xkjg.wdkb.jsp` } });
    return r.buf;
  });
  if (buf.includes(Buffer.from('KINGOSOFT'))) return null; // 被踢回登录页
  const text = decodeGBK(buf);
  return text.includes('<table') ? text : null;
}

async function detectXh({ jar, ua }) {
  const { buf } = await fetchJar(`${APP}/student/xkjg.wdkb.jsp`, jar, { ua });
  const text = decodeGBK(buf);
  const m = text.match(/id="xh"[^>]*value="(\d+)"/) || text.match(/name="xh"[^>]*value="(\d+)"/);
  return m ? m[1] : null;
}

async function loadCourses({ jar, ua }, cfg) {
  const xh = cfg.studentId || (await detectXh({ jar, ua }));
  if (!xh) die('拿不到学号，请在 config.json 里填 studentId');

  const guess = semesterGuess();
  const tried = [
    { xn: cfg.semester.xn ?? guess.xn, xq: cfg.semester.xq ?? guess.xq },
    guess,
    { xn: guess.xn, xq: 1 - guess.xq },
  ];
  for (const s of tried) {
    const html = await fetchKbHtml({ jar, ua }, { ...s, xh });
    if (html) {
      log(`· 学期：${s.xn}-${s.xn + 1} 学年 ${s.xq === 0 ? '第一' : '第二'}学期`);
      return { xh, courses: parseKbTable(html) };
    }
  }
  die('课表拉取失败（学期编码不对，或课表还没发布）');
}

function parseKbTable(html) {
  const table = (html.match(/<table[\s\S]*?<\/table>/i) || [''])[0];
  const rows = [...table.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)].map((m) => m[1]);
  const cellsOf = (r) =>
    [...r.matchAll(/<t([dh])([^>]*)>([\s\S]*?)<\/t\1>/gi)].map((m) =>
      m[3]
        .replace(/<br\s*\/?>/gi, '/')
        .replace(/<[^>]+>/g, '')
        .replace(/&ensp;|&nbsp;/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
    );

  const WD = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7 };
  const courses = [];
  for (const c of rows.slice(1).map(cellsOf).filter((c) => c.length >= 12)) {
    const sessions = [];
    for (const seg of c[10].split('；').map((s) => s.trim()).filter(Boolean)) {
      const m = seg.match(/^(.+?)周(?:\((单|双)\))?\s*([一二三四五六日])\[(\d+)-(\d+)\]\s*(.*)$/);
      if (!m) continue;
      sessions.push({
        weekSpec: m[1],
        parity: m[2] || '',
        weekday: WD[m[3]],
        from: +m[4],
        to: +m[5],
        room: m[6].replace(/\s*\([A-Za-z-]+\)\s*\(\d+\)$/, '').replace(/\s*\(\d+\)$/, '').trim(),
      });
    }
    courses.push({
      name: (c[2].match(/^\[[^\]]+\](.+)$/) || [])[1] || c[2],
      teacher: c[6].replace(/\[\d+\]/g, '').replace(/\s+/g, ' ').trim(),
      hours: c[3],
      credits: c[4],
      sessions,
    });
  }
  return courses;
}

// ---------------------------------------------------------------- 排课计划

const week1Monday = (cfg) => new Date(`${cfg.semester.week1Monday}T00:00:00+08:00`);

function dateOfWeek(cfg, week, weekday) {
  const d = new Date(week1Monday(cfg).getTime());
  d.setDate(d.getDate() + (week - 1) * 7 + (weekday - 1));
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const currentWeek = (cfg, now = new Date()) =>
  Math.floor((now.getTime() - week1Monday(cfg).getTime()) / (7 * 86400e3)) + 1;

const tsOf = (date, hhmm) => Math.floor(new Date(`${date}T${hhmm}:00+08:00`).getTime() / 1000);
const WD_CODE = { 1: 'MO', 2: 'TU', 3: 'WE', 4: 'TH', 5: 'FR', 6: 'SA', 7: 'SU' };
const WD_CN = { 1: '周一', 2: '周二', 3: '周三', 4: '周四', 5: '周五', 6: '周六', 7: '周日' };

function expandWeeks(spec, parity) {
  const out = [];
  for (const part of spec.split(',')) {
    const m = part.match(/^(\d+)(?:-(\d+))?$/);
    if (!m) continue;
    const a = +m[1];
    const b = m[2] ? +m[2] : a;
    for (let i = a; i <= b; i++) {
      if (parity === '单' && i % 2 === 0) continue;
      if (parity === '双' && i % 2 === 1) continue;
      out.push(i);
    }
  }
  return [...new Set(out)].sort((x, y) => x - y);
}

function buildPlan(courses, cfg, now = new Date()) {
  const holidays = new Set(cfg.holidays || []);
  const plans = [];
  for (const course of courses) {
    for (const s of course.sessions) {
      const keep = [];
      for (const w of expandWeeks(s.weekSpec, s.parity)) {
        const date = dateOfWeek(cfg, w, s.weekday);
        if (holidays.has(date)) continue;
        if (new Date(`${date}T${cfg.periods[String(s.to)][1]}:00+08:00`).getTime() <= now.getTime()) continue;
        keep.push(w);
      }
      if (!keep.length) continue;

      let start = 0;
      for (let i = 1; i <= keep.length; i++) {
        const gap = i < keep.length ? keep[i] - keep[i - 1] : null;
        const prevGap = i >= 2 ? keep[i - 1] - keep[i - 2] : null;
        if (i === keep.length || (prevGap !== null && gap !== prevGap)) {
          const run = keep.slice(start, i);
          start = i;
          const interval = run.length > 1 ? run[1] - run[0] : 1;
          const weekLabel =
            run.length === 1
              ? `第${run[0]}周`
              : interval === 2
                ? `第${run[0]}-${run[run.length - 1]}周（${run[0] % 2 ? '单' : '双'}周）`
                : `第${run[0]}-${run[run.length - 1]}周`;
          const date = dateOfWeek(cfg, run[0], s.weekday);
          plans.push({
            summary: course.name,
            location: s.room,
            teacher: course.teacher,
            weekday: s.weekday,
            from: s.from,
            to: s.to,
            weekLabel,
            startDate: date,
            startTS: tsOf(date, cfg.periods[String(s.from)][0]),
            endTS: tsOf(date, cfg.periods[String(s.to)][1]),
            rrule:
              run.length > 1
                ? `FREQ=WEEKLY;INTERVAL=${interval};BYDAY=${WD_CODE[s.weekday]};COUNT=${run.length}`
                : '',
          });
        }
      }
    }
  }
  plans.sort((a, b) => a.startDate.localeCompare(b.startDate) || a.summary.localeCompare(b.summary));
  return plans;
}

const syncKey = (p) => [p.summary, p.weekday, `${p.from}-${p.to}`, p.weekLabel, p.location].join('|');

function planToPayload(p, cfg) {
  const desc = [
    `**教师**：${p.teacher}`,
    `**节次**：第${p.from}-${p.to}节`,
    `**周次**：${p.weekLabel}`,
    `**教室**：${p.location}`,
    '',
    `jwcli-key: ${syncKey(p)}`,
  ].join('\n');
  const body = {
    summary: p.summary,
    description_rich: desc,
    start_time: { timestamp: String(p.startTS), timezone: 'Asia/Shanghai' },
    end_time: { timestamp: String(p.endTS), timezone: 'Asia/Shanghai' },
    location: { name: p.location },
    reminders: [{ minutes: cfg.reminderMinutes ?? 10 }],
    free_busy_status: 'busy',
    visibility: 'default',
  };
  if (p.rrule) body.recurrence = p.rrule;
  return body;
}

// ---------------------------------------------------------------- 飞书

function winCmd(bin, args) {
  const q = (s) => (/[\s"^&|<>()]/.test(s) ? `"${String(s).replace(/"/g, '""')}"` : String(s));
  return [bin, ...args].map(q).join(' ');
}

function lark(args, { cwd = __dirname } = {}) {
  const bin = process.env.JWCLI_LARK_BIN || 'lark-cli';
  const isWin = process.platform === 'win32';
  const file = isWin ? process.env.ComSpec || 'cmd.exe' : bin;
  const argv = isWin ? ['/d', '/s', '/c', winCmd(bin, args)] : args;
  return new Promise((resolve, reject) => {
    execFile(file, argv, { cwd, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      const text = `${stdout || ''}\n${stderr || ''}`;
      const lines = text.split(/\r?\n/);
      const at = lines.findIndex((l) => l.trimStart().startsWith('{'));
      if (at < 0) return reject(new Error(`lark-cli 输出无法解析：${text.slice(0, 300)}`));
      try {
        resolve(JSON.parse(lines.slice(at).join('\n')));
      } catch (e) {
        reject(new Error(`lark-cli 返回不是合法 JSON：${e.message}`));
      }
    });
  });
}

// ---------------------------------------------------------------- 登录

function cdpCall(wsUrl, method, params = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {}
      reject(new Error('CDP 超时'));
    }, 6000);
    ws.addEventListener('open', () => ws.send(JSON.stringify({ id: 1, method, params })));
    ws.addEventListener('message', (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.id === 1) {
        clearTimeout(timer);
        ws.close();
        resolve(m.result);
      }
    });
    ws.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error('CDP 连接失败'));
    });
  });
}

async function captureFromCdp(port) {
  const ver = await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(4000) })).json();
  const ua = ver['User-Agent'];
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(4000) })).json();
  const page = list.find((t) => t.type === 'page' && t.url.includes('gzgs.edu.cn'));
  if (!page) throw new Error('这个浏览器里没有打开教务系统页面，先在它里面访问 jwc.gzgs.edu.cn');
  const res = await cdpCall(page.webSocketDebuggerUrl, 'Network.getAllCookies');
  const cookies = (res.cookies || [])
    .filter((c) => c.domain.includes('gzgs.edu.cn'))
    .map((c) => ({ name: c.name, value: c.value, domain: c.domain.replace(/^\./, '') }));
  const hasTgc = cookies.some((c) => /^(TGC|CASTGC)$/i.test(c.name));
  const hasApp = cookies.some((c) => c.domain === 'jwc.gzgs.edu.cn' && c.name === 'JSESSIONID');
  if (!hasTgc && !hasApp) throw new Error('这个浏览器还没登录教务系统');
  return { ua, cookies };
}

async function cmdLogin(argv) {
  const cfg = loadConfig();
  const port0 = cfg.cdpPort || 9344;

  // 1) 从已经开着的浏览器直接抓（最省事）
  const attach = argv.find((a) => a.startsWith('--attach='))?.split('=')[1];
  if (attach) {
    const { ua, cookies } = await captureFromCdp(attach);
    saveCred({ ua, cookies });
    const s = await ensureSession();
    const xh = cfg.studentId || (await detectXh(s).catch(() => null));
    console.log(`✓ 已从端口 ${attach} 抓取凭证${xh ? `（学号 ${xh}）` : ''}，之后不需要浏览器。`);
    return;
  }

  // 2) 手动粘贴
  if (argv.includes('--paste')) {
    log('粘贴浏览器里 cas.gzgs.edu.cn 的 TGC 值（也可整行 cookie: TGC=xxx），回车结束：');
    const raw = await new Promise((res) => {
      let buf = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (d) => (buf += d));
      process.stdin.on('end', () => res(buf));
    });
    const m = raw.match(/TGC=([^;\s]+)/i) || raw.match(/^([A-Za-z0-9+/=._-]{20,})$/m);
    if (!m) die('没识别出 TGC');
    saveCred({ ua: cfg.browserUA || DEFAULT_UA, cookies: [{ name: 'TGC', value: m[1], domain: 'cas.gzgs.edu.cn' }] });
    const s = await ensureSession();
    console.log(`✓ 凭证已保存${cfg.studentId ? `（学号 ${cfg.studentId}）` : ''}`);
    return;
  }

  // 3) 拉起浏览器等登录
  const exe = cfg.browserPath || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
  if (!fs.existsSync(exe)) die(`找不到浏览器：${exe}\n请在 config.json 里改 browserPath`);
  log('正在打开浏览器…');
  spawn(
    exe,
    [
      `--remote-debugging-port=${port0}`,
      `--user-data-dir=${path.join(STATE_DIR, 'profile')}`,
      '--no-first-run',
      '--no-default-browser-check',
      `${CAS}/authserver/login?service=${encodeURIComponent(SERVICE)}`,
    ],
    { detached: true, stdio: 'ignore' }
  ).unref();

  log('\n  ┌────────────────────────────────────────────────┐');
  log('  │ 在弹出的窗口里登录（账号 + 密码 + 验证码）      │');
  log('  │ 登录成功后会自动抓凭证，你不用管               │');
  log('  └────────────────────────────────────────────────┘\n');

  const waitSec = Number(argv.find((a) => a.startsWith('--wait='))?.split('=')[1] || 300);
  const deadline = Date.now() + waitSec * 1000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000));
    try {
      const { ua, cookies } = await captureFromCdp(port0);
      saveCred({ ua, cookies });
      const s = await ensureSession();
      const xh = cfg.studentId || (await detectXh(s).catch(() => null));
      console.log(`✓ 登录成功${xh ? `（学号 ${xh}）` : ''}。浏览器窗口可以关掉了，以后都不需要它。`);
      return;
    } catch {
      /* 还没登录，继续等 */
    }
  }
  die(`等待超时：${waitSec} 秒内没拿到凭证。可以重试，或用 login --attach=<端口> / login --paste`);
}

// ---------------------------------------------------------------- 各命令

async function cmdStatus() {
  const cfg = loadConfig();
  const cred = loadCred();
  if (!cred) die('未登录。先跑：node jwcli.mjs login');
  console.log(`· 凭证保存于：${cred.savedAt || '未知'}`);
  console.log(`· 绑定 UA：${(cred.ua || DEFAULT_UA).slice(-40)}`);
  const s = await ensureSession({ quiet: true });
  const xh = cfg.studentId || (await detectXh(s).catch(() => null));
  console.log(`✓ 会话有效${xh ? `，学号 ${xh}` : ''}`);
  console.log(`· 今日是第 ${currentWeek(cfg)} 周（开学日 ${cfg.semester.week1Monday}）`);
}

async function cmdKb(argv) {
  const cfg = loadConfig();
  const fixture = argv.find((a) => a.startsWith('--fixture='))?.split('=')[1];
  let courses, xh;

  if (fixture) {
    xh = cfg.studentId || 'fixture';
    courses = parseKbTable(decodeGBK(fs.readFileSync(fixture)));
    log('· 使用本地课表快照');
  } else {
    const s = await ensureSession();
    ({ xh, courses } = await loadCourses(s, cfg));
  }

  if (argv.includes('--json')) {
    console.log(JSON.stringify({ studentId: xh, courses }, null, 1));
    return;
  }
  const credits = courses.reduce((a, c) => a + parseFloat(c.credits || 0), 0);
  console.log(`\n学号 ${xh} · ${courses.length} 门课 · ${credits} 学分\n`);
  const rows = [];
  for (const c of courses)
    for (const s of c.sessions)
      rows.push({
        wd: s.weekday,
        from: s.from,
        to: s.to,
        name: c.name,
        room: s.room,
        weeks: `${s.weekSpec}周${s.parity ? `(${s.parity})` : ''}`,
      });
  rows.sort((a, b) => a.wd - b.wd || a.from - b.from);
  console.log('星期  节次     课程                     教室             周次');
  console.log('─'.repeat(86));
  for (const r of rows)
    console.log(
      `${WD_CN[r.wd]}  ${String(r.from).padStart(2)}-${String(r.to).padEnd(2)}  ${r.name.padEnd(22, '　')}  ${(r.room || '').padEnd(15)}  ${r.weeks}`
    );
}

async function cmdSync(argv) {
  const cfg = loadConfig();
  const dry = argv.includes('--dry-run');
  const fixture = argv.find((a) => a.startsWith('--fixture='))?.split('=')[1];

  let courses;
  if (fixture) {
    courses = parseKbTable(decodeGBK(fs.readFileSync(fixture)));
    log('· 使用本地课表快照');
  } else {
    const s = await ensureSession();
    ({ courses } = await loadCourses(s, cfg));
  }

  const plan = buildPlan(courses, cfg);
  log(`· 计划 ${plan.length} 条日程（已跳过已过去的和节假日）`);

  const from = cfg.semester.week1Monday;
  const to = dateOfWeek(cfg, (cfg.semester.totalWeeks || 19) + 1, 1);
  const r = await lark(['calendar', '+agenda', '--start', from, '--end', to, '--as', cfg.feishu.as || 'user']);
  if (!r.ok) die(`读取日历失败：${JSON.stringify(r).slice(0, 300)}`);

  const existing = new Map();
  for (const e of r.data || []) {
    const m = (e.description || '').match(/jwcli-key:\s*(.+)/);
    if (!m) continue;
    const key = m[1].trim();
    if (!existing.has(key))
      existing.set(key, {
        master: e.recurring_event_id || e.event_id,
        isRecurring: Boolean(e.recurring_event_id),
      });
  }

  const want = new Map(plan.map((p) => [syncKey(p), p]));
  const toDelete = [...existing.keys()].filter((k) => !want.has(k));
  const toCreate = [...want.keys()].filter((k) => !existing.has(k));
  log(`· 日历里已有 ${existing.size} 条（本工具建的），需新增 ${toCreate.length} 条、删除 ${toDelete.length} 条`);

  if (dry) {
    for (const k of toCreate) console.log(`  + ${k}`);
    for (const k of toDelete) console.log(`  - ${k}`);
    return;
  }

  for (const k of toDelete) {
    const e = existing.get(k);
    const args = ['calendar', '+delete', '--event-id', e.master, '--yes', '--notify=false', '--as', cfg.feishu.as || 'user'];
    if (e.isRecurring) args.push('--apply-to', 'all'); // 单次日程带上会被拒
    const rr = await lark(args);
    console.log(`${rr.ok ? '✓' : '✗'} 删除  ${k}`);
  }

  const tmp = path.join(__dirname, '.tmp');
  fs.mkdirSync(tmp, { recursive: true });
  let i = 0;
  for (const k of toCreate) {
    const p = want.get(k);
    const rel = `.tmp/payload-${i++}.json`;
    fs.writeFileSync(path.join(__dirname, rel), JSON.stringify(planToPayload(p, cfg)));
    const rr = await lark([
      'calendar', 'events', 'create',
      '--calendar-id', cfg.feishu.calendarId || 'primary',
      '--data', `@${rel}`,
      '--as', cfg.feishu.as || 'user',
    ]);
    console.log(
      `${rr.ok ? '✓' : '✗'} 新增  ${p.startDate} ${WD_CN[p.weekday]} ${p.summary} @ ${p.location}（${p.weekLabel}）`
    );
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('\n完成。课表没变化时重跑不会有任何改动。');
}

async function cmdMenu() {
  const s = await ensureSession();
  const { buf } = await fetchJar(`${APP}/taglib/PopMenuServlet.jsp?menucode=rongrong&menutype=init`, s.jar, {
    ua: s.ua,
    headers: { Referer: `${APP}/frame/homes.action` },
  });
  const xml = decodeGBK(buf);
  const items = xml
    .split('<info>')
    .slice(1)
    .map((b) => {
      const g = (t) => {
        const o = `<${t}>`;
        const c = `</${t}>`;
        const i = b.indexOf(o);
        if (i < 0) return '';
        return b.slice(i + o.length, b.indexOf(c, i)).trim();
      };
      return {
        code: g('menucode'),
        parent: g('parentid'),
        name: g('menuname'),
        link: g('linkfile'),
        usable: g('iscanuse') === '1',
      };
    })
    .filter((x) => x.code && x.name);

  const byCode = new Map(items.map((x) => [x.code, x]));
  const kids = new Map();
  for (const it of items) {
    if (!it.usable) continue;
    const p = byCode.has(it.parent) ? it.parent : '__root__';
    if (!kids.has(p)) kids.set(p, []);
    kids.get(p).push(it);
  }

  const usable = items.filter((x) => x.usable);
  console.log(`\n这个身份一共能看到 ${usable.length} 项功能：\n`);

  const walk = (parent, depth) => {
    for (const it of (kids.get(parent) || []).sort((a, b) => a.code.localeCompare(b.code))) {
      const isGroup = kids.has(it.code);
      const indent = '  '.repeat(depth);
      const mark = isGroup ? '▸' : '·';
      const link = !isGroup && it.link && it.link !== '#' ? `  ${it.link}` : '';
      console.log(`${indent}${mark} ${it.name}${link}`);
      if (isGroup) walk(it.code, depth + 1);
    }
  };
  walk('__root__', 0);
  console.log('');
}

// ---------------------------------------------------------------- 通用表格解析

function tableRows(html) {
  const out = [];
  for (const m of html.matchAll(/<table[\s\S]*?<\/table>/gi))
    for (const r of m[0].matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
      const cs = [...r[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((x) =>
        x[1].replace(/<[^>]+>/g, ' ').replace(/&ensp;|&nbsp;/g, ' ').replace(/\s+/g, ' ').trim()
      );
      if (cs.length) out.push(cs);
    }
  return out;
}

// ---------------------------------------------------------------- 学业成绩

async function gradeTerm(s, xh, xn, xq, retried = false) {
  const q =
    `ysyx=yscj&sjxz=sjxz3&zx=1&fx=1&wz=0&rxnj=${xh.slice(0, 4)}&nj=${xh.slice(0, 4)}` +
    `&xsjd=1&xn=${xn}&xq=${xq}`;
  const buf = await fetchData(`成绩(${xn}-${xn + 1}-${xq + 1})`, async () => {
    const r = await fetchJar(`${APP}/student/xscj.stuckcj_data.jsp?${q}`, s.jar, {
      ua: s.ua,
      headers: { Referer: `${APP}/student/xscj.stuckcj.jsp` },
    });
    return r.buf;
  });
  // 会话可能在连续请求中被踢掉：失效页是 UTF-8，业务页是 GBK，两种都查一次
  const expired =
    buf.toString('utf8').includes('凭证已失效') || decodeGBK(buf).includes('凭证已失效');
  if (expired) {
    if (retried) return { title: '', courses: [] };
    const fresh = await ensureSession({ quiet: true });
    return gradeTerm(fresh, xh, xn, xq, true);
  }
  const rows = tableRows(decodeGBK(buf));
  const title = rows[0]?.[0] || '';
  const hi = rows.findIndex((r) => r[0] === '序号');
  if (hi < 0) return { title, courses: [] };
  const courses = rows
    .slice(hi + 1)
    .filter((r) => /^\d+$/.test(r[0] || ''))
    .map((r) => ({
      code: ((r[1] || '').match(/^\[([^\]]+)\]/) || [])[1] || '',
      name: (r[1] || '').replace(/^\[[^\]]+\]/, '').trim(),
      credits: parseFloat(r[2] || 0) || 0,
      category: r[4] || '',
      attempt: r[5] || '',
      examWay: r[6] || '',
      usual: r[8] || '',
      mid: r[9] || '',
      final: r[10] || '',
      score: r[12] || '',
    }));
  return { title, courses };
}

async function cmdCj(argv) {
  const cfg = loadConfig();
  const s = await ensureSession();
  const xh = cfg.studentId || (await detectXh(s));
  const asJson = argv.includes('--json');
  const termArg = argv.find((a) => a.startsWith('--term='))?.split('=')[1];
  const all = argv.includes('--all');

  const guess = semesterGuess();
  const terms = [];
  if (termArg) {
    const m = termArg.match(/^(\d{4})-([12])$/);
    if (!m) die('--term 格式应为 2025-1 或 2025-2');
    terms.push({ xn: +m[1], xq: +m[2] - 1 });
  } else if (all) {
    for (let y = +xh.slice(0, 4); y <= guess.xn; y++) for (const q of [0, 1]) terms.push({ xn: y, xq: q });
  } else {
    terms.push(guess);
  }

  const results = [];
  for (const t of terms) {
    const r = await gradeTerm(s, xh, t.xn, t.xq);
    if (r.courses.length) results.push({ ...t, ...r });
    await sleep(600);
  }

  if (asJson) {
    console.log(JSON.stringify({ studentId: xh, terms: results }, null, 1));
    return;
  }
  if (!results.length) {
    console.log('\n没有查到成绩记录（本学期成绩一般期末才发布）。\n');
    return;
  }
  for (const t of results) {
    const cr = t.courses.reduce((a, c) => a + c.credits, 0);
    console.log(`\n${t.title}\n${'─'.repeat(74)}`);
    console.log(`${t.courses.length} 门 · ${cr.toFixed(1)} 学分\n`);
    console.log('课程                                     学分  平时  期末  综合');
    for (const c of t.courses) {
      const sc = c.score === '' ? '-' : c.score;
      const mark = c.score !== '' && parseFloat(c.score) < 60 ? ` ⚠` : '';
      console.log(
        `${c.name.slice(0, 38).padEnd(40, '　')} ${String(c.credits).padStart(4)}  ${(c.usual || '-').padStart(4)}  ${(c.final || '-').padStart(4)}  ${sc.padStart(4)}${mark}`
      );
    }
    const bad = t.courses.filter((c) => c.score !== '' && parseFloat(c.score) < 60);
    if (bad.length) console.log(`\n⚠ 未通过 ${bad.length} 门：${bad.map((b) => b.name).join('、')}`);
  }
  console.log('');
}

// ---------------------------------------------------------------- 调课信息

async function cmdTk(argv) {
  const cfg = loadConfig();
  const s = await ensureSession();
  const xh = cfg.studentId || (await detectXh(s));
  const g = semesterGuess();
  const xn = cfg.semester.xn ?? g.xn;
  const xq = cfg.semester.xq ?? g.xq;

  const { buf } = await fetchJar(`${APP}/student/jxap.jxaptzxx_rpt.jsp?xh=${xh}&xn=${xn}&xq=${xq}`, s.jar, {
    ua: s.ua,
    headers: { Referer: `${APP}/student/jxap.jxaptzxx.html` },
  });
  const rows = tableRows(decodeGBK(buf));

  const blocks = [];
  let cur = null;
  for (const r of rows) {
    const c0 = r[0] || '';
    if (c0.startsWith('调课时间')) {
      cur = { time: c0.replace('调课时间：', '').trim(), type: (r[r.length - 1] || '').trim(), items: [], rest: [] };
      blocks.push(cur);
    } else if (cur) cur.rest.push(r);
  }
  for (const b of blocks) {
    for (const r of b.rest) {
      const c0 = r[0] || '';
      if (/^课\s*程/.test(c0)) {
        b.course = c0.replace(/^课\s*程：/, '').trim();
        b.classNo = (r[1] || '').replace(/^上课班号：/, '').trim();
      } else if (r.length >= 3 && r[1] && r[1] !== '调课项目') {
        b.items.push({ field: r[1], before: r[2] || '', after: r[3] || '' });
      } else if (c0.startsWith('调课原因')) {
        b.reason = c0.replace('调课原因：', '').trim();
      } else if (c0.startsWith('上课班级构成')) {
        b.classes = c0.replace('上课班级构成：', '').trim();
      }
    }
  }

  if (argv.includes('--json')) {
    console.log(JSON.stringify({ semester: `${xn}-${xn + 1}-${xq === 0 ? 1 : 2}`, blocks }, null, 1));
    return;
  }
  console.log(
    `\n${xn}-${xn + 1} 学年 ${xq === 0 ? '第一' : '第二'}学期 · 调课/停课/补课 ${blocks.length} 条\n`
  );
  const ICON = { 调课: '⇄', 停课: '✕', 补课: '＋' };
  for (const b of blocks) {
    console.log(`${ICON[b.type] || '·'} [${b.type}] ${b.course || ''}${b.classNo ? ` (${b.classNo})` : ''}  ${b.time}`);
    for (const it of b.items) {
      console.log(`    ${it.field}  ${it.before ? `${it.before} → ${it.after}` : `→ ${it.after}`}`);
    }
    if (b.reason) console.log(`    原因  ${b.reason}`);
    console.log('');
  }
}

// ---------------------------------------------------------------- 考试安排

async function dropList(s, comboBoxName, paramValue, ref = '/student/ksap.ksapb.html') {
  const body = new URLSearchParams({
    comboBoxName,
    paramValue: paramValue || '',
    isYXB: '',
    isCDDW: '',
    isXQ: '',
    isDJKSLB: '',
    isZY: '',
  });
  const { buf } = await fetchJar(`${APP}/frame/droplist/getDropLists.action`, s.jar, {
    ua: s.ua,
    method: 'POST',
    headers: {
      Referer: `${APP}${ref}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: body.toString(),
  });
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    return [];
  }
}

async function cmdKs(argv) {
  const s = await ensureSession();
  const terms = await dropList(s, 'Ms_COMMON_FBXNXQ', 'xtdm=jw&zxtdm=7&kgmc=kw_fbksap');
  if (!terms.length) {
    console.log('\n学校还没发布任何考试安排。\n');
    return;
  }
  const all = [];
  for (const t of terms) {
    // 关键：下一级下拉的参数 = 上一级的 paramValue + &xnxq=<上一级选中值>
    const rounds = await dropList(s, 'Ms_KSSW_FBKSLC', `xtdm=jw&zxtdm=7&kgmc=kw_fbksap&xnxq=${t.code}`);
    if (!rounds.length) {
      console.log(`· ${t.name}：考试轮次未发布`);
      continue;
    }
    for (const rd of rounds) {
      const body = new URLSearchParams({
        xn: t.code.slice(0, 4),
        xq: t.code.slice(4, 5),
        title: rd.name,
        xnxq: t.code,
        kslc: rd.code,
      });
      const { buf } = await fetchJar(`${APP}/student/ksap.ksapb_date.jsp`, s.jar, {
        ua: s.ua,
        method: 'POST',
        headers: {
          Referer: `${APP}/student/ksap.ksapb.html`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: body.toString(),
      });
      const rows = tableRows(decodeGBK(buf));
      const hi = rows.findIndex((r) => r.some((c) => /考试时间|课程|考场/.test(c)));
      const data = hi >= 0 ? rows.slice(hi + 1).filter((r) => r.some((c) => c)) : [];
      if (data.length) {
        all.push({ term: t.name, round: rd.name, header: rows[hi], rows: data, termCode: t.code });
      } else {
        log(`· ${t.name} / ${rd.name}：已发布该轮次，但没有你的考试记录`);
      }
    }
  }

  if (argv.includes('--json')) {
    console.log(JSON.stringify(all, null, 1));
    return;
  }
  if (!all.length) {
    console.log(
      `\n已确认：${terms.map((t) => t.name).join(' / ')} 都查了，系统里**没有考试安排数据**。\n` +
        `（接口正常返回，是学校还没把考试安排发布到这个模块）\n`
    );
    return;
  }
  for (const g of all) {
    console.log(`\n${g.term} · ${g.round}`);
    console.log('─'.repeat(70));
    console.log(g.header.join(' | '));
    for (const r of g.rows) console.log(r.join(' | '));
  }
  console.log('');
}

// ---------------------------------------------------------------- 学业总览

const LEVEL_SCORE = { 优秀: 95, 良好: 85, 中等: 75, 及格: 65, 不及格: 50 };
const scoreNum = (s) => {
  if (!s) return null;
  const n = parseFloat(s);
  if (!Number.isNaN(n)) return n;
  return LEVEL_SCORE[s] ?? null;
};

async function cmdXf() {
  const cfg = loadConfig();
  const s = await ensureSession();
  const xh = cfg.studentId || (await detectXh(s));
  const guess = semesterGuess();

  const terms = [];
  for (let y = +xh.slice(0, 4); y <= guess.xn; y++) {
    for (const q of [0, 1]) {
      const g = await gradeTerm(s, xh, y, q);
      if (g.courses.length) terms.push({ xn: y, xq: q, ...g });
      await sleep(600);
    }
  }
  if (!terms.length) {
    console.log('\n还没有任何成绩记录。\n');
    return;
  }

  let totalCr = 0;
  let weightedSum = 0;
  let weightedCr = 0;
  let failed = 0;
  let levelOnly = 0;

  console.log('\n学期                      门数   学分   加权平均分');
  console.log('─'.repeat(56));
  for (const t of terms) {
    let cr = 0;
    let ws = 0;
    let wc = 0;
    for (const c of t.courses) {
      cr += c.credits;
      if (c.score && Number.isNaN(parseFloat(c.score))) levelOnly++;
      const n = scoreNum(c.score);
      if (n === null) continue;
      ws += n * c.credits;
      wc += c.credits;
      if (n < 60) failed++;
    }
    totalCr += cr;
    weightedSum += ws;
    weightedCr += wc;
    const avg = wc ? (ws / wc).toFixed(2) : '-';
    console.log(`${t.title.padEnd(24, '　')} ${String(t.courses.length).padStart(3)}  ${String(cr).padStart(6)}   ${String(avg).padStart(8)}`);
  }
  console.log('─'.repeat(56));
  const all = weightedCr ? (weightedSum / weightedCr).toFixed(2) : '-';
  console.log(`合计 ${terms.length} 个学期 · 已修 ${totalCr.toFixed(1)} 学分 · 加权平均 ${all}`);
  console.log(
    `\n说明：加权平均分 = Σ(学分 × 综合成绩) / Σ学分；其中 ${levelOnly} 门等级制课程按 优秀95 / 良好85 / 中等75 / 及格65 折算计入。`
  );
  if (failed) console.log(`⚠ 有 ${failed} 门百分制课程低于 60 分。`);
  console.log('');
}

// ---------------------------------------------------------------- 入口

const help = `
jwcli — 广州工商学院教务系统命令行

  node jwcli.mjs login                    登录一次（弹浏览器）
  node jwcli.mjs login --attach=9344      直接从已登录的浏览器抓凭证
  node jwcli.mjs login --paste            手动粘贴 TGC
  node jwcli.mjs status                   凭证 / 第几周
  node jwcli.mjs menu                     列出这个身份能用的所有功能
  node jwcli.mjs kb [--json]              拉课表
  node jwcli.mjs cj [--all|--term=2025-2] 查学业成绩
  node jwcli.mjs xf                       学业总览（学分 / 加权平均分）
  node jwcli.mjs ks                       考试安排
  node jwcli.mjs tk                       调课/停课/补课通知
  node jwcli.mjs sync [--dry-run]         同步到飞书日历

  --fixture=<file>   用本地课表 HTML 跑（离线调试）
`;

async function main() {
  const [cmd, ...argv] = process.argv.slice(2);
  switch (cmd) {
    case 'login':
      await cmdLogin(argv);
      break;
    case 'status':
      await cmdStatus();
      break;
    case 'menu':
      await cmdMenu();
      break;
    case 'kb':
      await cmdKb(argv);
      break;
    case 'cj':
      await cmdCj(argv);
      break;
    case 'xf':
      await cmdXf();
      break;
    case 'ks':
      await cmdKs(argv);
      break;
    case 'tk':
      await cmdTk(argv);
      break;
    case 'sync':
      await cmdSync(argv);
      break;
    default:
      console.log(help);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    await main();
  } catch (e) {
    console.error(`\n✗ ${e.message || String(e)}\n`);
    process.exit(1);
  }
}

// 供 MCP server 复用（核心逻辑集中在这里，不要让两个入口各写一份）
export {
  UserError,
  log,
  APP,
  WD_CN,
  Jar,
  fetchJar,
  fetchData,
  sleep,
  decodeGBK,
  loadConfig,
  loadCred,
  ensureSession,
  probeSession,
  detectXh,
  fetchKbHtml,
  loadCourses,
  captureFromCdp,
  saveCred,
  DEFAULT_UA,
  parseKbTable,
  semesterGuess,
  buildPlan,
  planToPayload,
  syncKey,
  currentWeek,
  week1Monday,
  dateOfWeek,
  tableRows,
  gradeTerm,
  dropList,
  lark,
};
