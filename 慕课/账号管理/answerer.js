/*
 * 星瀚/华唐平台作业自动作答引擎（零依赖）
 * 流程：登录 → 扫描待交作业/未完成考试 → 开始作答 → 逐题作答并保存(finish=0)
 *      → 作业全部保存且平台确认 complete 后提交(finish=1)；考试最后一题 finish=1 交卷
 *      → 下一个作业/考试/账号
 * 批量同时处理作业和未完成的期末考试；考试也用开始前确认（面板点开始时弹窗）。
 * 考试优先复用同平台已有满分答卷，无满分参考时由 AI 作答；答完自动交卷。
 * 任何输出都不包含密码、平台 token 或 AI Key。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');

/* ------------------------------------------------------------ 基础工具 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readJsonFile(file, fallback) {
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

function hostOf(url) {
  try { return new URL(url).hostname; } catch (e) { return String(url || ''); }
}

function parseDateLoose(s) {
  const t = Date.parse(String(s || '').replace(/-/g, '/'));
  return Number.isNaN(t) ? null : t;
}

function truthy(v) {
  if (v === true) return true;
  if (v === false || v == null) return false;
  const n = Number(v);
  return Number.isFinite(n) ? n > 0 : !!v;
}

/* ------------------------------------------------------------ 运行状态 */

const BATCH = {
  running: false,
  stopRequested: false,
  startedAt: null,
  finishedAt: null,
  current: null,
  counts: { users: 0, usersDone: 0, worksTotal: 0, worksDone: 0, worksFailed: 0 },
  items: [],
  log: [],
  lastError: null,
  mode: 'work',
};

let DEPS = null;
let SETTINGS_PATH = null;
let settingsCache = null;
let batchPromise = null;

/* ------------------------------------------------------------ AI 设置 */

function defaultSettings() {
  return { endpoint: '', apiKey: '', model: '', temperature: 0 };
}

function normalizeTemperature(v) {
  if (v === '' || v == null) return 0;
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.min(2, Math.max(0, Math.round(n * 100) / 100));
}

function loadSettings() {
  if (!settingsCache) {
    settingsCache = Object.assign(defaultSettings(), readJsonFile(SETTINGS_PATH, {}));
    settingsCache.temperature = normalizeTemperature(settingsCache.temperature);
  }
  return settingsCache;
}

function aiReady() {
  const s = loadSettings();
  return !!(s.endpoint && s.apiKey && s.model);
}

function maskKey(key) {
  const k = String(key || '');
  if (!k) return '';
  if (k.length <= 8) return '****';
  return k.slice(0, 3) + '****' + k.slice(-4);
}

function publicSettings() {
  const s = loadSettings();
  return {
    endpoint: s.endpoint,
    model: s.model,
    temperature: normalizeTemperature(s.temperature),
    hasKey: !!s.apiKey,
    keyMasked: maskKey(s.apiKey),
    ready: aiReady(),
  };
}

function saveSettings(payload) {
  const cur = loadSettings();
  const endpoint = payload.endpoint !== undefined
    ? String(payload.endpoint || '').trim()
    : cur.endpoint;
  const model = payload.model !== undefined
    ? String(payload.model || '').trim()
    : cur.model;
  const suppliedKey = payload.apiKey !== undefined ? String(payload.apiKey || '').trim() : '';
  const apiKey = suppliedKey || cur.apiKey;
  const temperature = payload.temperature !== undefined
    ? normalizeTemperature(payload.temperature)
    : normalizeTemperature(cur.temperature);

  if (!endpoint) throw new Error('接口地址不能为空');
  if (!/^https?:\/\/[^\s]+$/i.test(endpoint)) throw new Error('接口地址需以 http:// 或 https:// 开头');
  if (!model) throw new Error('模型不能为空');
  if (!apiKey) throw new Error('API Key 不能为空（之前也没保存过）');

  const next = { endpoint, apiKey, model, temperature };
  writeJsonAtomic(SETTINGS_PATH, next);
  settingsCache = next;
  return publicSettings();
}

function sanitize(text) {
  let t = String(text == null ? '' : text);
  const key = loadSettings().apiKey;
  if (key) t = t.split(key).join('***');
  t = t.replace(/([?&](?:token|password)=)[^&\s"'<>]+/gi, '$1***');
  return t;
}

function logLine(text) {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const stamp = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  BATCH.log.push(stamp + ' ' + sanitize(text));
  if (BATCH.log.length > 200) BATCH.log.splice(0, BATCH.log.length - 200);
}

function userLabel(user) {
  return String(user.username || '') + '@' + hostOf(DEPS.baseOf(user));
}

/* ------------------------------------------------------------ AI 协议 */

const AI_SYSTEM_PROMPT = '你是一个严谨的答题助手。请独立作答，严格按要求只输出 JSON，不要输出任何解释、分析或 Markdown。';

function isAnthropicEndpoint(endpoint) {
  return /\/apps\/anthropic(?:\/|$)|\/anthropic(?:\/|$)/i.test(endpoint || '');
}

function anthropicMessagesUrl(endpoint) {
  const base = String(endpoint || '').replace(/\/+$/, '');
  if (/\/v1\/messages$/i.test(base)) return base;
  if (/\/v1$/i.test(base)) return base + '/messages';
  return base + '/v1/messages';
}

function openAIUrl(endpoint) {
  const base = String(endpoint || '').replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(base)) return base;
  if (/\/v1$/i.test(base)) return base + '/chat/completions';
  return base;
}

function buildAIRequest(prompt, maxTokens) {
  const s = loadSettings();
  const anthropic = isAnthropicEndpoint(s.endpoint);
  if (anthropic) {
    return {
      anthropic,
      url: anthropicMessagesUrl(s.endpoint),
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + s.apiKey,
        'x-api-key': s.apiKey,
        'anthropic-version': '2023-06-01',
      },
      data: {
        model: s.model,
        system: AI_SYSTEM_PROMPT,
        messages: [{ role: 'user', content: prompt }],
        max_tokens: maxTokens,
        temperature: normalizeTemperature(s.temperature),
        stream: false,
      },
    };
  }
  return {
    anthropic,
    url: openAIUrl(s.endpoint),
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + s.apiKey,
    },
    data: {
      model: s.model,
      messages: [
        { role: 'system', content: AI_SYSTEM_PROMPT },
        { role: 'user', content: prompt },
      ],
      max_tokens: maxTokens,
      temperature: normalizeTemperature(s.temperature),
      stream: false,
    },
  };
}

function parseAIResponse(json, anthropic) {
  if (anthropic) {
    const blocks = Array.isArray(json && json.content) ? json.content : [];
    return {
      content: blocks.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('').trim(),
      finishReason: (json && json.stop_reason) || 'none',
    };
  }
  const choice = json && json.choices && json.choices[0];
  const msg = choice && choice.message;
  let content = '';
  if (msg) {
    if (typeof msg.content === 'string') content = msg.content;
    else if (Array.isArray(msg.content)) content = msg.content.map((x) => (x && x.text) || '').join('');
  }
  return { content: String(content || '').trim(), finishReason: (choice && choice.finish_reason) || 'none' };
}

function postJson(url, payload, headers, timeoutMs) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { reject(new Error('接口地址不合法')); return; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      reject(new Error('接口地址只支持 http/https'));
      return;
    }
    const mod = u.protocol === 'http:' ? http : https;
    const data = JSON.stringify(payload);
    const req = mod.request({
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || undefined,
      path: u.pathname + u.search,
      method: 'POST',
      headers: Object.assign({
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
      }, headers),
      timeout: timeoutMs,
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { if (body.length < 2 * 1024 * 1024) body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('timeout', () => req.destroy(new Error('AI 接口请求超时')));
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

function apiErrorSnippet(body) {
  try {
    const j = JSON.parse(body);
    const m = (j && j.error && (j.error.message || j.error.type)) || j.message || '';
    if (m) return String(m).slice(0, 240);
  } catch (e) { /* not json */ }
  return String(body || '').replace(/\s+/g, ' ').slice(0, 240);
}

async function callAIOnce(prompt, maxTokens) {
  const req = buildAIRequest(prompt, maxTokens);
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    let r;
    try {
      r = await postJson(req.url, req.data, req.headers, 120000);
    } catch (e) {
      lastErr = new Error('AI 网络错误：' + sanitize(e.message));
      if (attempt === 0) { await sleep(1200); continue; }
      throw lastErr;
    }
    if (r.status < 200 || r.status >= 300) {
      const retryable = r.status === 429 || r.status >= 500;
      lastErr = new Error('AI 接口 HTTP ' + r.status + '：' + sanitize(apiErrorSnippet(r.body)));
      if (retryable && attempt === 0) { await sleep(1500); continue; }
      throw lastErr;
    }
    let json;
    try { json = JSON.parse(r.body); } catch (e) {
      throw new Error('AI 返回的不是 JSON：' + sanitize(apiErrorSnippet(r.body)));
    }
    if (json.error) throw new Error('AI 接口错误：' + sanitize(apiErrorSnippet(r.body)));
    return parseAIResponse(json, req.anthropic);
  }
  throw lastErr || new Error('AI 请求失败');
}

async function callAI(prompt, maxTokens) {
  let r = await callAIOnce(prompt, maxTokens);
  const truncated = r.finishReason === 'length' || r.finishReason === 'max_tokens';
  if (!r.content && truncated && maxTokens < 8192) {
    r = await callAIOnce(prompt, Math.min(maxTokens * 2, 8192));
  }
  if (!r.content) {
    throw new Error('AI 返回为空（finish_reason=' + r.finishReason + '）');
  }
  return r.content;
}

async function testAIConnection() {
  if (!aiReady()) throw new Error('请先填写并保存接口地址、模型和 API Key');
  const reply = await callAI('请只回复四个字：连接成功', 512);
  return { ok: true, reply: sanitize(reply).slice(0, 120) };
}

/* ------------------------------------------------------------ 答案解析 */

function extractJsonObjects(text) {
  const out = [];
  if (!text) return out;
  let i = 0;
  while (i < text.length) {
    const start = text.indexOf('{', i);
    if (start < 0) break;
    let depth = 0;
    let inStr = false;
    let esc = false;
    let end = -1;
    for (let j = start; j < text.length; j++) {
      const ch = text[j];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) { end = j; break; }
      }
    }
    if (end < 0) break;
    const raw = text.slice(start, end + 1);
    try {
      const obj = JSON.parse(raw);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) out.push(obj);
    } catch (e) { /* skip invalid */ }
    i = end + 1;
  }
  return out;
}

