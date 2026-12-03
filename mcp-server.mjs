#!/usr/bin/env node
/**
 * jwcli MCP server —— 把广州工商学院教务系统的能力暴露成 MCP 工具，
 * 任何支持 MCP 的 AI 客户端都能直接调用（课表 / 成绩 / 考试 / 调课 / 同步日历）。
 *
 * 传输：stdio，**换行分隔的 JSON-RPC 2.0**（MCP 规范）。
 * stdout 只允许出现协议消息；所有日志走 stderr。
 *
 * 核心逻辑全部复用 jwcli.mjs 的导出，不重复实现。
 */

import readline from 'node:readline';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  ensureSession,
  loadConfig,
  loadCred,
  detectXh,
  loadCourses,
  parseKbTable,
  decodeGBK,
  semesterGuess,
  buildPlan,
  currentWeek,
  tableRows,
  gradeTerm,
  dropList,
  sleep,
  fetchJar,
  captureFromCdp,
  saveCred,
  DEFAULT_UA,
  APP,
  WD_CN,
  UserError,
} from './jwcli.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_INFO = { name: 'jwcli', version: '1.0.0' };
const DEFAULT_PROTOCOL = '2024-11-05';

const log = (...a) => console.error('[jwcli-mcp]', ...a);

// ---------------------------------------------------------------- 业务封装

/** 拿一批课程 + 学号；失败抛 UserError */
async function fetchTimetable() {
  const cfg = loadConfig();
  const s = await ensureSession({ quiet: true });
  const { xh, courses } = await loadCourses(s, cfg);
  return { cfg, xh, courses };
}

function flattenSessions(courses) {
  const rows = [];
  for (const c of courses)
    for (const sess of c.sessions)
      rows.push({
        course: c.name,
        code: c.code || '',
        credits: c.credits,
        teacher: c.teacher,
        weekday: sess.weekday,
        weekdayName: WD_CN[sess.weekday],
        from: sess.from,
        to: sess.to,
        weeks: `${sess.weekSpec}${sess.parity ? `(${sess.parity})` : ''}`,
        room: sess.room,
      });
  rows.sort((a, b) => a.weekday - b.weekday || a.from - b.from);
  return rows;
}

async function fetchGrades({ term, all }) {
  const cfg = loadConfig();
  const s = await ensureSession({ quiet: true });
  const xh = cfg.studentId || (await detectXh(s));
  const guess = semesterGuess();

  let terms;
  if (term) {
    const m = String(term).match(/^(\d{4})-([12])$/);
    if (!m) throw new UserError('term 格式应为 "2025-2"（学年-第几学期）');
    terms = [{ xn: +m[1], xq: +m[2] - 1 }];
  } else if (all) {
    terms = [];
    for (let y = +xh.slice(0, 4); y <= guess.xn; y++) for (const q of [0, 1]) terms.push({ xn: y, xq: q });
  } else {
    terms = [guess];
  }

  const out = [];
  for (const t of terms) {
    const r = await gradeTerm(s, xh, t.xn, t.xq);
    if (r.courses.length) out.push({ xn: t.xn, xq: t.xq, title: r.title, courses: r.courses });
    await sleep(600); // 避免触发软限流
  }
  return { studentId: xh, terms: out };
}

const LEVEL_SCORE = { 优秀: 95, 良好: 85, 中等: 75, 及格: 65, 不及格: 50 };
const scoreNum = (v) => {
  if (!v) return null;
  const n = parseFloat(v);
  if (!Number.isNaN(n)) return n;
  return LEVEL_SCORE[v] ?? null;
};

