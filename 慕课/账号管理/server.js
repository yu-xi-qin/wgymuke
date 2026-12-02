/*
 * 刷课配置管理器 - 本地服务端
 * 零依赖，仅用 Node 内置模块。监听 127.0.0.1:10087。
 * 负责读取/校验/备份/写回 C:\刷课\config.json，以及管理网站预设库 sites.json。
 */
'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');
const answerer = require('./answerer');

const ROOT = path.resolve(__dirname, '..');       // 刷课-分享版根目录
const CORE = path.join(ROOT, '刷课程序');          // 原版刷课程序目录
const CONFIG_PATH = path.join(CORE, 'config.json');
const SITES_PATH = path.join(CORE, 'sites.json');
const PENDING_PATH = path.join(ROOT, 'pending.json');   // 待修复账号（登录失败的）
const LOG_PATH = path.join(CORE, 'logs', 'aoaostar.log');
const EXE = path.join(CORE, 'aoaostar_mooc.exe');
const PORT = 10087;
const HOST = '127.0.0.1';

/* ---------------------------------------------------------------- 工具 */

function send(res, code, data, type) {
  const body = type === 'text' ? String(data) : JSON.stringify(data, null, 2);
  res.writeHead(code, {
    'Content-Type': type === 'text'
      ? 'text/plain; charset=utf-8'
      : 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJson(file, fallback) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch (e) {
    return fallback;
  }
}

function writeJsonAtomic(file, data) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

function timestamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * 只保留网站根地址（协议 + 域名 + 端口）。
 * 用户常把课程页地址整段粘进来（如 /user/index?kind=run），
 * 后面拼接登录接口时路径会插错，导致本来正确的账号被判登录失败。
 */
function normalizeBaseUrl(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.origin;
  } catch (e) { /* 非法地址原样返回，交给上层校验报错 */ }
  return s.replace(/\/+$/, '');
}

/* ------------------------------------------------------- 刷课进程状态 */

function moocStatus() {
  return new Promise((resolve) => {
    execFile('tasklist', ['/FI', 'IMAGENAME eq aoaostar_mooc.exe', '/FO', 'CSV', '/NH'], { windowsHide: true }, (err, stdout) => {
      if (err) return resolve({ running: false, pid: null });
      const lines = String(stdout).split(/\r?\n/).filter((l) => l.trim());
      const hit = lines.find((l) => /aoaostar_mooc\.exe/i.test(l));
      if (!hit) return resolve({ running: false, pid: null });
      const cols = hit.split('","').map((s) => s.replace(/^"|"$/g, '').trim());
      resolve({ running: true, pid: Number(cols[1]) || null });
    });
  });
}

function runCmd(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true }, (err) => resolve(!err));
  });
}

/** 停止刷课程序并等待进程真正退出（taskkill 需要镜像名，不能传完整路径） */
async function stopMoocProcess() {
  await runCmd('taskkill', ['/f', '/im', path.basename(EXE)]);
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 300));
    const st = await moocStatus();
    if (!st.running) return true;
  }
  return false;
}