function stripCodeFences(text) {
  return String(text || '')
    .replace(/```[a-zA-Z]*\s*/g, '')
    .replace(/```/g, '')
    .trim();
}

function cleanFillText(value) {
  let text = String(value == null ? '' : value).trim();
  text = text.replace(/^答案\s*[：:]\s*/i, '');
  text = text.replace(/^["'“”‘’]+|["'“”‘’]+$/g, '');
  text = text.replace(/^[\s/／|｜]+|[\s/／|｜]+$/g, '');
  return text.trim();
}

function polarityOf(value) {
  const s = String(value == null ? '' : value).trim();
  if (!s) return -1;
  if (/^(√|✓|正确|对|是|true|t|a)$/i.test(s)) return 1;
  if (/^(×|✗|x|错误|错|否|不对|不正确|false|f|b)$/i.test(s)) return 0;
  if (/正确|√|✓/.test(s) && !/不正确|错误/.test(s)) return 1;
  if (/错误|×|✗|不对|不正确/.test(s)) return 0;
  return -1;
}

function normalizeChoiceValue(value, options, qtype) {
  const max = options.length;
  if (max <= 0) return -1;

  if (typeof value === 'number' && Number.isInteger(value)) {
    return value >= 0 && value < max ? value : -1;
  }
  if (typeof value === 'string') {
    const s = value.trim();
    if (!s) return -1;
    if (/^\d+$/.test(s)) {
      const n = parseInt(s, 10);
      if (n >= 0 && n < max) return n;
    }
    if (/^[A-Za-z]$/.test(s)) {
      const letter = s.toUpperCase();
      const byLetter = options.findIndex((o) => o.letter && String(o.letter).toUpperCase() === letter);
      if (byLetter >= 0) return byLetter;
      const n = letter.charCodeAt(0) - 65;
      if (n >= 0 && n < max) return n;
    }
    if (qtype === 'judge') {
      const pol = polarityOf(s);
      if (pol !== -1) {
        const byPol = options.findIndex((o) => polarityOf(o.text) === pol);
        if (byPol >= 0) return byPol;
        return pol === 1 ? 0 : Math.min(1, max - 1);
      }
    }
    if (s.length >= 2) {
      let byText = options.findIndex((o) => o.text && o.text === s);
      if (byText < 0) byText = options.findIndex((o) => o.text && (o.text.includes(s) || s.includes(o.text)));
      if (byText >= 0) return byText;
    }
  }
  return -1;
}

function parseAnswer(content, q) {
  const raw = String(content || '');
  if (!raw.trim()) return null;
  const cleaned = stripCodeFences(raw);
  const objects = extractJsonObjects(cleaned).reverse();
  const maxIdx = q.options.length;

  if (q.qtype === 'multi') {
    for (const p of objects) {
      if (!p || p.unknown === true) continue;
      let candidate = p.indices;
      if (candidate === undefined) candidate = p.options;
      if (candidate === undefined) candidate = p.answers;
      if (candidate === undefined) candidate = p.letters;
      if (candidate === undefined) candidate = p.answer;
      if (candidate === undefined) continue;
      const arr = Array.isArray(candidate) ? candidate : [candidate];
      const indices = [];
      for (const item of arr) {
        const s = typeof item === 'string' ? item.trim() : '';
        const compact = s.replace(/[\s,，、/／;；+＋和]+/g, '');
        if (/^[A-Ha-h]{2,}$/.test(compact)) {
          for (const ch of compact) {
            const n = normalizeChoiceValue(ch, q.options);
            if (n >= 0 && !indices.includes(n)) indices.push(n);
          }
        } else {
          const n = normalizeChoiceValue(item, q.options, q.qtype);
          if (n >= 0 && !indices.includes(n)) indices.push(n);
        }
      }
      if (indices.length > 0) return { indices: indices.sort((a, b) => a - b) };
    }
    const marked = cleaned.match(/(?:正确答案|正确选项|多选答案|答案|应选|选择)\s*(?:是|为|[:：])?\s*([A-H](?:\s*[,，、和]\s*[A-H])+)/i);
    if (marked) {
      const indices = [];
      for (const ch of marked[1].match(/[A-H]/gi) || []) {
        const n = normalizeChoiceValue(ch, q.options);
        if (n >= 0 && !indices.includes(n)) indices.push(n);
      }
      if (indices.length > 0) return { indices: indices.sort((a, b) => a - b) };
    }
    return null;
  }

  if (q.qtype === 'single' || q.qtype === 'judge') {
    for (const p of objects) {
      if (!p || p.unknown === true) continue;
      let candidate = p.index;
      if (candidate === undefined) candidate = p.answer;
      if (candidate === undefined) candidate = p.letter;
      if (candidate === undefined) candidate = p.option;
      if (candidate === undefined) candidate = p.value;
      if (candidate === undefined) continue;

      if (q.qtype === 'judge') {
        const pol = typeof candidate === 'string' ? polarityOf(candidate) : -1;
        if (pol !== -1) {
          const byPol = q.options.findIndex((o) => polarityOf(o.text) === pol);
          if (byPol >= 0) return { index: byPol };
          if (maxIdx >= 2) return { index: pol === 1 ? 0 : 1 };
        }
      }
      if (typeof candidate === 'boolean' && q.qtype === 'judge') {
        const pol = candidate ? 1 : 0;
        const byPol = q.options.findIndex((o) => polarityOf(o.text) === pol);
        if (byPol >= 0) return { index: byPol };
      }
      const n = normalizeChoiceValue(candidate, q.options, q.qtype);
      if (n >= 0) return { index: n };
    }
    if (q.qtype === 'judge') {
      const pol = polarityOf(cleaned.substring(0, 60));
      if (pol !== -1) {
        const byPol = q.options.findIndex((o) => polarityOf(o.text) === pol);
        if (byPol >= 0) return { index: byPol };
        if (maxIdx >= 2) return { index: pol === 1 ? 0 : 1 };
      }
    }
    const marked = cleaned.match(/(?:正确答案|正确选项|答案|选择)\s*(?:是|为|[:：])?\s*([A-H])\b/i);
    if (marked) {
      const n = normalizeChoiceValue(marked[1], q.options);
      if (n >= 0) return { index: n };
    }
    return null;
  }

  if (q.qtype === 'fill') {
    const blankCount = Math.max(1, q.blankCount || 1);
    for (const p of objects) {
      if (!p || p.unknown === true) continue;
      let candidate = p.texts;
      if (candidate === undefined) candidate = p.answers;
      if (candidate === undefined) candidate = p.blankAnswers;
      if (candidate === undefined) candidate = p.text;
      if (candidate === undefined) candidate = p.answer;
      if (candidate === undefined) continue;
      let arr;
      if (Array.isArray(candidate)) arr = candidate.map(cleanFillText).filter(Boolean);
      else arr = [cleanFillText(candidate)].filter(Boolean);
      if (arr.length === blankCount) return { texts: arr };
      if (arr.length === 1 && blankCount > 1) {
        const pieces = arr[0].split(/\r?\n/).map(cleanFillText).filter(Boolean);
        if (pieces.length === blankCount) return { texts: pieces };
      }
      if (blankCount === 1 && arr.length >= 1) return { texts: [arr[0]] };
    }
    if (blankCount === 1) {
      const marked = cleaned.match(/(?:答案|填空)\s*[：:]\s*(.+)/);
      if (marked) {
        const text = cleanFillText(marked[1]);
        if (text) return { texts: [text] };
      }
    }
    return null;
  }

  if (q.qtype === 'short') {
    for (const p of objects) {
      if (!p || p.unknown === true) continue;
      const candidate = p.text !== undefined ? p.text : (p.answer !== undefined ? p.answer : p.value);
      if (typeof candidate === 'string' && candidate.trim()) return { text: candidate.trim() };
      if (typeof candidate === 'number') return { text: String(candidate) };
    }
    const plain = stripCodeFences(raw);
    if (plain && !/^[{[]/.test(plain) && plain.length >= 2 && plain.length <= 12000) {
      return { text: plain };
    }
    return null;
  }

  return null;
}

function isSuspiciousMulti(answer, q) {
  const total = q.options.length;
  if (!answer || !Array.isArray(answer.indices) || total < 3) return false;
  if (answer.indices.length !== total) return false;
  const hint = q.stem + ' ' + q.options.map((o) => o.text).join(' ');
  return !/以上(全部|都|均)|全部(正确|都|选|均)|均(正确|正确|对)|都是对/.test(hint);
}

/* ------------------------------------------------------------ 页面解析 */

function decodeEntities(s) {
  return String(s || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}

function stripHtml(html) {
  return decodeEntities(String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]*>/g, ' '))
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .trim();
}

function parseAttrs(tag) {
  const out = {};
  const re = /([a-zA-Z_:][\w:.-]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let m;
  while ((m = re.exec(String(tag || '')))) {
    const val = m[3] !== undefined ? m[3] : (m[4] !== undefined ? m[4] : m[5]);
    out[m[1].toLowerCase()] = decodeEntities(val);
  }
  return out;
}

function classifyQuestion(typeLabel, options, textControls) {
  const label = typeLabel || '';
  if (/多选/.test(label) || options.some((o) => o.type === 'checkbox')) return 'multi';
  if (/判断/.test(label)) return 'judge';
  if (/填空/.test(label)) return 'fill';
  if (/简答|问答|论述|主观|名词解释|分析题|计算题|解答题/.test(label)) return 'short';
  if (options.length > 0) return 'single';
  if (textControls.some((c) => c.kind === 'textarea')) return 'short';
  if (textControls.length > 0) return 'fill';
  return 'unknown';
}

/**
 * 解析 H5 作业页。只依赖平台稳定的 .topic-item / form 结构，
 * 页面路径或域名变化不影响；题库内容变化也不影响。
 */
function parseWorkPage(html, meta) {
  const src = String(html || '');
  const m0 = meta || {};
  const heads = [];
  const re = /<div\b[^>]*>/gi;
  let m;
  while ((m = re.exec(src))) {
    const a = parseAttrs(m[0]);
    if (!a.id || !/^topic-tab-\d+$/.test(a.id)) continue;
    if (!/topic-item/.test(a.class || '')) continue;
    heads.push({ id: a.id, index: Number(a.id.slice(10)), start: m.index, contentStart: re.lastIndex });
  }

  const questions = [];
  for (let i = 0; i < heads.length; i++) {
    const end = i + 1 < heads.length ? heads[i + 1].start : src.length;
    const block = src.slice(heads[i].contentStart, end);
    const fm = block.match(/<form\b([^>]*)>([\s\S]*?)<\/form>/i);
    if (!fm) continue;
    const formAttrs = parseAttrs('<form ' + fm[1] + '>');
    // 含 </form>：回顾页没有 submit 块，各区域的前瞻需要靠 </form> 收尾
    const inner = fm[0].slice(fm[0].indexOf('>') + 1);
    const action = formAttrs.action || '/api/work/submit';

    const titleRegion = (inner.match(/<div[^>]*class="[^"]*\btitle\b[^"]*"[^>]*>([\s\S]*?)(?=<div[^>]*class="[^"]*\bcontent\b|<div[^>]*class="[^"]*\blist\b|<\/form>)/i) || [])[1] || inner.slice(0, 1500);
    const typeMatch = titleRegion.match(/<span[^>]*class="[^"]*\btag\b[^"]*"[^>]*>([\s\S]*?)<\/span>/i);
    const typeLabel = typeMatch ? stripHtml(typeMatch[1]) : '';

    const contentRegion = (inner.match(/<div[^>]*class="[^"]*\bcontent\b[^"]*"[^>]*>([\s\S]*?)(?=<div[^>]*class="[^"]*\blist\b|<div[^>]*class="[^"]*\bsubmit\b|<\/form>)/i) || [])[1] || '';
    const stem = stripHtml(contentRegion);

    const listRegion = (inner.match(/<div[^>]*class="[^"]*\blist\b[^"]*"[^>]*>([\s\S]*?)(?=<div[^>]*class="[^"]*\bsubmit\b|<\/form>)/i) || [])[1] || '';
    const options = [];
    if (listRegion) {
      const chunks = listRegion.split(/<li\b[^>]*>/i).slice(1);
      for (const chunk of chunks) {
        const inputTag = (chunk.match(/<input\b[^>]*>/i) || [])[0];
        if (!inputTag) continue;
        const a = parseAttrs(inputTag);
        if (!/^(radio|checkbox)$/i.test(a.type || '')) continue;
        if (!a.name || a.value === undefined) continue;
        const numMatch = chunk.match(/<span[^>]*class="[^"]*\bnum\b[^"]*"[^>]*>([\s\S]*?)<\/span>/i);
        const txtMatch = chunk.match(/<span[^>]*class="[^"]*\btxt\b[^"]*"[^>]*>([\s\S]*?)<\/span>/i);
        const letter = numMatch ? stripHtml(numMatch[1]).replace(/[^A-Za-z]/g, '').toUpperCase() : '';
        options.push({
          letter: letter || String.fromCharCode(65 + options.length),
          text: txtMatch ? stripHtml(txtMatch[1]) : '',
          name: a.name,
          value: a.value,
          type: String(a.type).toLowerCase(),
          checked: 'checked' in a,
        });
      }
      if (!options.length) {
        // 兜底：个别模板不用 <li> 包裹
        const tags = listRegion.match(/<input\b[^>]*>/gi) || [];
        for (const tag of tags) {
          const a = parseAttrs(tag);
          if (!/^(radio|checkbox)$/i.test(a.type || '')) continue;
          if (!a.name || a.value === undefined) continue;
          options.push({
            letter: String.fromCharCode(65 + options.length),
            text: a.value,
            name: a.name,
            value: a.value,
            type: String(a.type).toLowerCase(),
          });
        }
      }
    }

    const textControls = [];
    const inputRe = /<input\b[^>]*>/gi;
    let im;
    while ((im = inputRe.exec(inner))) {
      const a = parseAttrs(im[0]);
      if (!a.name) continue;
      const t = String(a.type || '').toLowerCase();
      if (t === 'text' || t === 'number') {
        textControls.push({ kind: 'input', name: a.name, value: a.value || '' });
      }
    }
    const taRe = /<textarea\b([^>]*)>([\s\S]*?)<\/textarea>/gi;
    let tm;
    while ((tm = taRe.exec(inner))) {
      const a = parseAttrs('<textarea ' + tm[1] + '>');
      if (!a.name) continue;
      textControls.push({ kind: 'textarea', name: a.name, value: decodeEntities(tm[2]) });
    }

    const hidden = [];
    const hiddenRe = /<input\b[^>]*>/gi;
    let hm;
    while ((hm = hiddenRe.exec(inner))) {
      const a = parseAttrs(hm[0]);
      if (String(a.type || '').toLowerCase() !== 'hidden' || !a.name) continue;
      hidden.push({ name: a.name, value: a.value !== undefined ? a.value : '' });
    }

    const qtype = classifyQuestion(typeLabel, options, textControls);
    const answerId = (hidden.find((h) => h.name === 'answerId') || {}).value || ('q' + heads[i].index);

    questions.push({
      index: questions.length,
      headIndex: heads[i].index,
      number: heads[i].index + 1,
      answerId: String(answerId),
      typeLabel,
      qtype,
      stem,
      options,
      textControls,
      blankCount: textControls.length,
      hidden,
      action,
      pageUrl: m0.pageUrl || '',
    });
  }
  return questions;
}