function summarize(g) {
  const terms = g.terms.map((t) => {
    let credits = 0;
    let ws = 0;
    let wc = 0;
    let failed = 0;
    for (const c of t.courses) {
      credits += c.credits;
      const n = scoreNum(c.score);
      if (n === null) continue;
      ws += n * c.credits;
      wc += c.credits;
      if (n < 60) failed++;
    }
    return {
      term: t.title,
      courses: t.courses.length,
      credits,
      weightedAverage: wc ? +(ws / wc).toFixed(2) : null,
      failed,
    };
  });
  const totalCredits = terms.reduce((a, b) => a + b.credits, 0);
  const tws = g.terms.reduce((a, t) => {
    for (const c of t.courses) {
      const n = scoreNum(c.score);
      if (n !== null) a.ws += n * c.credits;
      if (n !== null) a.wc += c.credits;
    }
    return a;
  }, { ws: 0, wc: 0 });
  return {
    studentId: g.studentId,
    terms,
    totalCredits,
    weightedAverage: tws.wc ? +(tws.ws / tws.wc).toFixed(2) : null,
    failedCourses: terms.reduce((a, b) => a + b.failed, 0),
  };
}

async function fetchExams() {
  const s = await ensureSession({ quiet: true });
  const base = 'xtdm=jw&zxtdm=7&kgmc=kw_fbksap';
  const terms = await dropList(s, 'Ms_COMMON_FBXNXQ', base);
  const out = [];
  const notes = [];
  for (const t of terms) {
    // 级联下拉：子级 paramValue = 父级 paramValue + &xnxq=<选中值>（踩过坑）
    const rounds = await dropList(s, 'Ms_KSSW_FBKSLC', `${base}&xnxq=${t.code}`);
    if (!rounds.length) {
      notes.push(`${t.name}：考试轮次未发布`);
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
        headers: { Referer: `${APP}/student/ksap.ksapb.html`, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
      });
      const rows = tableRows(decodeGBK(buf));
      const hi = rows.findIndex((r) => r.some((c) => /考试时间|课程|考场/.test(c)));
      const data = hi >= 0 ? rows.slice(hi + 1).filter((r) => r.some((c) => c)) : [];
      if (data.length) out.push({ term: t.name, round: rd.name, header: rows[hi], rows: data });
      else notes.push(`${t.name} / ${rd.name}：该轮次已发布但无你的考试`);
    }
  }
  return { exams: out, notes };
}

async function fetchAdjustments() {
  const cfg = loadConfig();
  const s = await ensureSession({ quiet: true });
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
      cur = { time: c0.replace('调课时间：', '').trim(), type: (r[r.length - 1] || '').trim(), changes: [] };
      blocks.push(cur);
    } else if (cur) {
      if (/^课\s*程/.test(c0)) {
        cur.course = c0.replace(/^课\s*程：/, '').trim();
        cur.classNo = (r[1] || '').replace(/^上课班号：/, '').trim();
      } else if (r.length >= 3 && r[1] && r[1] !== '调课项目') {
        cur.changes.push({ item: r[1], before: r[2] || '', after: r[3] || '' });
      } else if (c0.startsWith('调课原因')) {
        cur.reason = c0.replace('调课原因：', '').trim();
      }
    }
  }
  return { semester: `${xn}-${xn + 1}-${xq === 0 ? 1 : 2}`, count: blocks.length, blocks };
}

async function runSync(dryRun) {
  // 同步涉及写日历，直接复用 CLI 入口，保证与手工执行完全一致
  return new Promise((resolve) => {
    const args = [path.join(__dirname, 'jwcli.mjs'), 'sync'];
    if (dryRun) args.push('--dry-run');
    execFile(process.execPath, args, { cwd: __dirname, maxBuffer: 8 << 20 }, (err, stdout, stderr) => {
      resolve(`${stdout || ''}${stderr || ''}`.trim() || (err ? String(err) : ''));
    });
  });
}

// ---------------------------------------------------------------- 登录

/**
 * 登录教务系统。
 *   - 传 tgc：直接写入（需要从浏览器 F12 复制）
 *   - 不传：拉起浏览器等用户登录，成功后自动抓 TGC + 真实 UA
 * 浏览器 profile 是持久的，所以超时后再调一次通常立刻成功。
 */