/** 启动刷课程序并等待端口就绪。已被 /api/mooc/start 与 /api/mooc/restart 复用。 */
async function startMoocProcess() {
  const status = await moocStatus();
  if (status.running) return { ok: true, already: true, running: true, pid: status.pid };

  // 直接 spawn exe，避开 .bat（后台运行.bat 依赖 mshta，可能被系统策略禁用）
  if (!fs.existsSync(EXE)) return { ok: false, running: false, error: '找不到 ' + EXE };

  try {
    const child = spawn(EXE, [], {
      cwd: CORE,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
  } catch (e) {
    return { ok: false, running: false, error: '启动失败：' + e.message };
  }

  let after = { running: false, pid: null };
  for (let i = 0; i < 24; i++) {
    await new Promise((r) => setTimeout(r, 500));
    after = await moocStatus();
    if (after.running) break;
  }
  return {
    ok: after.running,
    running: after.running,
    pid: after.pid,
    error: after.running ? undefined : '进程未能启动，可能端口 10086 已被占用',
  };
}

/* --------------------------------------------------- 账号登录预检 */

/**
 * 刷课程序遇到一个无效账号（如学号不存在）会直接 FATA 退出，
 * 导致所有账号都白跑。所以在启动前先用真实接口逐个验证。
 */
function probeAccount(user) {
  return new Promise((resolve) => {
    const base = normalizeBaseUrl(user.base_url);
    const sid = Number(user.school_id) || 0;
    if (!base) return resolve({ ok: false, reason: '网站地址为空' });

    const url = `${base}/api/login.json?schoolId=${sid}&username=${encodeURIComponent(user.username)}&password=${encodeURIComponent(user.password)}&isAllCookie=1`;
    const lib = base.startsWith('https:') ? https : http;
    const req = lib.get(url, { timeout: 12000, rejectUnauthorized: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { if (body.length < 20000) body += c; });
      res.on('end', () => {
        if (res.statusCode !== 200) {
          return resolve({ ok: false, reason: 'HTTP ' + res.statusCode });
        }
        let data;
        try { data = JSON.parse(body); } catch (e) {
          return resolve({ ok: false, reason: '返回内容不是合法 JSON' });
        }
        // 平台约定：_code=0 且 status=true 表示登录成功
        const code = data._code ?? data.code;
        const status = data.status;
        const msg = String(data.msg ?? data.message ?? '').slice(0, 80);

        if (code === 0 && status === true) {
          const name = data.result && data.result.data && data.result.data.name;
          return resolve({ ok: true, reason: name ? ('登录成功：' + name) : '登录成功' });
        }
        if (code === 0 && status === undefined && !msg) {
          return resolve({ ok: true, reason: '登录成功' });
        }
        return resolve({ ok: false, reason: msg || ('接口返回异常 _code=' + code) });
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, reason: '请求超时' }); });
    req.on('error', (e) => resolve({ ok: false, reason: e.message }));
  });
}

/* ------------------------------------------------------------ 校验 */

function validateConfig(cfg) {
  const errors = [];
  if (!cfg || typeof cfg !== 'object') return ['配置格式错误：必须是对象'];

  const g = cfg.global;
  if (!g || typeof g !== 'object') {
    errors.push('缺少 global 配置段');
  } else {
    const server = String(g.server ?? '').trim();
    if (!server) {
      errors.push('global.server 不能为空');
    } else if (!/^:\d{1,5}$/.test(server)) {
      errors.push('global.server 格式应为 :端口，例如 :10086');
    } else if (Number(server.slice(1)) > 65535) {
      errors.push('global.server 端口超出范围');
    }
    const limit = Number(g.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 9999) {
      errors.push('global.limit（并发协程数）必须是 1-9999 的整数');
    }
  }

  if (!Array.isArray(cfg.users)) {
    errors.push('缺少 users 数组');
  } else {
    cfg.users.forEach((u, i) => {
      const tag = `第 ${i + 1} 个账号`;
      if (!u || typeof u !== 'object') {
        errors.push(`${tag} 格式错误`);
        return;
      }
      const url = String(u.base_url ?? '').trim();
      if (!url) {
        errors.push(`${tag}：缺少网站地址 base_url`);
      } else if (!/^https?:\/\/[^\s/]+/.test(url)) {
        errors.push(`${tag}：网站地址需以 http:// 或 https:// 开头（当前 "${url}"）`);
      }
      if (!String(u.username ?? '').trim()) {
        errors.push(`${tag}：学号不能为空`);
      }
      if (String(u.password ?? '') === '') {
        errors.push(`${tag}：密码不能为空`);
      }
      const sid = Number(u.school_id);
      if (!Number.isInteger(sid) || sid < 0) {
        errors.push(`${tag}：学校 ID 必须是 0 或正整数`);
      }
    });
  }
  return errors;
}

function normalizeConfig(cfg) {
  const g = cfg.global || {};
  return {
    global: {
      server: String(g.server ?? ':10086').trim(),
      limit: Math.max(1, Number(g.limit) || 99),
    },
    users: (cfg.users || []).map((u) => ({
      base_url: normalizeBaseUrl(u.base_url),
      school_id: Math.max(0, Number(u.school_id) || 0),
      username: String(u.username ?? '').trim(),
      password: String(u.password ?? ''),
    })),
  };
}

/* --------------------------------------------------- 学习进度解析 */

/**
 * 日志里的长行会被截断成多行（如 "提交学时成\n成功!"），
 * 这里把非日志开头的行合并回上一行，避免正则匹配失败。
 */
function normalizeLines(text) {
  // 日志带 ANSI 颜色码（如 \x1b[36mINFO\x1b[0m），先剥离再按行合并
  const clean = text.replace(/\x1b\[[0-9;]*m/g, '');
  const raw = clean.split(/\r?\n/);
  const out = [];
  for (const line of raw) {
    const t = line.trim();
    if (/^(INFO|ERRO|FATA|WARN)\[/.test(t) || out.length === 0) {
      out.push(line);
    } else {
      out[out.length - 1] += line;
    }
  }
  return out;
}

const RE_SUBMIT = /INFO\[([^\]]+)\]\s+\[协程ID=\d+\]\[(\d+)\]\s+(.+?)\[nodeId=(\d+)\],\s*提交学时成功.*?当前进度:\s*(\d+)%/;
const RE_COURSE = /INFO\[([^\]]+)\]\s+\[协程ID=\d+\]\[(\d+)\]\s+当前课程\[(.+?)\]\[(\w+)\]\s+进度:\s*已学习\s+(\d+)%/;
const RE_TOTAL  = /\[协程ID=\d+\]\[(\d+)\]\s+获取全部在学课程成功,\s*共计\s*(\d+)\s*门/;
const RE_DONE   = /INFO\[([^\]]+)\]\s+恭喜您,\s*所有任务都已全部完成/;

function parseProgress() {
  const accounts = new Map();   // username -> { courses: Map, lastTime }
  const order = [];             // 保持账号出现顺序

  let text = '';
  try {
    const stat = fs.statSync(LOG_PATH);
    const readLen = Math.min(stat.size, 3 * 1024 * 1024); // 只读尾部 3MB
    const fd = fs.openSync(LOG_PATH, 'r');
    const buf = Buffer.alloc(readLen);
    fs.readSync(fd, buf, 0, readLen, stat.size - readLen);
    fs.closeSync(fd);
    text = buf.toString('utf8');
    // 丢弃首行（可能被截断）
    text = text.slice(text.indexOf('\n') + 1);
  } catch (e) {
    return { accounts: [], overall: { completed: 0, total: 0 }, running: false, error: e.message };
  }

  const lines = normalizeLines(text);

  const touch = (u) => {
    if (!accounts.has(u)) {
      accounts.set(u, { username: u, courses: new Map(), lastNode: null, lastTime: '' });
      order.push(u);
    }
    return accounts.get(u);
  };

  let totalCoursesHint = new Map(); // username -> 课程总数（来自"共计 N 门"）
  let lastDoneTime = '';            // 最后一次「所有任务都已全部完成」的时间

  for (const line of lines) {
    const mTotal = line.match(RE_TOTAL);
    if (mTotal) {
      totalCoursesHint.set(mTotal[1], Number(mTotal[2]) || 0);
      continue;
    }

    const mDone = line.match(RE_DONE);
    if (mDone) { lastDoneTime = mDone[1]; continue; }

    const mSub = line.match(RE_SUBMIT);
    if (mSub) {
      const [, time, username, nodeName, nodeId, percent] = mSub;
      const a = touch(username);
      a.lastTime = time;
      // 注意：这里的 nodeName 是「视频/章节节点名」（如"结束稿"、"4.2LoRA微调实操1"），
      // 不是课程。之前误当课程塞进 courses，导致进度条卡在节点百分比上不动。
      a.lastNode = {
        nodeId,
        name: nodeName.trim(),
        percent: Math.min(100, Number(percent) || 0),
        time,
      };
      continue;
    }

    const mCur = line.match(RE_COURSE);
    if (mCur) {
      const [, time, username, courseName, courseId, percent] = mCur;
      const a = touch(username);
      a.lastTime = time;
      const key = 'c' + courseId;
      const pct = Math.min(100, Number(percent) || 0);
      const prev = a.courses.get(key);
      // 取更靠后的进度，避免早期 0% 覆盖后面的高进度
      if (!prev || pct >= prev.percent) {
        a.courses.set(key, { id: key, name: courseName.trim(), percent: pct, time });
      }
    }
  }

  const list = order.map((u) => {
    const a = accounts.get(u);
    const courses = [...a.courses.values()];
    courses.sort((x, y) => (x.time < y.time ? 1 : -1));

    const total = courses.length;
    const finished = courses.filter((c) => c.percent >= 100).length;
    // 账号整体进度 = 各课程进度均值
    const avg = total ? Math.round(courses.reduce((s, c) => s + c.percent, 0) / total) : 0;
    // 当前在刷的课程 = 最近更新且未完成的那门，否则最近的一门
    const current = courses.find((c) => c.percent < 100) || courses[0] || null;

    return {
      username: u,
      course: current ? current.name : '',
      percent: current ? current.percent : 0,
      avgPercent: avg,
      totalCourses: total,
      finishedCourses: finished,
      allDone: total > 0 && finished === total,
      lastTime: a.lastTime,
      // 正在刷的节点（不是课程），仅供展示"当前在刷哪一节"
      currentNode: a.lastNode ? a.lastNode.name : '',
      currentNodePercent: a.lastNode ? a.lastNode.percent : 0,
    };
  });

  const completed = list.filter((x) => x.allDone).length;

  // 「所有任务都已全部完成」是否发生在所有账号最后一次活动之后
  let allComplete = false;
  if (lastDoneTime) {
    const maxLast = order.reduce((m, u) => {
      const t = accounts.get(u).lastTime || '';
      return t > m ? t : m;
    }, '');
    allComplete = !maxLast || lastDoneTime >= maxLast;
  }

  return {
    accounts: list,
    overall: { completed, total: list.length },
    allComplete,
    lastDoneTime,
    running: null, // 由调用方填充
  };
}