/** 解析作业信息页的作答记录：每次答答题行 + 最高分/总分/机会 */
function parseWorkAttempts(html) {
  const src = String(html || '');
  const rows = [];
  const trRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  let m;
  while ((m = trRe.exec(src))) {
    const inner = m[1];
    const t = stripHtml(inner);
    const num = (t.match(/第\s*(\d+)\s*次答题/) || [])[1];
    if (!num) continue;
    const score = (t.match(/(\d+(?:\.\d+)?)\s*分/) || [])[1];
    const rec = (inner.match(/recordId=(\d+)/) || [])[1];
    const link = inner.match(/<a\b[^>]*href="([^"]*recordId=\d+[^"]*)"[^>]*>/i);
    rows.push({
      attempt: Number(num),
      score: score != null ? Number(score) : null,
      recordId: rec != null ? Number(rec) : null,
      unsubmitted: /未提交/.test(t),
      href: link ? decodeEntities(link[1]) : '',
    });
  }
  const t = stripHtml(src);
  const highest = (t.match(/最\s*高\s*分\s*[：:]\s*(\d+(?:\.\d+)?)\s*分/) || [])[1];
  const total = (t.match(/总\s*分\s*[：:]\s*(\d+(?:\.\d+)?)\s*分/) || [])[1];
  const freq = (t.match(/机\s*会\s*[：:]\s*(\d+)\s*次/) || [])[1];
  return {
    rows,
    highest: highest != null ? Number(highest) : null,
    total: total != null ? Number(total) : null,
    frequency: freq != null ? Number(freq) : null,
  };
}

/** 回顾页：每个题目里被选中的选项（disabled + checked）或已填写的文本 */
function parseReviewAnswers(html, meta) {
  return parseWorkPage(html, meta).map((q) => ({
    number: q.number,
    stem: q.stem,
    qtype: q.qtype,
    typeLabel: q.typeLabel,
    selected: q.options.filter((o) => o.checked).map((o) => o.text),
    values: q.textControls.map((c) => String(c.value || '')),
    text: (() => {
      const ta = q.textControls.find((c) => c.kind === 'textarea');
      return ta ? String(ta.value || '') : '';
    })(),
  }));
}