async function doLogin({ tgc, ua, waitSeconds = 90 } = {}) {
  const cfg = loadConfig();

  if (tgc && String(tgc).trim()) {
    const raw = String(tgc).trim();
    const m = raw.match(/TGC=([^;\s]+)/i);
    const value = m ? m[1] : raw;
    saveCred({ ua: ua || DEFAULT_UA, cookies: [{ name: 'TGC', value, domain: 'cas.gzgs.edu.cn' }] });
    const s = await ensureSession({ quiet: true });
    const xh = cfg.studentId || (await detectXh(s).catch(() => null));
    return { ok: true, mode: 'paste', studentId: xh, message: '已保存 TGC 并验证通过' };
  }

  const exe =
    cfg.browserPath || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
  if (!fs.existsSync(exe)) throw new UserError(`找不到浏览器：${exe}，请在 config.json 里改 browserPath`);

  const port = cfg.cdpPort || 9344;
  const profile = path.join(os.homedir(), '.jwcli', 'profile');

  spawn(
    exe,
    [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      'https://jwc.gzgs.edu.cn/',
    ],
    { detached: true, stdio: 'ignore' }
  ).unref();

  const secs = Math.max(10, Math.min(300, Number(waitSeconds) || 90));
  const deadline = Date.now() + secs * 1000;
  let lastErr = null;
  while (Date.now() < deadline) {
    await sleep(2000);
    try {
      const { ua: realUa, cookies } = await captureFromCdp(port);
      saveCred({ ua: realUa, cookies });
      const s = await ensureSession({ quiet: true });
      const xh = cfg.studentId || (await detectXh(s).catch(() => null));
      return {
        ok: true,
        mode: 'browser',
        studentId: xh,
        message: '浏览器登录态已抓取并验证通过，窗口可以关掉了',
      };
    } catch (e) {
      lastErr = e;
    }
  }
  throw new UserError(
    `等待 ${secs}s 仍未检测到登录。浏览器窗口已打开，请在其中完成登录后再调用一次 jw_login（会立刻成功）。` +
      (lastErr ? ` 最后一次探测：${lastErr.message}` : '')
  );
}

// ---------------------------------------------------------------- 工具定义

const TOOLS = [
  {
    name: 'jw_login',
    description:
      '登录教务系统（一次性）。两种用法：① 传 tgc —— 直接把浏览器里 cas.gzgs.edu.cn 的 TGC 值写进去；' +
      '② 不传 —— 弹出浏览器窗口让用户登录，最多等 waitSeconds 秒，成功后自动抓取凭证。' +
      '注意：该校 CAS 的 TGC 是 JWT 且绑定 User-Agent，浏览器方式会自动记录真实 UA；手工粘贴时建议一并提供 ua。',
    inputSchema: {
      type: 'object',
      properties: {
        tgc: { type: 'string', description: '浏览器 F12 → Cookies → cas.gzgs.edu.cn 里的 TGC 值' },
        ua: { type: 'string', description: '手工粘贴 TGC 时，最好提供同一浏览器的 User-Agent' },
        waitSeconds: { type: 'number', description: '浏览器方式最长等待秒数，默认 90，上限 300' },
      },
      additionalProperties: false,
    },
    handler: async (a = {}) => doLogin(a),
  },
  {
    name: 'jw_status',
    description: '检查教务系统登录凭证是否有效，并返回今天是第几教学周。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: async () => {
      const cfg = loadConfig();
      const cred = loadCred();
      if (!cred) throw new UserError('还没有登录凭证。请在终端执行：node jwcli.mjs login');
      const s = await ensureSession({ quiet: true });
      const xh = cfg.studentId || (await detectXh(s));
      return {
        ok: true,
        studentId: xh,
        currentWeek: currentWeek(cfg),
        semesterStart: cfg.semester.week1Monday,
        credentialSavedAt: cred.savedAt,
      };
    },
  },
  {
    name: 'jw_timetable',
    description: '获取本学期个人课表（课程、星期、节次、周次、教室、教师）。',
    inputSchema: {
      type: 'object',
      properties: { raw: { type: 'boolean', description: 'true 时返回原始课程结构而不是扁平列表' } },
      additionalProperties: false,
    },
    handler: async ({ raw } = {}) => {
      const { xh, courses } = await fetchTimetable();
      const cfg = loadConfig();
      return {
        studentId: xh,
        currentWeek: currentWeek(cfg),
        courseCount: courses.length,
        totalCredits: courses.reduce((a, c) => a + (parseFloat(c.credits) || 0), 0),
        sessions: raw ? courses : flattenSessions(courses),
      };
    },
  },
  {
    name: 'jw_grades',
    description: '查询学业成绩。term 形如 "2025-2"；all=true 查全部学期；都不传则查当前学期。',
    inputSchema: {
      type: 'object',
      properties: {
        term: { type: 'string', description: '学年-学期，例如 "2025-2"' },
        all: { type: 'boolean', description: '查询入学以来全部学期' },
      },
      additionalProperties: false,
    },
    handler: async (a = {}) => fetchGrades(a),
  },
  {
    name: 'jw_academic_overview',
    description: '学业总览：每学期门数/学分/加权平均分，以及累计学分与加权平均分。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: async () => summarize(await fetchGrades({ all: true })),
  },
  {
    name: 'jw_exams',
    description: '查询考试安排（课程、考试时间、地点、座位号）。数据取决于学校是否已发布考试轮次。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: async () => fetchExams(),
  },
  {
    name: 'jw_schedule_changes',
    description: '查询本学期调课 / 停课 / 补课通知，含调课前后的具体变化。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: async () => fetchAdjustments(),
  },
  {
    name: 'jw_sync_calendar',
    description: '把课表同步到飞书日历（只增删本工具创建的日程，幂等）。dryRun=true 只返回差异不执行。',
    inputSchema: {
      type: 'object',
      properties: { dryRun: { type: 'boolean', description: '只预览差异，不实际修改日历' } },
      additionalProperties: false,
    },
    handler: async ({ dryRun } = {}) => ({ dryRun: Boolean(dryRun), output: await runSync(Boolean(dryRun)) }),
  },
];