/* ------------------------------------- 考试 / 作业 实时状态扫描 */

/**
 * 平台约定：登录接口返回 token，后续接口通过查询参数 ?token= 鉴权（不是 Cookie）。
 * 课程级 tabWork/tabExam 与实际节点不一致，必须用章节接口逐节点统计才准。
 *
 * 这里改为「后台定时扫描 + 内存快照」：服务器自己每隔几十秒把每个账号的
 * 全部课程、考试交卷状态、作业节点拉一遍存进内存，页面只读内存，所以点刷新是毫秒级，
 * 而且考试一交卷，最迟一个扫描周期就能反映出来。
 */
const CHAP_CACHE = new Map();        // base|courseId -> { at, list }  章节结构不常变
const CHAP_TTL = 30 * 60 * 1000;
const TOKEN_CACHE = new Map();       // base|username -> { at, token }
const TOKEN_TTL = 8 * 60 * 1000;

const STATUS = new Map();            // base|username -> { at, data }
const SCAN = { running: false, startedAt: 0, finishedAt: 0, tookMs: 0 };
let scanPromise = null;

/* 考试成绩是终态（frequency=1 只允许考一次），拿到就永久缓存，不用反复抓页面 */
const EXAM_RESULT_CACHE = new Map(); // base|username|nodeId|examId -> { score }

/**
 * 只读响应开头若干字节。考试页里「最终得分」就在 HTML 前 2KB，
 * 一场考卷整页 130KB+，没必要为了一行分数全下下来。
 */
function httpGetHead(url, maxBytes = 32 * 1024, timeoutMs = 15000) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (text) => { if (!settled) { settled = true; resolve(text); } };
    const req = https.get(url, { timeout: timeoutMs, rejectUnauthorized: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => {
        body += c;
        if (body.length >= maxBytes) { req.destroy(); done(body); }
      });
      res.on('end', () => done(body));
      res.on('error', () => done(body));
    });
    req.on('timeout', () => { req.destroy(); done(''); });
    req.on('error', () => done(''));
  });
}

/** 从考试页解析「最终得分：<span class="bigred">97</span> 分」 */
function parseFinalScore(html) {
  if (!html) return null;
  let m = html.match(/最终得分[^<]{0,12}<\w+[^>]*>\s*([\d.]+)/);
  if (m) return Number(m[1]);
  m = html.match(/最终得分[^0-9]{0,20}([\d.]+)/);
  return m ? Number(m[1]) : null;
}

/**
 * 考试页是唯一可信的交卷/得分来源：
 *   未开始 → 只有「开始答题」按钮，页面 ~2KB
 *   已交卷 → 页面顶部有「最终得分：N 分」，整页 100KB+
 * 平台的 exam.json 里 finish 永远是 0，只有 flag：0=未开始，>0=已作答。
 */
async function fetchExamScore(user, nodeId, examId) {
  const base = baseOf(user);
  const build = (t) => `${base}/api/exam?nodeId=${nodeId}&examId=${examId}&token=${encodeURIComponent(t)}`;
  let html = await httpGetHead(build(await loginToken(user, false)));
  if (!html) {
    html = await httpGetHead(build(await loginToken(user, true)));
  }
  return parseFinalScore(html);
}

function baseOf(u) { return normalizeBaseUrl(u.base_url); }
function keyOf(u) { return baseOf(u) + '|' + String(u.username || '').trim(); }

function emptySummary() {
  return {
    exams: 0, examsDone: 0, examsPending: 0, pendingTopics: 0,
    works: 0, worksDone: 0, worksPending: 0, worksUnknown: 0,
    courseCount: 0, courseDone: 0, ended: 0,
  };
}

function httpGetText(url, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout: timeoutMs, rejectUnauthorized: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { if (body.length < 4 * 1024 * 1024) body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('请求超时')); });
    req.on('error', reject);
  });
}

function parseJsonBody(r, what) {
  try { return JSON.parse(r.body); } catch (e) {
    throw new Error(what + ' 返回的不是合法 JSON（HTTP ' + r.status + '）');
  }
}