/** 题干归一化：只用于同一道题在不同页面间的匹配 */
function stemKey(text) {
  return String(text || '')
    .replace(/[\s　]+/g, '')
    .replace(/[，。、；：？！“”‘’（）《》【】\[\](){}<>·—\-_/\\|'".,;:!?~`…]/g, '')
    .slice(0, 160);
}

function buildKeyFromQuestions(items) {
  const key = new Map();
  for (const it of items) {
    const k = stemKey(it.stem);
    if (!k) continue;
    if (it.qtype === 'single' || it.qtype === 'multi' || it.qtype === 'judge') {
      if (!it.selected || !it.selected.length) continue;
      key.set(k, { qtype: it.qtype, selections: it.selected.slice(), texts: [], text: '' });
    } else if (it.qtype === 'fill') {
      const texts = (it.values || []).map((v) => String(v || '').trim());
      if (!texts.some(Boolean)) continue;
      key.set(k, { qtype: 'fill', selections: [], texts, text: '' });
    } else if (it.qtype === 'short') {
      const text = String(it.text || '').trim();
      if (!text) continue;
      key.set(k, { qtype: 'short', selections: [], texts: [], text });
    }
  }
  return key;
}

/** 按满分答案给当前题目作答；题型或选项对不上时返回 null，交给 AI */
function answerFromKey(q, key) {
  if (!key) return null;
  const entry = key.get(stemKey(q.stem));
  if (!entry) return null;
  const norm = (s) => String(s || '').replace(/[\s　]+/g, '').toLowerCase();

  if (q.qtype === 'single' || q.qtype === 'multi' || q.qtype === 'judge') {
    if (entry.qtype !== 'single' && entry.qtype !== 'multi' && entry.qtype !== 'judge') return null;
    const indices = [];
    for (const sel of entry.selections) {
      let idx = q.options.findIndex((o) => norm(o.text) === norm(sel));
      if (idx < 0) {
        idx = q.options.findIndex((o) => {
          const a = norm(o.text);
          const b = norm(sel);
          return a && b && (a.includes(b) || b.includes(a));
        });
      }
      if (idx >= 0 && !indices.includes(idx)) indices.push(idx);
    }
    if (q.qtype === 'multi') {
      if (!indices.length || indices.length !== entry.selections.length) return null;
      return { kind: 'choice', indices: indices.sort((a, b) => a - b) };
    }
    if (indices.length === 1) return { kind: 'choice', indices };
    if (q.qtype === 'judge' && entry.selections.length === 1) {
      const pol = polarityOf(entry.selections[0]);
      const byPol = q.options.findIndex((o) => polarityOf(o.text) === pol);
      if (byPol >= 0) return { kind: 'choice', indices: [byPol] };
    }
    return null;
  }
  if (q.qtype === 'fill') {
    if (entry.qtype !== 'fill' || entry.texts.length !== q.blankCount || !entry.texts.some(Boolean)) return null;
    return { kind: 'fill', texts: entry.texts };
  }
  if (q.qtype === 'short') {
    if (entry.qtype !== 'short' || !entry.text) return null;
    return { kind: 'text', text: entry.text };
  }
  return null;
}

/** 对比回顾页与满分答案，返回答错的客观题 */
function diffAgainstKey(items, key) {
  const out = [];
  for (const it of items) {
    const entry = key.get(stemKey(it.stem));
    if (!entry) continue;
    if (it.qtype === 'fill') {
      const mine = (it.values || []).map((v) => String(v || '').trim());
      const same = mine.length === entry.texts.length && mine.every((v, i) => v === entry.texts[i]);
      if (!same) out.push({ number: it.number, qtype: 'fill', mine: mine.join(' / '), correct: entry.texts.join(' / ') });
      continue;
    }
    if (it.qtype !== 'single' && it.qtype !== 'multi' && it.qtype !== 'judge') continue;
    const mine = it.selected || [];
    const same = mine.length === entry.selections.length && mine.every((t) => entry.selections.includes(t));
    if (!same) out.push({ number: it.number, qtype: it.qtype, mine: mine.join('、') || '未作答', correct: entry.selections.join('、') });
  }
  return out;
}

/** 构造平台表单体：保留所有隐藏字段（含 token/recordId），覆盖 finish 并写入答案 */
function buildSubmitBody(q, answer, finish) {
  const params = new URLSearchParams();
  for (const h of q.hidden) {
    if (!h.name) continue;
    params.append(h.name, h.name === 'finish' ? String(finish) : h.value);
  }
  if (!q.hidden.some((h) => h.name === 'finish')) params.append('finish', String(finish));
  if (answer) {
    if (answer.kind === 'choice') {
      for (const idx of answer.indices) {
        const o = q.options[idx];
        if (o) params.append(o.name || 'answer', o.value);
      }
    } else if (answer.kind === 'fill') {
      q.textControls.forEach((c, i) => params.append(c.name || 'answer', answer.texts[i] != null ? answer.texts[i] : ''));
    } else if (answer.kind === 'text') {
      const c = q.textControls[0];
      params.append(c ? c.name : 'answer', answer.text);
    }
  }
  return params.toString();
}

/* ------------------------------------------------------------ 平台答题 */

function buildQuestionPrompt(q, ctx, attempt) {
  const lines = [];
  if (ctx && ctx.courseName) lines.push('课程：' + ctx.courseName);
  if (ctx && ctx.workTitle) lines.push('作业：' + ctx.workTitle);
  lines.push('题型：' + (q.typeLabel || q.qtype));
  lines.push('题目：' + q.stem.substring(0, 4000));
  if (q.options.length) {
    lines.push('选项：');
    q.options.forEach((o, i) => {
      lines.push(`${o.letter || String.fromCharCode(65 + i)}. ${o.text}`.substring(0, 600));
    });
  }
  lines.push('');
  if (q.qtype === 'multi') {
    lines.push('这是多选题，必须依据题意选出全部正确选项。不要因为拿不准就全选；如果无法判断，输出 {"unknown": true}。至少选择一个选项。');
    lines.push('输出格式（只输出 JSON，把尖括号内容替换成实际序号数组，序号从 0 开始）：');
    lines.push('{"indices": [<所有正确选项的序号，用英文逗号分隔>]}');
  } else if (q.qtype === 'fill') {
    lines.push(`这是填空题，共有 ${Math.max(1, q.blankCount || 1)} 个空。必须返回 ${Math.max(1, q.blankCount || 1)} 个答案，按空格顺序对应。`);
    lines.push('输出格式（只输出 JSON）：');
    lines.push('{"texts": ["<第1空>", "<第2空>"]}');
  } else if (q.qtype === 'short') {
    lines.push('这是简答题，请给出准确、完整、简洁的答案（分点时可使用换行）。');
    lines.push('输出格式（只输出 JSON）：');
    lines.push('{"text": "<答案内容>"}');
  } else {
    lines.push('这是单选题，只有一个正确选项。');
    lines.push('输出格式（只输出 JSON，把尖括号内容替换成正确选项的序号，序号从 0 开始）：');
    lines.push('{"index": <正确选项序号>}');
  }
  if (attempt > 1) {
    lines.push('');
    lines.push('上一次回答无法被程序解析或不合法，请严格按照上述 JSON 格式重新作答，不要输出任何其他文字。');
  }
  if (ctx && ctx.retryNote) {
    lines.push('');
    lines.push(ctx.retryNote);
  }
  return lines.join('\n');
}

async function solveQuestion(q, ctx) {
  if (q.qtype === 'unknown') throw new Error('无法识别题型');
  const maxAttempts = q.qtype === 'multi' ? 3 : 2;
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (BATCH.stopRequested) throw new Error('已停止');
    const prompt = buildQuestionPrompt(q, ctx, attempt);
    const maxTokens = q.qtype === 'short' ? 4096 : (q.qtype === 'fill' ? 1536 : 768);
    let content;
    try {
      content = await callAI(prompt, maxTokens);
    } catch (e) {
      lastError = e;
      if (attempt < maxAttempts) { await sleep(1000); continue; }
      break;
    }
    const parsed = parseAnswer(content, q);
    if (!parsed) {
      lastError = new Error(/["']?unknown["']?\s*:\s*true/i.test(content) ? 'AI 无法确定答案' : 'AI 返回无法解析为有效答案');
      if (attempt < maxAttempts) { await sleep(700); continue; }
      break;
    }
    if (q.qtype === 'multi' && isSuspiciousMulti(parsed, q)) {
      lastError = new Error('多选题答案覆盖全部选项，疑似乱选');
      if (attempt < maxAttempts) { await sleep(700); continue; }
      break;
    }
    if (q.qtype === 'multi') return { kind: 'choice', indices: parsed.indices };
    if (q.qtype === 'single' || q.qtype === 'judge') return { kind: 'choice', indices: [parsed.index] };
    if (q.qtype === 'fill') return { kind: 'fill', texts: parsed.texts };
    if (q.qtype === 'short') return { kind: 'text', text: parsed.text };
  }
  throw lastError || new Error('AI 未能给出有效答案');
}

function postForm(url, body, referer, timeoutMs) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { reject(new Error('保存地址不合法')); return; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      reject(new Error('保存地址只支持 http/https'));
      return;
    }
    const mod = u.protocol === 'http:' ? http : https;
    const headers = {
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'Content-Length': Buffer.byteLength(body),
      'Accept': 'application/json, text/javascript, */*; q=0.01',
      'X-Requested-With': 'XMLHttpRequest',
    };
    if (referer) headers.Referer = referer;
    const req = mod.request({
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || undefined,
      path: u.pathname + u.search,
      method: 'POST',
      headers,
      timeout: timeoutMs,
      rejectUnauthorized: false,
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { if (raw.length < 4 * 1024 * 1024) raw += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(raw); } catch (e) { /* handled below */ }
        resolve({ status: res.statusCode, raw, json });
      });
    });
    req.on('timeout', () => req.destroy(new Error('保存请求超时')));
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

async function saveQuestion(user, q, answer, finish) {
  const base = DEPS.baseOf(user);
  const action = /^https?:/i.test(q.action)
    ? q.action
    : base + (q.action.startsWith('/') ? '' : '/') + q.action;
  const body = buildSubmitBody(q, answer, finish);
  const r = await postForm(action, body, q.pageUrl, 60000);
  if (r.status !== 200) {
    throw new Error(`保存失败（HTTP ${r.status}）：` + sanitize(apiErrorSnippet(r.raw)));
  }
  if (!r.json) {
    throw new Error('保存接口返回的不是 JSON：' + sanitize(String(r.raw).slice(0, 160)));
  }
  return r.json;
}

/* ------------------------------------------------------------ 满分答案 */

const KEY_CACHE = new Map();
const KEY_TTL = 10 * 60 * 1000;

function configuredUsers() {
  const cfg = readJsonFile(DEPS.configPath, { users: [] }) || { users: [] };
  return (cfg.users || []).filter((u) => u
    && String(u.username || '').trim()
    && String(u.password || '') !== ''
    && String(u.base_url || '').trim());
}

function workPageUrl(base, w, recordId, token) {
  const cid = Number(w.courseId) || 0;
  let url = base + '/api/work?';
  if (cid) url += `courseId=${cid}&chapterId=0&`;
  url += `nodeId=${encodeURIComponent(w.nodeId)}&workId=${encodeURIComponent(w.workId)}`;
  if (recordId) url += '&recordId=' + encodeURIComponent(recordId);
  return url + '&token=' + encodeURIComponent(token);
}

/** 无 recordId 的作业页：已提交时是作答记录表，作答中是答题页 */
async function fetchWorkAttempts(user, w) {
  const token = await DEPS.loginToken(user, false);
  const r = await DEPS.httpGetText(workPageUrl(DEPS.baseOf(user), w, 0, token));
  if (!r || r.status !== 200) throw new Error('作业信息页打开失败（HTTP ' + (r && r.status) + '）');
  return parseWorkAttempts(r.body);
}

async function fetchReviewQuestions(user, w, recordId) {
  const token = await DEPS.loginToken(user, false);
  const url = workPageUrl(DEPS.baseOf(user), w, recordId, token);
  const r = await DEPS.httpGetText(url);
  if (!r || r.status !== 200) throw new Error('作业回顾页打开失败（HTTP ' + (r && r.status) + '）');
  return parseReviewAnswers(r.body, { pageUrl: url });
}

function pickBestAttempt(rows) {
  let best = null;
  for (const r of rows) {
    if (!r || r.score == null) continue;
    if (!best || r.score > best.score) best = r;
  }
  return best;
}

/** 在本账号、再在同站其他账号里找一份满分作答，作为重答的答案参考 */
async function findAnswerKey(user, w) {
  const base = DEPS.baseOf(user);
  const ck = base + '|' + w.nodeId + '|' + w.workId;
  const hit = KEY_CACHE.get(ck);
  if (hit && Date.now() - hit.at < KEY_TTL) return hit.value;

  const me = String(user.username || '');
  const others = configuredUsers().filter((u) => DEPS.baseOf(u) === base && String(u.username || '') !== me);
  let total = null;
  let map = null;
  let source = '';
  for (const u of [user].concat(others)) {
    try {
      const a = await fetchWorkAttempts(u, w);
      if (a.total != null) total = a.total;
      const full = a.rows.filter((r) => r.recordId != null && !r.unsubmitted
        && r.score != null && (a.total != null ? r.score >= a.total : r.score >= 100));
      if (!full.length) continue;
      const items = await fetchReviewQuestions(u, w, full[0].recordId);
      const built = buildKeyFromQuestions(items);
      if (!built.size) continue;
      map = built;
      source = String(u.username || '');
      if (a.total == null) total = full[0].score;
      break;
    } catch (e) { /* 换下一个账号 */ }
  }
  const value = { map, totalScore: total, source };
  if (map) KEY_CACHE.set(ck, { at: Date.now(), value });
  if (KEY_CACHE.size > 200) KEY_CACHE.clear();
  return value;
}

function updateCurrent(patch) {
  BATCH.current = Object.assign({}, BATCH.current || {}, patch);
  if (BATCH.current && BATCH.current.questionTotal && BATCH.current.questionNo) {
    BATCH.current.label = `${BATCH.current.workTitle || '作业'} 第 ${BATCH.current.questionNo}/${BATCH.current.questionTotal} 题`;
  }
}

async function runWork(user, w, userIndex, userTotal) {
  const item = {
    username: String(user.username || ''),
    base_url: DEPS.baseOf(user),
    course: w.courseName,
    title: w.title,
    nodeId: w.nodeId,
    workId: w.workId,
    status: 'running',
    questionsTotal: w.topicNumber || 0,
    questionsDone: 0,
    message: '',
    startedAt: new Date().toISOString(),
  };
  BATCH.items.push(item);
  if (BATCH.items.length > 120) BATCH.items.splice(0, BATCH.items.length - 120);
  BATCH.counts.worksTotal++;
  updateCurrent({
    phase: 'starting',
    username: item.username,
    base_url: item.base_url,
    userIndex,
    userTotal,
    course: w.courseName,
    workTitle: w.title,
    nodeId: w.nodeId,
    workId: w.workId,
    questionNo: 0,
    questionTotal: w.topicNumber || 0,
    label: w.title + ' 正在开始',
  });

  try {
    await DEPS.loginToken(user, true);
    const base = DEPS.baseOf(user);
    let pageUrl = '';
    if (w.resolvedPageUrl) {
      // 单独重答：直接打开指定的续答页（未提交的那次作答）
      pageUrl = String(w.resolvedPageUrl);
    } else if (Number(w.flag) === 1 && w.url) {
      // 已开始的作业直接续答：再调 work/start 会被平台拒绝（返回纯文本）或新开一次作答
      pageUrl = String(w.url);
    } else {
      try {
        const sj = await DEPS.callApi(user, `work/start?nodeId=${w.nodeId}&workId=${w.workId}`);
        if (sj && sj.status === true && sj.result && sj.result.url) pageUrl = String(sj.result.url);
        else if (w.url) pageUrl = String(w.url);
        else throw new Error('开始作业失败：' + ((sj && sj.msg) || '平台未返回答题地址'));
      } catch (e) {
        if (!w.url) throw e;
        pageUrl = String(w.url);
      }
    }
    if (!/^https?:/i.test(pageUrl)) pageUrl = base + (pageUrl.startsWith('/') ? '' : '/') + pageUrl;
    const freshToken = await DEPS.loginToken(user, false);
    if (/[?&]token=/.test(pageUrl)) {
      pageUrl = pageUrl.replace(/([?&])token=[^&]*/i, '$1token=' + encodeURIComponent(freshToken));
    } else {
      pageUrl += (pageUrl.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(freshToken);
    }

    const page = await DEPS.httpGetText(pageUrl);
    if (!page || page.status !== 200) throw new Error('答题页打开失败（HTTP ' + (page && page.status) + '）');
    const questions = parseWorkPage(page.body, { pageUrl });
    if (!questions.length) throw new Error('答题页没有解析到题目，可能需要重新开始作业或页面结构有变化');

    item.questionsTotal = questions.length;
    updateCurrent({ phase: 'solving', questionTotal: questions.length, questionNo: 0, label: w.title + ' 准备答题' });
    logLine(`${userLabel(user)} · ${w.courseName} · ${w.title}：共 ${questions.length} 题，开始作答`);

    const solved = new Map();
    let failed = 0;
    let saved = 0;
    let keyUsed = 0;
    let complete = false;

    for (let i = 0; i < questions.length; i++) {
      if (BATCH.stopRequested) {
        item.status = 'failed';
        item.message = '已停止';
        return { submitted: false, questionsDone: saved, questionsTotal: questions.length };
      }
      const q = questions[i];
      updateCurrent({ phase: 'solving', questionNo: i + 1, questionTotal: questions.length });
      let answer = w.answerKey ? answerFromKey(q, w.answerKey) : null;
      if (answer) keyUsed++;
      if (!answer) {
        try {
          answer = await solveQuestion(q, { courseName: w.courseName, workTitle: w.title, retryNote: w.retryNote });
        } catch (e) {
          failed++;
          logLine(`${w.title} 第 ${i + 1} 题未作答：${e.message}`);
          continue;
        }
      }
      try {
        const ret = await saveQuestion(user, q, answer, 0);
        if (!ret || ret.status !== true) {
          throw new Error((ret && ret.msg) || '平台未返回成功');
        }
        saved++;
        solved.set(q.index, answer);
        if (ret.result && truthy(ret.result.complete)) complete = true;
        item.questionsDone = saved;
        updateCurrent({ phase: 'saving', questionNo: i + 1, questionTotal: questions.length, saved });
      } catch (e) {
        failed++;
        logLine(`${w.title} 第 ${i + 1} 题保存失败：${e.message}`);
      }
    }

    if (keyUsed) logLine(`${w.title}：${keyUsed}/${questions.length} 题按满分答案作答`);

    if (failed > 0 || saved < questions.length) {
      item.status = 'failed';
      item.message = `有 ${failed} 题失败，已保存 ${saved}/${questions.length}，未提交`;
      BATCH.counts.worksFailed++;
      logLine(`${w.title}：${item.message}`);
      return { submitted: false, questionsDone: saved, questionsTotal: questions.length };
    }
    if (!complete) {
      item.status = 'failed';
      item.message = '平台未确认所有题目已保存，未提交';
      BATCH.counts.worksFailed++;
      logLine(`${w.title}：${item.message}`);
      return { submitted: false, questionsDone: saved, questionsTotal: questions.length };
    }
    if (BATCH.stopRequested) {
      item.status = 'failed';
      item.message = '已停止（未提交）';
      return { submitted: false, questionsDone: saved, questionsTotal: questions.length };
    }

    const last = questions[questions.length - 1];
    updateCurrent({ phase: 'submitting', questionNo: questions.length, questionTotal: questions.length });
    const ret = await saveQuestion(user, last, solved.get(last.index), 1);
    if (!ret || ret.status !== true) {
      throw new Error('提交作业失败：' + ((ret && ret.msg) || '平台未返回成功'));
    }
    if (!ret.result || !truthy(ret.result.finish)) {
      item.status = 'failed';
      item.message = '提交请求已发送，但平台未确认完成，请到平台核对';
      BATCH.counts.worksFailed++;
      logLine(`${w.title}：${item.message}`);
      return { submitted: false, questionsDone: saved, questionsTotal: questions.length };
    }

    item.status = 'done';
    item.message = `已提交（${saved}/${questions.length} 题）`;
    BATCH.counts.worksDone++;
    logLine(`${w.title}：已提交（共 ${saved} 题）`);
    return { submitted: true, questionsDone: saved, questionsTotal: questions.length };
  } catch (e) {
    item.status = 'failed';
    item.message = sanitize(e.message);
    BATCH.counts.worksFailed++;
    logLine(`${w.title} 处理失败：${item.message}`);
    return { submitted: false, error: item.message };
  }
}

/* ------------------------------------------------------------ 单独作答 / 重答 */

/**
 * 单独对一份作业作答：
 *  - 已提交：读作答记录，已有满分就不动；找满分答案参考、指出上次错题，
 *    优先继续未提交的那次作答，否则在还有次数时新开一次作答
 *  - 作答中：接着做完并提交
 *  - 未开始：开始并作答
 * 考试不在处理范围内。
 */
async function runSingleWork(user, meta) {
  await DEPS.loginToken(user, true);
  const wj = await DEPS.callApi(user, `node/work.json?nodeId=${meta.nodeId}`);
  const raw = (wj.result && (wj.result.list || wj.result.data || wj.result)) || [];
  const list = Array.isArray(raw) ? raw : [raw];
  const one = list.find((x) => x && Number(x.id) === Number(meta.workId));
  if (!one) throw new Error('平台上找不到这份作业（workId=' + meta.workId + '）');
  if (Number(one.start) === 0) throw new Error('这份作业还没开始，不能作答');
  const endT = parseDateLoose(one.endTime);
  if (endT && endT < Date.now()) throw new Error('这份作业已过截止时间');

  const flag = Number(one.flag) || 0;
  const work = {
    courseName: String(meta.courseName || ''),
    courseId: Number(one.courseId) || Number(meta.courseId) || 0,
    nodeId: Number(meta.nodeId),
    workId: Number(meta.workId),
    title: String(one.title || '作业'),
    topicNumber: Number(one.topicNumber) || 0,
    flag,
    url: String(one.url || ''),
  };
  logLine(`${userLabel(user)} · ${work.title}：单独 AI 作答开始（${flag >= 2 ? '已提交' : flag === 1 ? '作答中' : '未开始'}）`);

  let attempts = null;
  if (flag >= 2) {
    try {
      attempts = await fetchWorkAttempts(user, work);
    } catch (e) {
      logLine(`${work.title}：作答记录读取失败（${e.message}），将尝试直接重答`);
    }
    if (attempts) {
      const total = attempts.total != null ? attempts.total : (Number(one.score) || null);
      const best = pickBestAttempt(attempts.rows);
      const seen = [best && best.score, attempts.highest].filter((v) => v != null);
      const bestScore = seen.length ? Math.max(...seen) : null;
      if (total != null && bestScore != null && bestScore >= total) {
        logLine(`${work.title}：当前最高分 ${bestScore}/${total}，已经是满分，无需重答`);
        BATCH.counts.worksTotal = 1;
        BATCH.counts.worksDone = 1;
        return;
      }
      if (!attempts.rows.length) {
        // 无法确认历史作答时宁可不作答：新开一次会消耗机会，甚至把满分作业带成未提交
        throw new Error('没有读到作答记录，无法确认上次得分，为避免浪费作答次数已停止，请稍后刷新或到平台查看');
      }
      if (total != null && bestScore != null) {
        logLine(`${work.title}：当前最高分 ${bestScore}/${total}，未满分，准备重答`);
      }
    }
  }

  let answerKey = null;
  try {
    const keyInfo = await findAnswerKey(user, work);
    answerKey = keyInfo.map;
    if (answerKey) logLine(`已找到满分答案参考（来自账号 ${keyInfo.source}），本次优先按满分答案作答`);
  } catch (e) {
    logLine('满分答案查找失败：' + e.message);
  }

  let resolvedPageUrl = '';
  let retryNote = '';
  if (flag >= 2) {
    if (!answerKey) {
      logLine(`${work.title}：没有找到满分作答记录，本次由 AI 重新作答，不保证能满分`);
      retryNote = '重要：这是重做作业，请特别仔细审题，避免重复上一次的错误。';
    }
    if (attempts) {
      const best = pickBestAttempt(attempts.rows);
      if (answerKey && best && best.recordId) {
        try {
          const items = await fetchReviewQuestions(user, work, best.recordId);
          const wrong = diffAgainstKey(items, answerKey);
          if (wrong.length) {
            for (const wq of wrong) {
              logLine(`上次第 ${wq.number} 题答错：选了「${wq.mine}」，正确应为「${wq.correct}」`);
            }
          } else {
            logLine('上次作答与满分答案一致（可能是主观题评分差异），本次按满分答案重答');
          }
        } catch (e) {
          logLine('上次作答回顾读取失败：' + e.message);
        }
      }
      const unsubmitted = attempts.rows.find((r) => r.unsubmitted && r.recordId);
      const used = attempts.rows.length;
      const freq = Number(one.frequency) || attempts.frequency || 0;
      if (unsubmitted) {
        resolvedPageUrl = unsubmitted.href;
        if (!resolvedPageUrl) {
          resolvedPageUrl = '/api/work?'
            + (work.courseId ? `courseId=${work.courseId}&chapterId=0&` : '')
            + `nodeId=${work.nodeId}&workId=${work.workId}&recordId=${unsubmitted.recordId}`;
        }
        logLine(`${work.title}：继续第 ${unsubmitted.attempt} 次未提交的作答，完成后自动提交`);
      } else if (freq && used >= freq) {
        throw new Error(`作答次数已用完（${used}/${freq}），无法重答`);
      } else {
        logLine(`${work.title}：将开始第 ${used + 1} 次作答（共 ${freq || '?'} 次机会）`);
      }
    }
  } else if (flag === 1) {
    logLine(`${work.title}：检测到未提交的作答，将接着做完并提交`);
  }

  const result = await runWork(user, Object.assign({}, work, {
    resolvedPageUrl,
    answerKey,
    retryNote,
  }), 1, 1);

  if (result && result.submitted) {
    try {
      const after = await fetchWorkAttempts(user, work);
      const best = pickBestAttempt(after.rows);
      const sc = best ? best.score : after.highest;
      const total = after.total != null ? after.total : (Number(one.score) || null);
      if (sc != null) {
        const full = total != null && sc >= total;
        logLine(`${work.title}：作答完成，当前最高分 ${sc}${total != null ? '/' + total : ''}${full ? '（满分）' : ''}`);
      }
    } catch (e) { /* 分数查询失败不影响已提交结果 */ }
  }
}

function startSingleWork(opts) {
  if (BATCH.running) throw new Error('自动写作业已经在运行，请等它结束后再单独作答');
  const s = loadSettings();
  if (!s.endpoint || !s.apiKey || !s.model) throw new Error('请先在面板填写并保存 AI 接口地址、模型和 API Key');

  const username = String((opts && opts.username) || '').trim();
  const base = String((opts && opts.base) || '').trim().replace(/\/+$/, '');
  const nodeId = Number(opts && opts.nodeId) || 0;
  const workId = Number(opts && opts.workId) || 0;
  if (!username || !nodeId || !workId) throw new Error('缺少 username / nodeId / workId');

  const users = configuredUsers();
  const user = users.find((u) => String(u.username || '').trim() === username && (!base || DEPS.baseOf(u) === base))
    || users.find((u) => String(u.username || '').trim() === username);
  if (!user) throw new Error('配置里找不到账号 ' + username);

  BATCH.running = true;
  BATCH.stopRequested = false;
  BATCH.mode = 'work';
  BATCH.startedAt = new Date().toISOString();
  BATCH.finishedAt = null;
  BATCH.current = null;
  BATCH.lastError = null;
  BATCH.counts = { users: 1, usersDone: 0, worksTotal: 0, worksDone: 0, worksFailed: 0 };
  BATCH.items = [];
  BATCH.log = [];

  const meta = {
    nodeId,
    workId,
    courseId: Number(opts && opts.courseId) || 0,
    courseName: String((opts && opts.courseName) || ''),
  };
  batchPromise = runSingleWork(user, meta)
    .catch((e) => {
      BATCH.lastError = sanitize(e.message);
      if (!BATCH.counts.worksTotal) BATCH.counts.worksTotal = 1;
      BATCH.counts.worksFailed = 1;
      logLine('单独作答失败：' + BATCH.lastError);
    })
    .finally(() => {
      BATCH.running = false;
      BATCH.stopRequested = false;
      BATCH.finishedAt = new Date().toISOString();
      BATCH.current = null;
      BATCH.counts.usersDone = 1;
      try {
        if (typeof DEPS.onBatchDone === 'function') DEPS.onBatchDone();
      } catch (e) { /* ignore */ }
    });
  return snapshot();
}

/* ------------------------------------------------------------ 单独作答考试 */

const EXAM_KEY_CACHE = new Map();
const EXAM_KEY_TTL = 10 * 60 * 1000;

function examPageUrl(base, nodeId, examId, token) {
  return base + '/api/exam?nodeId=' + encodeURIComponent(nodeId)
    + '&examId=' + encodeURIComponent(examId) + '&token=' + encodeURIComponent(token);
}

/** 考试页顶部的「最终得分：<span class="bigred">60</span> 分」 */
function parseExamFinalScore(html) {
  if (!html) return null;
  let m = String(html).match(/最终得分[^<]{0,12}<\w+[^>]*>\s*([\d.]+)/);
  if (m) return Number(m[1]);
  m = String(html).match(/最终得分[^0-9]{0,20}([\d.]+)/);
  return m ? Number(m[1]) : null;
}

/** 考试倒计时：record-start-time / record-limit-time / record-now-time（秒） */
function parseExamTimer(html) {
  const src = String(html || '');
  const vals = {};
  const re = /<input\b[^>]*id="record-(start-time|limit-time|now-time)"[^>]*>/gi;
  let m;
  while ((m = re.exec(src))) {
    const a = parseAttrs(m[0]);
    const n = Number(a.value);
    vals['record-' + m[1]] = Number.isFinite(n) ? n : null;
  }
  const start = vals['record-start-time'];
  const limit = vals['record-limit-time'];
  const now = vals['record-now-time'];
  if (start == null || limit == null || now == null) return null;
  return { remainingSec: start + limit * 60 - now, limitSec: limit * 60 };
}

async function fetchExamPage(user, nodeId, examId) {
  const token = await DEPS.loginToken(user, false);
  const url = examPageUrl(DEPS.baseOf(user), nodeId, examId, token);
  const r = await DEPS.httpGetText(url);
  if (!r || r.status !== 200) throw new Error('考试页打开失败（HTTP ' + (r && r.status) + '）');
  return { url, body: r.body };
}

/**
 * 考试不能重考：只找同站其他账号已经交卷且拿到满分的同一场考试，
 * 把回顾页里选中的答案当本场答案；题型或选项对不上的题再交给 AI。
 */
async function findExamKey(user, meta) {
  const base = DEPS.baseOf(user);
  const ck = base + '|' + meta.nodeId + '|' + meta.examId;
  const hit = EXAM_KEY_CACHE.get(ck);
  if (hit && Date.now() - hit.at < EXAM_KEY_TTL) return hit.value;

  const me = String(user.username || '');
  const others = configuredUsers().filter((u) => DEPS.baseOf(u) === base && String(u.username || '') !== me);
  for (const u of [user].concat(others)) {
    try {
      const page = await fetchExamPage(u, meta.nodeId, meta.examId);
      const score = parseExamFinalScore(page.body);
      if (score == null) continue;
      const total = Number(meta.totalScore) || score;
      if (score < total) continue;
      const built = buildKeyFromQuestions(parseReviewAnswers(page.body, {}));
      if (!built.size) continue;
      const value = { map: built, source: String(u.username || ''), score, total };
      EXAM_KEY_CACHE.set(ck, { at: Date.now(), value });
      if (EXAM_KEY_CACHE.size > 100) EXAM_KEY_CACHE.clear();
      return value;
    } catch (e) { /* 换下一个账号 */ }
  }
  return { map: null, source: '', score: null, total: Number(meta.totalScore) || null };
}

async function findCourseIdForNode(user, nodeId) {
  const cj = await DEPS.callApi(user, 'course.json');
  const courses = (cj.result && (cj.result.list || cj.result.data)) || [];
  for (const c of courses) {
    try {
      const chj = await DEPS.callApi(user, `course/chapter.json?courseId=${c.id}`);
      const chapters = (chj.result && (chj.result.list || chj.result.data)) || [];
      for (const ch of chapters) {
        for (const n of (ch.nodeList || [])) {
          if (Number(n.id) === Number(nodeId)) return Number(c.id) || 0;
        }
      }
    } catch (e) { /* 换下一门课 */ }
  }
  return 0;
}

async function runSingleExam(user, meta) {
  const title = String(meta.title || '期末考试');
  const item = {
    username: String(user.username || ''),
    base_url: DEPS.baseOf(user),
    course: String(meta.courseName || ''),
    title,
    kind: 'exam',
    nodeId: Number(meta.nodeId),
    examId: Number(meta.examId),
    status: 'running',
    questionsTotal: 0,
    questionsDone: 0,
    message: '',
    startedAt: new Date().toISOString(),
  };
  BATCH.items.push(item);
  if (BATCH.items.length > 120) BATCH.items.splice(0, BATCH.items.length - 120);
  BATCH.counts.worksTotal++;
  updateCurrent({
    phase: 'starting',
    username: item.username,
    base_url: item.base_url,
    userIndex: 1,
    userTotal: 1,
    course: meta.courseName,
    workTitle: title,
    nodeId: item.nodeId,
    examId: item.examId,
    kind: 'exam',
    questionNo: 0,
    questionTotal: 0,
    label: title + ' 正在准备',
  });

  try {
    await DEPS.loginToken(user, true);
    const ej = await DEPS.callApi(user, `node/exam.json?nodeId=${item.nodeId}`);
    const raw = (ej.result && (ej.result.list || ej.result.data || ej.result)) || [];
    const list = Array.isArray(raw) ? raw : [raw];
    const one = list.find((x) => x && Number(x.id) === item.examId);
    if (!one) throw new Error('平台上找不到这场考试（examId=' + item.examId + '）');
    if (one.title) item.title = String(one.title);
    const examTitle = item.title;
    const flag = Number(one.flag) || 0;
    const totalScore = Number(one.score) || 0;
    item.questionsTotal = Number(one.topicNumber) || 0;
    updateCurrent({ workTitle: examTitle, questionTotal: item.questionsTotal });

    if (flag >= 2) throw new Error('这场考试已经交卷，不能再次作答');
    const startAt = parseDateLoose(one.startTime);
    if (flag === 0 && startAt && startAt > Date.now()) throw new Error('这场考试还没到开始时间');
    const endAt = parseDateLoose(one.endTime);
    if (endAt && endAt < Date.now()) throw new Error('这场考试已过截止时间');

    const keyInfo = await findExamKey(user, Object.assign({}, meta, { totalScore }))
      .catch(() => ({ map: null, source: '', score: null, total: totalScore }));
    const answerKey = keyInfo.map;
    if (answerKey) {
      logLine(`已找到满分答卷参考（来自账号 ${keyInfo.source}，${keyInfo.score}/${keyInfo.total}），本场按原答案作答`);
    } else if (!aiReady()) {
      throw new Error('没有找到满分答卷参考，且未配置 AI，未开始考试（不会消耗作答机会）');
    } else {
      logLine(`${examTitle}：没有找到满分答卷参考，本场由 AI 作答，不保证满分`);
    }

    if (flag === 0) {
      const base = DEPS.baseOf(user);
      let courseId = Number(meta.courseId) || 0;
      if (!courseId) courseId = await findCourseIdForNode(user, item.nodeId);
      const token = await DEPS.loginToken(user, false);
      const startUrl = base + '/api/exam/start?'
        + (courseId ? 'courseId=' + courseId + '&' : '')
        + 'nodeId=' + encodeURIComponent(item.nodeId)
        + '&examId=' + encodeURIComponent(item.examId)
        + '&token=' + encodeURIComponent(token);
      const sr = await DEPS.httpGetText(startUrl);
      if (sr && sr.status >= 400) {
        throw new Error('开始考试失败（HTTP ' + sr.status + '），请到平台确认是否已开始');
      }
      item.message = '已开始，正在作答';
      logLine(`${examTitle}：已开始作答（本场只有 1 次机会）`);
    } else {
      logLine(`${examTitle}：检测到已开始的作答，接着答完并交卷`);
    }

    let page = null;
    let questions = [];
    for (let i = 0; i < 3; i++) {
      page = await fetchExamPage(user, item.nodeId, item.examId);
      questions = parseWorkPage(page.body, { pageUrl: page.url });
      if (questions.length) break;
      await sleep(800);
    }
    if (!questions.length) {
      throw new Error('考试页没有解析到题目，可能已经开始但页面异常，请到平台查看');
    }

    const timer = parseExamTimer(page.body);
    if (timer) {
      if (timer.remainingSec <= 60) {
        throw new Error('考试剩余时间不足 1 分钟，为避免无效作答已停止，请到平台查看');
      }
      if (timer.remainingSec < 10 * 60) {
        logLine(`${examTitle}：剩余约 ${Math.floor(timer.remainingSec / 60)} 分钟，将尽快作答`);
      }
    }

    item.questionsTotal = questions.length;
    updateCurrent({ phase: 'solving', questionTotal: questions.length, questionNo: 0, label: examTitle + ' 准备答题' });
    logLine(`${userLabel(user)} · ${meta.courseName} · ${examTitle}：共 ${questions.length} 题，开始作答`);

    const solved = new Map();
    let failed = 0;
    let saved = 0;
    let keyUsed = 0;

    for (let i = 0; i < questions.length; i++) {
      if (BATCH.stopRequested) {
        item.status = 'failed';
        item.message = `已停止，已保存 ${saved}/${questions.length}，未交卷`;
        return { submitted: false, questionsDone: saved, questionsTotal: questions.length };
      }
      const q = questions[i];
      updateCurrent({ phase: 'solving', questionNo: i + 1, questionTotal: questions.length });
      let answer = answerKey ? answerFromKey(q, answerKey) : null;
      if (answer) keyUsed++;
      if (!answer) {
        try {
          answer = await solveQuestion(q, { courseName: meta.courseName, workTitle: examTitle });
        } catch (e) {
          failed++;
          logLine(`${examTitle} 第 ${i + 1} 题未作答：${e.message}`);
          continue;
        }
      }
      try {
        const ret = await saveQuestion(user, q, answer, 0);
        if (!ret || ret.status !== true) {
          throw new Error((ret && ret.msg) || '平台未返回成功');
        }
        saved++;
        solved.set(q.index, answer);
        item.questionsDone = saved;
        updateCurrent({ phase: 'saving', questionNo: i + 1, questionTotal: questions.length, saved });
      } catch (e) {
        failed++;
        logLine(`${examTitle} 第 ${i + 1} 题保存失败：${e.message}`);
      }
    }

    if (keyUsed) logLine(`${examTitle}：${keyUsed}/${questions.length} 题按满分答卷作答`);

    if (failed > 0 || saved < questions.length) {
      item.status = 'failed';
      item.message = `有 ${failed} 题失败，已保存 ${saved}/${questions.length}，未交卷`;
      BATCH.counts.worksFailed++;
      logLine(`${examTitle}：${item.message}`);
      return { submitted: false, questionsDone: saved, questionsTotal: questions.length };
    }
    if (BATCH.stopRequested) {
      item.status = 'failed';
      item.message = '已停止（未交卷）';
      return { submitted: false, questionsDone: saved, questionsTotal: questions.length };
    }

    const last = questions[questions.length - 1];
    updateCurrent({ phase: 'submitting', questionNo: questions.length, questionTotal: questions.length });
    const ret = await saveQuestion(user, last, solved.get(last.index), 1);
    if (!ret || ret.status !== true) {
      throw new Error('交卷失败：' + ((ret && ret.msg) || '平台未返回成功'));
    }
    if (!ret.result || !truthy(ret.result.finish)) {
      item.status = 'failed';
      item.message = '交卷请求已发送，但平台未确认完成，请到平台核对';
      BATCH.counts.worksFailed++;
      logLine(`${examTitle}：${item.message}`);
      return { submitted: false, questionsDone: saved, questionsTotal: questions.length };
    }

    await sleep(800);
    let finalScore = null;
    try {
      finalScore = parseExamFinalScore((await fetchExamPage(user, item.nodeId, item.examId)).body);
    } catch (e) { /* 分数查询失败不影响已交卷结果 */ }

    const scoreText = finalScore != null
      ? `，最终得分 ${finalScore}${totalScore ? '/' + totalScore : ''}`
      : '，分数暂未显示';
    item.status = 'done';
    item.message = '已交卷' + scoreText;
    BATCH.counts.worksDone++;
    logLine(`${examTitle}：已交卷` + scoreText);
    return { submitted: true, questionsDone: saved, questionsTotal: questions.length, score: finalScore };
  } catch (e) {
    item.status = 'failed';
    item.message = sanitize(e.message);
    BATCH.counts.worksFailed++;
    logLine(`${item.title} 处理失败：${item.message}`);
    return { submitted: false, error: item.message };
  }
}

function startSingleExam(opts) {
  if (BATCH.running) throw new Error('已有自动答题任务在运行，请等它结束后再试');
  if (!opts || opts.confirm !== true) {
    throw new Error('开始考试会消耗作答机会，需要确认后才能执行');
  }
  const username = String(opts.username || '').trim();
  const base = String(opts.base || '').trim().replace(/\/+$/, '');
  const nodeId = Number(opts.nodeId) || 0;
  const examId = Number(opts.examId) || 0;
  const courseId = Number(opts.courseId) || 0;
  if (!username || !nodeId || !examId) throw new Error('缺少 username / nodeId / examId');

  const users = configuredUsers();
  const user = users.find((u) => String(u.username || '').trim() === username && (!base || DEPS.baseOf(u) === base))
    || users.find((u) => String(u.username || '').trim() === username);
  if (!user) throw new Error('配置里找不到账号 ' + username);

  BATCH.running = true;
  BATCH.stopRequested = false;
  BATCH.mode = 'exam';
  BATCH.startedAt = new Date().toISOString();
  BATCH.finishedAt = null;
  BATCH.current = null;
  BATCH.lastError = null;
  BATCH.counts = { users: 1, usersDone: 0, worksTotal: 0, worksDone: 0, worksFailed: 0 };
  BATCH.items = [];
  BATCH.log = [];

  const meta = {
    nodeId,
    examId,
    courseId,
    courseName: String(opts.courseName || ''),
    title: String(opts.title || '期末考试'),
  };
  batchPromise = runSingleExam(user, meta)
    .catch((e) => {
      BATCH.lastError = sanitize(e.message);
      if (!BATCH.counts.worksTotal) BATCH.counts.worksTotal = 1;
      BATCH.counts.worksFailed = 1;
      logLine('考试作答失败：' + BATCH.lastError);
    })
    .finally(() => {
      BATCH.running = false;
      BATCH.stopRequested = false;
      BATCH.finishedAt = new Date().toISOString();
      BATCH.current = null;
      BATCH.counts.usersDone = 1;
      try {
        if (typeof DEPS.onBatchDone === 'function') DEPS.onBatchDone();
      } catch (e) { /* ignore */ }
    });
  return snapshot();
}

/* ------------------------------------------------------------ 批量调度 */

async function collectPendingWorks(user) {
  const out = [];
  const cj = await DEPS.callApi(user, 'course.json');
  const courses = (cj.result && (cj.result.list || cj.result.data)) || [];
  for (const c of courses) {
    let chapters;
    try {
      const chj = await DEPS.callApi(user, `course/chapter.json?courseId=${c.id}`);
      chapters = (chj.result && (chj.result.list || chj.result.data)) || [];
    } catch (e) {
      logLine(`${userLabel(user)} · 课程「${c.name}」章节读取失败：${e.message}`);
      continue;
    }
    for (const ch of chapters) {
      for (const n of (ch.nodeList || [])) {
        if (!n || !n.tabWork) continue;
        let items;
        try {
          const wj = await DEPS.callApi(user, `node/work.json?nodeId=${n.id}`);
          const raw = (wj.result && (wj.result.list || wj.result.data || wj.result)) || [];
          items = Array.isArray(raw) ? raw : [raw];
        } catch (e) {
          if (!/课程已经结束|课程已结束/.test(e.message)) {
            logLine(`${userLabel(user)} · 作业节点 ${n.id} 读取失败：${e.message}`);
          }
          continue;
        }
        for (const w of items) {
          if (!w || w.id == null) continue;
          if (Number(w.start) === 0) continue;
          if (truthy(w.finish)) continue;
          // 平台的 finish 字段永远为 0，交卷状态实际看 flag：0/1=未完成，2/3=已提交
          const flag = Number(w.flag) || 0;
          if (flag >= 2) continue;
          const endT = parseDateLoose(w.endTime);
          if (endT && endT < Date.now()) continue;
          out.push({
            courseName: String(c.name || ''),
            courseId: c.id,
            nodeId: Number(n.id) || n.id,
            nodeName: String(n.name || ''),
            workId: Number(w.id),
            title: String(w.title || n.name || '作业'),
            topicNumber: Number(w.topicNumber) || 0,
            flag,
            url: String(w.url || ''),
          });
        }
      }
    }
  }
  return out;
}

async function collectPendingExams(user) {
  const out = [];
  const cj = await DEPS.callApi(user, 'course.json');
  const courses = (cj.result && (cj.result.list || cj.result.data)) || [];
  for (const c of courses) {
    let chapters;
    try {
      const chj = await DEPS.callApi(user, `course/chapter.json?courseId=${c.id}`);
      chapters = (chj.result && (chj.result.list || chj.result.data)) || [];
    } catch (e) {
      logLine(`${userLabel(user)} · 课程「${c.name}」章节读取失败：${e.message}`);
      continue;
    }
    for (const ch of chapters) {
      for (const n of (ch.nodeList || [])) {
        if (!n || !n.tabExam) continue;
        let items;
        try {
          const ej = await DEPS.callApi(user, `node/exam.json?nodeId=${n.id}`);
          const raw = (ej.result && (ej.result.list || ej.result.data || ej.result)) || [];
          items = Array.isArray(raw) ? raw : [raw];
        } catch (e) {
          if (!/课程已经结束|课程已结束/.test(e.message)) {
            logLine(`${userLabel(user)} · 考试节点 ${n.id} 读取失败：${e.message}`);
          }
          continue;
        }
        for (const x of items) {
          if (!x || x.id == null) continue;
          const flag = Number(x.flag) || 0;
          if (flag >= 2) continue;
          const endT = parseDateLoose(x.endTime);
          if (endT && endT < Date.now()) continue;
          if (flag === 0) {
            const startT = parseDateLoose(x.startTime);
            if (startT && startT > Date.now()) continue;
          }
          out.push({
            courseName: String(c.name || ''),
            courseId: Number(c.id) || 0,
            nodeId: Number(n.id) || n.id,
            examId: Number(x.id),
            title: String(x.title || n.name || '考试'),
            topicNumber: Number(x.topicNumber) || 0,
            totalScore: Number(x.score) || 0,
            started: flag >= 1,
          });
        }
      }
    }
  }
  return out;
}

async function runBatch(users) {
  try {
    BATCH.counts.users = users.length;
    logLine(`开始自动答题：共 ${users.length} 个账号。作业和期末考试都会自动作答，考试答完自动交卷。`);
    for (let ui = 0; ui < users.length; ui++) {
      if (BATCH.stopRequested) break;
      const user = users[ui];
      BATCH.current = {
        phase: 'scanning',
        username: String(user.username || ''),
        base_url: DEPS.baseOf(user),
        userIndex: ui + 1,
        userTotal: users.length,
        label: '正在扫描待做作业',
      };
      try {
        const works = await collectPendingWorks(user);
        logLine(`${userLabel(user)}：发现 ${works.length} 份待交作业`);
        for (const w of works) {
          if (BATCH.stopRequested) break;
          await runWork(user, w, ui + 1, users.length);
        }
        if (BATCH.stopRequested) break;
        const exams = await collectPendingExams(user);
        logLine(`${userLabel(user)}：发现 ${exams.length} 场待作答考试`);
        for (const e of exams) {
          if (BATCH.stopRequested) break;
          await runSingleExam(user, e);
        }
      } catch (e) {
        BATCH.lastError = sanitize(e.message);
        logLine(`${userLabel(user)} 处理失败：${BATCH.lastError}`);
      }
      BATCH.counts.usersDone++;
    }
    logLine(BATCH.stopRequested ? '已停止自动写作业' : '全部账号处理完毕');
  } catch (e) {
    BATCH.lastError = sanitize(e.message);
    logLine('批量任务失败：' + BATCH.lastError);
  } finally {
    BATCH.running = false;
    BATCH.stopRequested = false;
    BATCH.finishedAt = new Date().toISOString();
    BATCH.current = null;
    try {
      if (typeof DEPS.onBatchDone === 'function') DEPS.onBatchDone();
    } catch (e) { /* ignore */ }
  }
}

function startBatch() {
  if (BATCH.running) throw new Error('自动写作业已经在进行中');
  const s = loadSettings();
  if (!s.endpoint || !s.apiKey || !s.model) throw new Error('请先填写并保存 AI 接口地址、模型和 API Key');
  const cfg = readJsonFile(DEPS.configPath, { users: [] }) || { users: [] };
  const users = (cfg.users || []).filter((u) => u
    && String(u.username || '').trim()
    && String(u.password || '') !== ''
    && String(u.base_url || '').trim());
  if (!users.length) throw new Error('配置里没有可用账号');

  BATCH.running = true;
  BATCH.stopRequested = false;
  BATCH.mode = 'all';
  BATCH.startedAt = new Date().toISOString();
  BATCH.finishedAt = null;
  BATCH.current = null;
  BATCH.lastError = null;
  BATCH.counts = { users: users.length, usersDone: 0, worksTotal: 0, worksDone: 0, worksFailed: 0 };
  BATCH.items = [];
  BATCH.log = [];
  batchPromise = runBatch(users);
  return snapshot();
}

function stopBatch() {
  if (BATCH.running) {
    BATCH.stopRequested = true;
    logLine('已请求停止，当前题目结束后停止');
  }
  return snapshot();
}

function snapshot() {
  return {
    running: BATCH.running,
    stopRequested: BATCH.stopRequested,
    startedAt: BATCH.startedAt,
    finishedAt: BATCH.finishedAt,
    current: BATCH.current,
    counts: Object.assign({}, BATCH.counts),
    items: BATCH.items.slice(-40),
    log: BATCH.log.slice(-80),
    lastError: BATCH.lastError,
    mode: BATCH.mode,
    aiReady: aiReady(),
  };
}

/* ------------------------------------------------------------ 初始化 */

function init(deps) {
  DEPS = deps;
  SETTINGS_PATH = deps.settingsPath || path.join(path.dirname(deps.configPath), 'ai.json');
  settingsCache = null;
  loadSettings();
}

module.exports = {
  init,
  parseWorkPage,
  parseWorkAttempts,
  parseReviewAnswers,
  buildSubmitBody,
  publicSettings,
  saveSettings,
  testAIConnection,
  startBatch,
  startSingleWork,
  startSingleExam,
  stopBatch,
  snapshot,
  aiReady,
  __test: {
    parseAnswer,
    isSuspiciousMulti,
    callAI,
    runWork,
    startSingleWork,
    stemKey,
    buildKeyFromQuestions,
    answerFromKey,
    diffAgainstKey,
    findAnswerKey,
    findExamKey,
    parseExamTimer,
    parseExamFinalScore,
    startSingleExam,
    getBatch: () => BATCH,
    resetBatchForTest: () => {
      BATCH.running = false;
      BATCH.stopRequested = false;
      BATCH.current = null;
      BATCH.items = [];
      BATCH.log = [];
      BATCH.counts = { users: 0, usersDone: 0, worksTotal: 0, worksDone: 0, worksFailed: 0 };
      BATCH.lastError = null;
      BATCH.mode = 'work';
    },
  },
};