const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]));

// ---------------------------------------------------------------- MCP 协议

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function replyError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

function ok(text, structured) {
  const res = { content: [{ type: 'text', text }] };
  if (structured !== undefined) res.structuredContent = structured;
  return res;
}

function fail(text) {
  return { content: [{ type: 'text', text }], isError: true };
}

async function handle(msg) {
  const { id, method, params } = msg;

  switch (method) {
    case 'initialize': {
      const requested = params?.protocolVersion;
      const version = typeof requested === 'string' && requested ? requested : DEFAULT_PROTOCOL;
      reply(id, {
        protocolVersion: version,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
        instructions:
          '广州工商学院教务系统工具集。数据来自学校的青果教务系统；飞书同步会调用本地 lark-cli。' +
          '未登录时先让用户在终端执行 `node jwcli.mjs login`。',
      });
      return;
    }
    case 'notifications/initialized':
    case 'initialized':
      return; // 通知无需响应
    case 'ping':
      reply(id, {});
      return;
    case 'tools/list':
      reply(id, {
        tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
      });
      return;
    case 'tools/call': {
      const name = params?.name;
      const args = params?.arguments || {};
      const tool = TOOL_MAP.get(name);
      if (!tool) {
        replyError(id, -32602, `未知工具：${name}`);
        return;
      }
      try {
        const data = await tool.handler(args);
        const text = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
        reply(id, ok(text, typeof data === 'object' ? data : undefined));
      } catch (e) {
        const msg2 = e?.message || String(e);
        log(`tools/call ${name} 失败：`, msg2);
        reply(id, fail(`调用 ${name} 失败：${msg2}`));
      }
      return;
    }
    default:
      if (id !== undefined) replyError(id, -32601, `不支持的方法：${method}`);
  }
}

function start() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const text = line.trim();
    if (!text) return;
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      log('收到无法解析的消息，已忽略');
      return;
    }
    handle(msg).catch((e) => {
      log('处理消息异常：', e?.message || e);
      if (msg.id !== undefined) replyError(msg.id, -32603, e?.message || 'internal error');
    });
  });
  rl.on('close', () => process.exit(0));
  log(`${SERVER_INFO.name} v${SERVER_INFO.version} 已就绪（stdio）`);
}

start();