async function loginToken(user, force) {
  const key = keyOf(user);
  const hit = TOKEN_CACHE.get(key);
  if (!force && hit && Date.now() - hit.at < TOKEN_TTL) return hit.token;

  const base = baseOf(user);
  if (!base) throw new Error('网站地址为空');
  const url = `${base}/api/login.json?schoolId=${Number(user.school_id) || 0}`
    + `&username=${encodeURIComponent(user.username)}`
    + `&password=${encodeURIComponent(user.password)}&isAllCookie=1`;
  const lj = parseJsonBody(await httpGetText(url), '登录接口');
  if (lj._code !== 0) throw new Error(lj.msg || '登录失败');
  const token = lj.result && lj.result.data && lj.result.data.token;
  if (!token) throw new Error('登录接口未返回 token');
  TOKEN_CACHE.set(key, { at: Date.now(), token });
  return token;
}

/** 调平台接口：token 失效（登录超时）时自动重登一次 */
async function callApi(user, relPath) {
  const base = baseOf(user);
  for (let attempt = 0; ; attempt++) {
    const token = await loginToken(user, attempt > 0);
    const sep = relPath.includes('?') ? '&' : '?';
    const j = parseJsonBody(
      await httpGetText(`${base}/api/${relPath}${sep}token=${encodeURIComponent(token)}`), relPath);
    if (j._code === 0) return j;
    const msg = String(j.msg || '');
    if (attempt === 0 && /登录超时|重新登录|未登录|token/i.test(msg)) continue;
    throw new Error(msg || ('接口异常 _code=' + j._code));
  }
}

async function fetchChapters(user, courseId) {
  const key = baseOf(user) + '|' + courseId;
  const hit = CHAP_CACHE.get(key);
  if (hit && Date.now() - hit.at < CHAP_TTL) return hit.list;
  const j = await callApi(user, `course/chapter.json?courseId=${courseId}`);
  const list = (j.result && (j.result.list || j.result.data)) || [];
  CHAP_CACHE.set(key, { at: Date.now(), list });
  return list;
}

/** 作业提交状态：node/work.json 的 finish 永远为 0，真实状态看 flag（0/1=未完成，2/3=已提交） */
const WORK_DONE_KEYS = ['finish', 'isFinish', 'isSubmit', 'submitState', 'submitted', 'sub'];
function workDone(item) {
  const flag = Number(item && item.flag);
  if (!Number.isNaN(flag) && flag > 0) return flag >= 2;
  for (const k of WORK_DONE_KEYS) {
    const v = item[k];
    if (v === undefined || v === null) continue;
    if (v === true) return true;
    if (v === false) return false;
    const n = Number(v);
    if (!Number.isNaN(n)) return n > 0;
  }
  return null;
}

/* 作业得分：已提交作业的作答记录变化不频繁，缓存 10 分钟，答完题后主动清空 */
const WORK_SCORE_CACHE = new Map(); // base|username|nodeId|workId -> { at, data }
const WORK_SCORE_TTL = 10 * 60 * 1000;

async function fetchWorkScore(user, nodeId, workId) {
  const key = keyOf(user) + '|' + nodeId + '|' + workId;
  const hit = WORK_SCORE_CACHE.get(key);
  if (hit && Date.now() - hit.at < WORK_SCORE_TTL) return hit.data;

  let data = null;
  try {
    const token = await loginToken(user, false);
    const url = `${baseOf(user)}/api/work?nodeId=${nodeId}&workId=${workId}&token=${encodeURIComponent(token)}`;
    const r = await httpGetText(url);
    if (r.status === 200) {
      const info = answerer.parseWorkAttempts(r.body);
      const scores = info.rows.filter((x) => x.score != null).map((x) => x.score);
      data = {
        attempts: info.rows.map((x) => ({ attempt: x.attempt, score: x.score, unsubmitted: x.unsubmitted })),
        attemptsUsed: info.rows.length,
        bestScore: scores.length ? Math.max(...scores) : null,
        totalScore: info.total,
        hasUnsubmitted: info.rows.some((x) => x.unsubmitted && x.recordId != null),
      };
    }
  } catch (e) { data = null; }
  if (data) WORK_SCORE_CACHE.set(key, { at: Date.now(), data });
  return data;
}

/** 扫描一个账号：所有课程 + 每门课的考试交卷状态 + 作业节点 */
async function fetchAccountStatus(user) {
  const out = {
    username: String(user.username || ''),
    base_url: baseOf(user),
    ok: true,
    error: null,
    scannedAt: new Date().toISOString(),
    courses: [],
    summary: emptySummary(),
  };

  const cj = await callApi(user, 'course.json');
  const list = (cj.result && (cj.result.list || cj.result.data)) || [];

  for (const c of list) {
    const course = {
      id: 'c' + c.id,
      name: String(c.name || '').trim(),
      percent: Math.round((Number(c.progress) || 0) * 100),
      startDate: String(c.startDate || ''),
      endDate: String(c.endDate || ''),
      exams: [],
      works: [],
      chapterError: null,
    };

    let chapters = [];
    try {
      chapters = await fetchChapters(user, c.id);
    } catch (e) {
      course.chapterError = e.message;
    }

    const examNodes = [];
    const workNodes = [];
    for (const ch of chapters) {
      for (const n of (ch.nodeList || [])) {
        if (n.tabExam) examNodes.push(n);
        if (n.tabWork) workNodes.push(n);
      }
    }

    // 逐个考试节点查详情：题数 / 总分 / 限时 / 截止 / 是否已交卷
    for (const n of examNodes) {
      try {
        const ej = await callApi(user, `node/exam.json?nodeId=${n.id}`);
        const items = (ej.result && ej.result.list) || [];
        if (!items.length) {
          course.exams.push({ nodeId: n.id, title: String(n.name || ''), missing: true, finished: null });
        }
        for (const x of items) {
          const cacheKey = keyOf(user) + '|' + n.id + '|' + x.id;
          const cached = EXAM_RESULT_CACHE.get(cacheKey);

          let finished = Number(x.finish) > 0;
          let gotScore = (x.scoreSelf != null && x.scoreSelf !== '') ? Number(x.scoreSelf) : null;
          const started = Number(x.flag) > 0;

          // finish 字段在这个平台上不写，真正的交卷状态只能看 flag + 考试页里的最终得分
          if (!finished && started) {
            if (cached) {
              finished = true;
              gotScore = cached.score;
            } else {
              try {
                const score = await fetchExamScore(user, n.id, x.id);
                if (score != null) {
                  finished = true;
                  gotScore = score;
                  EXAM_RESULT_CACHE.set(cacheKey, { score });
                }
              } catch (e) {
                // 取不到就先标「已作答」，下一轮再试
                if (cached) { finished = true; gotScore = cached.score; }
              }
            }
          }

          course.exams.push({
            examId: x.id,
            nodeId: n.id,
            courseId: Number(c.id) || 0,
            nodeName: String(n.name || ''),
            title: String(x.title || n.name || ''),
            topicNumber: Number(x.topicNumber) || 0,
            score: Number(x.score) || 0,
            limitedTime: Number(x.limitedTime) || 0,
            startTime: String(x.startTime || ''),
            endTime: String(x.endTime || ''),
            frequency: Number(x.frequency) || 0,
            started,
            finished,
            gotScore,
          });
        }
      } catch (e) {
        // 老课程平台会直接回「课程已经结束」，这不是错误，单独标出来不参与统计
        const ended = /课程已经结束|课程已结束/.test(e.message);
        course.exams.push({ nodeId: n.id, title: String(n.name || ''), error: ended ? null : e.message, ended, finished: null });
      }
    }

    // 作业节点：每个作业单独一条，带上 workId 等信息供面板直接点开答题页
    for (const n of workNodes) {
      try {
        const wj = await callApi(user, `node/work.json?nodeId=${n.id}`);
        const raw = (wj.result && (wj.result.list || wj.result.data || wj.result)) || null;
        const items = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' ? [raw] : []);
        if (!items.length) {
          course.works.push({ nodeId: n.id, nodeName: String(n.name || ''), title: String(n.name || ''), finished: null, error: null });
        }
        for (const one of items) {
          if (!one || typeof one !== 'object') continue;
          const flag = Number(one.flag) || 0;
          const frequency = Number(one.frequency) || 0;
          const item = {
            nodeId: n.id,
            nodeName: String(n.name || ''),
            workId: Number(one.id) || null,
            title: String(one.title || n.name || '作业'),
            topicNumber: Number(one.topicNumber) || 0,
            frequency,
            start: Number(one.start) || 0,
            flag,
            endTime: String(one.endTime || ''),
            finished: workDone(one),
            error: null,
          };
          // 已提交的作业顺带读出每次得分，非满分且还有机会时面板给「AI重答」
          if (flag >= 2 && item.workId) {
            const sc = await fetchWorkScore(user, n.id, item.workId);
            if (sc) {
              item.attempts = sc.attempts;
              item.attemptsUsed = sc.attemptsUsed;
              item.bestScore = sc.bestScore;
              item.totalScore = sc.totalScore;
              const full = sc.totalScore != null && sc.bestScore != null && sc.bestScore >= sc.totalScore;
              item.fullScore = full;
              item.canRetry = !full && sc.bestScore != null
                && (sc.hasUnsubmitted || !frequency || sc.attemptsUsed < frequency);
            }
          }
          course.works.push(item);
        }
      } catch (e) {
        course.works.push({
          nodeId: n.id,
          nodeName: String(n.name || ''),
          title: String(n.name || ''),
          finished: null,
          error: e.message,
          ended: /课程已经结束|课程已结束/.test(e.message),
        });
      }
    }

    out.courses.push(course);
  }

  const s = out.summary;
  s.courseCount = out.courses.length;
  for (const c of out.courses) {
    if (c.percent >= 100) s.courseDone++;
    for (const e of c.exams) {
      if (e.ended) { s.ended++; continue; }
      if (e.missing || e.error) continue;   // 拿不到详情的不计入统计
      s.exams++;
      if (e.finished) s.examsDone++;
      else { s.examsPending++; s.pendingTopics += e.topicNumber || 0; }
    }
    for (const w of c.works) {
      if (w.ended) { s.ended++; continue; }
      s.works++;
      if (w.finished === true) s.worksDone++;
      else if (w.finished === false) s.worksPending++;
      else s.worksUnknown++;
    }
  }
  return out;
}

/** 全量扫描所有账号（最多 3 个并发），结果写进内存 STATUS */
async function scanAll() {
  if (scanPromise) return scanPromise;

  const cfg = readJson(CONFIG_PATH, null) || { users: [] };
  const users = (cfg.users || []).filter((u) => u && String(u.username || '').trim());

  // 配置里删掉的账号，内存里也清掉
  const alive = new Set(users.map(keyOf));
  for (const k of [...STATUS.keys()]) if (!alive.has(k)) STATUS.delete(k);
  if (!users.length) { SCAN.running = false; return []; }

  const t0 = Date.now();
  SCAN.running = true;
  SCAN.startedAt = t0;

  scanPromise = (async () => {
    const queue = users.slice();
    const results = [];
    const worker = async () => {
      while (queue.length) {
        const u = queue.shift();
        let data;
        try {
          data = await fetchAccountStatus(u);
        } catch (e) {
          data = {
            username: String(u.username || ''),
            base_url: baseOf(u),
            ok: false,
            error: e.message,
            scannedAt: new Date().toISOString(),
            courses: [],
            summary: emptySummary(),
          };
        }
        STATUS.set(keyOf(u), { at: Date.now(), data });
        results.push(data);
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, users.length) }, () => worker()));
    SCAN.running = false;
    SCAN.finishedAt = Date.now();
    SCAN.tookMs = SCAN.finishedAt - t0;
    scanPromise = null;
    return results;
  })();

  return scanPromise;
}

/** 给前端的快照：只读内存，毫秒级返回 */
function statusPayload() {
  const cfg = readJson(CONFIG_PATH, null) || { users: [] };
  const users = (cfg.users || []).filter((u) => u && String(u.username || '').trim());

  const accounts = users.map((u) => {
    const hit = STATUS.get(keyOf(u));
    if (hit) return hit.data;
    return {
      username: String(u.username || ''),
      base_url: baseOf(u),
      ok: false,
      pending: true,
      error: null,
      scannedAt: null,
      courses: [],
      summary: emptySummary(),
    };
  });

  return {
    accounts,
    scanning: SCAN.running,
    startedAt: SCAN.startedAt ? new Date(SCAN.startedAt).toISOString() : null,
    scannedAt: SCAN.finishedAt ? new Date(SCAN.finishedAt).toISOString() : null,
    tookMs: SCAN.tookMs || 0,
    serverNow: Date.now(),
  };
}

/** 刷课运行中或还有未交考试/作业时 45 秒扫一次；都结束才降到 5 分钟一次 */
function nextScanGap(moocRunning) {
  if (moocRunning) return 45 * 1000;
  const list = [...STATUS.values()].map((x) => x.data);
  if (!list.length) return 30 * 1000;
  const need = list.some((d) => !d.ok
    || (d.summary && (d.summary.examsPending > 0 || d.summary.worksPending > 0)));
  return need ? 45 * 1000 : 5 * 60 * 1000;
}

async function scanLoop() {
  try { await scanAll(); } catch (e) { /* 单次失败不影响下一轮 */ }
  const mooc = await moocStatus();
  setTimeout(scanLoop, nextScanGap(mooc.running));
}



async function handleApi(req, res, url) {
  const p = url.pathname;

  if (req.method === 'GET' && p === '/api/state') {
    const cfgRaw = readJson(CONFIG_PATH, null);
    const cfg = cfgRaw && Array.isArray(cfgRaw.users)
      ? Object.assign({}, cfgRaw, {
        users: cfgRaw.users.map((u) => Object.assign({}, u, { base_url: normalizeBaseUrl(u.base_url) })),
      })
      : cfgRaw;
    const sitesRaw = readJson(SITES_PATH, []);
    const sites = Array.isArray(sitesRaw)
      ? sitesRaw.map((s) => Object.assign({}, s, { url: normalizeBaseUrl(s.url) }))
      : [];
    const pendingRaw = readJson(PENDING_PATH, []);
    const pending = Array.isArray(pendingRaw)
      ? pendingRaw.map((a) => Object.assign({}, a, { base_url: normalizeBaseUrl(a.base_url) }))
      : [];
    const status = await moocStatus();
    return send(res, 200, {
      config: cfg,
      sites,
      pending,
      mooc: status,
      configPath: CONFIG_PATH,
      configExists: fs.existsSync(CONFIG_PATH),
    });
  }

  if (req.method === 'GET' && p === '/api/progress') {
    const data = parseProgress();
    const status = await moocStatus();
    data.running = status.running;
    data.pid = status.pid;
    data.updatedAt = new Date().toISOString();
    return send(res, 200, data);
  }

  // 实时考试/作业状态：只读内存快照，毫秒级返回
  if (req.method === 'GET' && p === '/api/status') {
    const cfg = readJson(CONFIG_PATH, null) || { users: [] };
    const users = (cfg.users || []).filter((u) => u && String(u.username || '').trim());
    if (users.length && !STATUS.size && !SCAN.running) scanAll();  // 首次自动开扫，不等结果
    return send(res, 200, statusPayload());
  }

  // 页面上的「立即刷新」：马上重扫一遍（已有扫描在跑时复用同一次，不叠加请求）
  if (req.method === 'POST' && p === '/api/status/scan') {
    try { await scanAll(); } catch (e) { /* 每个账号的失败原因会写在 accounts[].error 里 */ }
    return send(res, 200, statusPayload());
  }

  // 兼容旧页面
  if (req.method === 'GET' && p === '/api/courses') {
    try {
      await scanAll();
      return send(res, 200, { accounts: statusPayload().accounts, updatedAt: new Date().toISOString() });
    } catch (e) {
      return send(res, 500, { error: e.message, accounts: [] });
    }
  }

  // 跳转到平台的真实考试页面：实时登录拿新 token，避免缓存里的 token 过期
  if (req.method === 'GET' && p === '/api/exam/open') {
    const username = (url.searchParams.get('username') || '').trim();
    const baseQ = (url.searchParams.get('base') || '').trim().replace(/\/+$/, '');
    const nodeId = Number(url.searchParams.get('nodeId')) || 0;
    const examId = Number(url.searchParams.get('examId')) || 0;
    if (!username || !nodeId) return send(res, 400, { error: '缺少 username 或 nodeId' });

    const cfg = readJson(CONFIG_PATH, null) || { users: [] };
    const users = cfg.users || [];
    const u = users.find((x) => x.username === username
        && String(x.base_url || '').replace(/\/+$/, '') === baseQ)
      || users.find((x) => x.username === username);
    if (!u) return send(res, 404, { error: '找不到账号 ' + username });

    try {
      const base = String(u.base_url || '').replace(/\/+$/, '');
      const sid = Number(u.school_id) || 0;
      const lj = parseJsonBody(await httpGetText(
        `${base}/api/login.json?schoolId=${sid}`
        + `&username=${encodeURIComponent(u.username)}`
        + `&password=${encodeURIComponent(u.password)}&isAllCookie=1`
      ), '登录接口');
      if (lj._code !== 0) return send(res, 502, { error: '登录失败：' + (lj.msg || '未知错误') });

      const token = lj.result.data.token;
      const target = `${base}/api/exam?nodeId=${nodeId}`
        + (examId ? `&examId=${examId}` : '')
        + `&token=${encodeURIComponent(token)}`;
      res.writeHead(302, { Location: target });
      return res.end();
    } catch (e) {
      return send(res, 500, { error: e.message });
    }
  }

  // 跳转到平台的作业答题页：先调 work/start 拿到带 token 的地址
  if (req.method === 'GET' && p === '/api/work/open') {
    const username = (url.searchParams.get('username') || '').trim();
    const baseQ = (url.searchParams.get('base') || '').trim().replace(/\/+$/, '');
    const nodeId = Number(url.searchParams.get('nodeId')) || 0;
    const workId = Number(url.searchParams.get('workId')) || 0;
    if (!username || !nodeId) return send(res, 400, { error: '缺少 username 或 nodeId' });

    const cfg = readJson(CONFIG_PATH, null) || { users: [] };
    const users = cfg.users || [];
    const u = users.find((x) => x.username === username
        && String(x.base_url || '').replace(/\/+$/, '') === baseQ)
      || users.find((x) => x.username === username);
    if (!u) return send(res, 404, { error: '找不到账号 ' + username });

    try {
      await loginToken(u, true);
      const base = baseOf(u);

      // 已开始的作业直接打开续答页：再调 work/start 会被拒绝（纯文本）或新开一次作答
      let one = null;
      try {
        const wj = await callApi(u, `node/work.json?nodeId=${nodeId}`);
        const raw = (wj.result && (wj.result.list || wj.result.data || wj.result)) || null;
        const items = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' ? [raw] : []);
        one = items.find((x) => x && (workId ? Number(x.id) === workId : true)) || null;
      } catch (e) { /* 列表取不到时退回 work/start */ }

      let target = '';
      if (one && Number(one.flag) >= 1 && one.url) {
        target = String(one.url);
      } else {
        try {
          const sj = await callApi(u, `work/start?nodeId=${nodeId}${workId ? `&workId=${workId}` : ''}`);
          if (sj && sj.status === true && sj.result && sj.result.url) target = String(sj.result.url);
          else if (one && one.url) target = String(one.url);
        } catch (e) {
          if (one && one.url) target = String(one.url);
          else throw e;
        }
      }
      if (!target) return send(res, 502, '打开作业失败：平台未返回答题地址', 'text');
      if (!/^https?:/i.test(target)) target = base + (target.startsWith('/') ? '' : '/') + target;
      const fresh = await loginToken(u, false);
      if (/[?&]token=/.test(target)) {
        target = target.replace(/([?&])token=[^&]*/i, '$1token=' + encodeURIComponent(fresh));
      } else {
        target += (target.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(fresh);
      }
      res.writeHead(302, { Location: target });
      return res.end();
    } catch (e) {
      return send(res, 502, '打开作业失败：' + e.message, 'text');
    }
  }

  /* ---------------- 自动作答（批量只做作业，考试由考试条目单独触发） ---------------- */
  if (req.method === 'GET' && p === '/api/answer/state') {
    return send(res, 200, answerer.snapshot());
  }

  if (req.method === 'POST' && p === '/api/answer/start') {
    try { return send(res, 200, answerer.startBatch()); }
    catch (e) { return send(res, 400, { error: e.message }); }
  }

  if (req.method === 'POST' && p === '/api/answer/stop') {
    return send(res, 200, answerer.stopBatch());
  }

  // 单独对一份作业 AI 作答/重答（只处理作业，考试接口一律不碰）
  if (req.method === 'POST' && p === '/api/answer/work') {
    let body = '';
    for await (const chunk of req) body += chunk;
    let payload;
    try {
      payload = JSON.parse(body || '{}');
    } catch (e) {
      return send(res, 400, { error: 'JSON 解析失败：' + e.message });
    }
    try {
      return send(res, 200, answerer.startSingleWork(payload));
    } catch (e) {
      return send(res, 400, { error: e.message });
    }
  }

  // 单独让 AI 作答/续答一场考试（必须带 confirm=true：会消耗作答机会并自动交卷）
  if (req.method === 'POST' && p === '/api/answer/exam') {
    let body = '';
    for await (const chunk of req) body += chunk;
    let payload;
    try {
      payload = JSON.parse(body || '{}');
    } catch (e) {
      return send(res, 400, { error: 'JSON 解析失败：' + e.message });
    }
    try {
      return send(res, 200, answerer.startSingleExam(payload));
    } catch (e) {
      return send(res, 400, { error: e.message });
    }
  }

  if (req.method === 'GET' && p === '/api/ai/settings') {
    return send(res, 200, answerer.publicSettings());
  }

  if (req.method === 'POST' && p === '/api/ai/settings') {
    let body = '';
    for await (const chunk of req) body += chunk;
    let payload;
    try {
      payload = JSON.parse(body || '{}');
    } catch (e) {
      return send(res, 400, { error: 'JSON 解析失败：' + e.message });
    }
    try {
      return send(res, 200, { ok: true, settings: answerer.saveSettings(payload) });
    } catch (e) {
      return send(res, 400, { error: e.message });
    }
  }

  if (req.method === 'POST' && p === '/api/ai/test') {
    try {
      return send(res, 200, await answerer.testAIConnection());
    } catch (e) {
      return send(res, 200, { ok: false, error: e.message });
    }
  }

  if (req.method === 'POST' && p === '/api/config') {
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 5 * 1024 * 1024) return send(res, 413, { error: '请求体过大' });
    }
    let payload;
    try {
      payload = JSON.parse(body);
    } catch (e) {
      return send(res, 400, { error: 'JSON 解析失败：' + e.message });
    }

    const errors = validateConfig(payload);
    if (errors.length) return send(res, 400, { error: '校验未通过', errors });

    const clean = normalizeConfig(payload);

    // 写入前先备份，最多保留 10 份
    if (fs.existsSync(CONFIG_PATH)) {
      const bakDir = path.join(ROOT, 'config_backup');
      fs.mkdirSync(bakDir, { recursive: true });
      const bak = path.join(bakDir, `config-${timestamp()}.json`);
      try {
        fs.copyFileSync(CONFIG_PATH, bak);
        const olds = fs.readdirSync(bakDir)
          .filter((f) => f.startsWith('config-') && f.endsWith('.json'))
          .sort()
          .reverse()
          .slice(10);
        for (const o of olds) {
          try { fs.unlinkSync(path.join(bakDir, o)); } catch (_) {}
        }
      } catch (e) {
        return send(res, 500, { error: '备份失败，已中止写入：' + e.message });
      }
    }

    try {
      writeJsonAtomic(CONFIG_PATH, clean);
    } catch (e) {
      return send(res, 500, { error: '写入 config.json 失败：' + e.message });
    }
    return send(res, 200, { ok: true, users: clean.users.length, config: clean });
  }

  if (req.method === 'POST' && p === '/api/sites') {
    let body = '';
    for await (const chunk of req) body += chunk;
    let payload;
    try {
      payload = JSON.parse(body);
    } catch (e) {
      return send(res, 400, { error: 'JSON 解析失败：' + e.message });
    }
    if (!Array.isArray(payload.sites)) return send(res, 400, { error: 'sites 必须是数组' });

    const seen = new Set();
    const clean = [];
    for (const s of payload.sites) {
      const name = String(s.name ?? '').trim();
      const url = normalizeBaseUrl(s.url);
      if (!name || !url) continue;
      if (!/^https?:\/\/[^\s/]+/.test(url)) continue;
      if (seen.has(name)) continue;
      seen.add(name);
      clean.push({ name, url, school_id: Math.max(0, Number(s.school_id) || 0) });
    }
    try {
      writeJsonAtomic(SITES_PATH, clean);
    } catch (e) {
      return send(res, 500, { error: '写入 sites.json 失败：' + e.message });
    }
    return send(res, 200, { ok: true, sites: clean });
  }

  if (req.method === 'POST' && p === '/api/mooc/probe') {
    let body = '';
    for await (const chunk of req) body += chunk;
    let users = [];
    try {
      const payload = JSON.parse(body || '{}');
      users = Array.isArray(payload.users) ? payload.users : [];
    } catch (e) {
      return send(res, 400, { error: 'JSON 解析失败：' + e.message });
    }
    if (!users.length) return send(res, 200, { results: [] });

    const results = [];
    // 并发预检，最多同时 5 个
    const queue = users.slice();
    const workers = Array.from({ length: Math.min(5, queue.length) }, async () => {
      while (queue.length) {
        const u = queue.shift();
        const r = await probeAccount(u);
        results.push({ username: u.username, base_url: normalizeBaseUrl(u.base_url), ok: r.ok, reason: r.reason });
      }
    });
    await Promise.all(workers);
    return send(res, 200, { results });
  }

  if (req.method === 'POST' && p === '/api/mooc/start') {
    return send(res, 200, await startMoocProcess());
  }

  if (req.method === 'POST' && p === '/api/mooc/restart') {
    // 配置变更后必须重启才会重新读取 config.json
    await stopMoocProcess();
    return send(res, 200, await startMoocProcess());
  }

  if (req.method === 'POST' && p === '/api/pending') {
    let body = '';
    for await (const chunk of req) body += chunk;
    let payload;
    try {
      payload = JSON.parse(body || '{}');
    } catch (e) {
      return send(res, 400, { error: 'JSON 解析失败：' + e.message });
    }
    const src = Array.isArray(payload.accounts) ? payload.accounts : [];
    const clean = [];
    const seen = new Set();
    for (const a of src) {
      const username = String(a.username ?? '').trim();
      const base_url = normalizeBaseUrl(a.base_url);
      // 同一学号在不同网站是不同账号，去重必须带上网站
      const key = base_url + '\n' + username;
      if (!username || seen.has(key)) continue;
      seen.add(key);
      clean.push({
        base_url,
        school_id: Math.max(0, Number(a.school_id) || 0),
        username,
        password: String(a.password ?? ''),
        reason: String(a.reason ?? '').slice(0, 120),
      });
    }
    try {
      writeJsonAtomic(PENDING_PATH, clean);
    } catch (e) {
      return send(res, 500, { error: '写入 pending.json 失败：' + e.message });
    }
    return send(res, 200, { ok: true, accounts: clean });
  }

  if (req.method === 'POST' && p === '/api/mooc/stop') {
    await stopMoocProcess();
    const after = await moocStatus();
    return send(res, 200, { ok: !after.running, running: after.running });
  }

  if (req.method === 'GET' && p === '/api/log') {
    let text = '';
    try {
      const stat = fs.statSync(LOG_PATH);
      const fd = fs.openSync(LOG_PATH, 'r');
      const len = Math.min(stat.size, 64 * 1024);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, stat.size - len);
      fs.closeSync(fd);
      text = buf.toString('utf8');
    } catch (e) {
      text = '（暂无日志：' + e.message + '）';
    }
    return send(res, 200, text, 'text');
  }

  return send(res, 404, { error: '未知接口：' + p });
}

/* ------------------------------------------------------------ 自动答题引擎 */

answerer.init({
  configPath: CONFIG_PATH,
  baseOf,
  loginToken,
  callApi,
  httpGetText,
  onBatchDone: () => {
    WORK_SCORE_CACHE.clear();
    scanAll().catch(() => {});
  },
});

/* ------------------------------------------------------------ 启动 */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);

    // 静态文件
    const rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
    const file = path.join(__dirname, 'public', rel);
    if (!file.startsWith(path.join(__dirname, 'public')) || !fs.existsSync(file)) {
      return send(res, 404, '404 Not Found', 'text');
    }
    const ext = path.extname(file);
    const mime = {
      '.html': 'text/html; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.js': 'application/javascript; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.svg': 'image/svg+xml',
    }[ext] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    send(res, 500, { error: e.message });
  }
});

server.listen(PORT, HOST, () => {
  console.log('刷课配置管理器已启动');
  console.log('  配置文件: ' + CONFIG_PATH);
  console.log('  访问地址: http://' + HOST + ':' + PORT + '/');
  console.log('按 Ctrl+C 退出');
  // 启动后先把考试/作业状态扫一遍，页面打开即有数据；之后由 scanLoop 定时续扫
  setTimeout(scanLoop, 2500);
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error('端口 ' + PORT + ' 已被占用，可能助手已在运行，请直接访问 http://' + HOST + ':' + PORT + '/');
  } else {
    console.error('启动失败：' + e.message);
  }
  process.exit(1);
});
