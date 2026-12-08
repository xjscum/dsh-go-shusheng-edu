// local-quota：书生·端砚 账号池 + 额度监控 + 自动切 key
//
// 数据来源：
//   /root/.dsh/accounts.json    账号池 {phone, jwt, apiKey}
//   https://discovery.intern-ai.org.cn/api/tokenplan/v1/credits/balance
// 切 key：
//   直接改 /root/.dsh/.credentials.yaml 的 refs.CUSTOM_DISCOVERY_API_INTERN_AI_API_KEY
//   （DSH 的凭证文件被 chokidar 监听，外部写入会热发布，不用重启引擎）
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
// 设置页的 schema 用 DSH 自带的 schemastery。
// 用动态 import + 兜底：从插件目录静态 import 解析不到（profile 里没有 @deepseek-ai），
// 整个插件会加载失败（2026-12-02 实测 z is not defined）；解析不到就只放弃设置页。
// 用同步 require 拿 schemastery：原来写的顶层 await import 会拖慢模块加载，
// App 在这期间请求面板数据 → 报「插件没有及时响应 /runtime/quota」（2026-12-02 实测）。
import { createRequire } from 'node:module'
let z = null
try {
  const _req = createRequire(import.meta.url)
  for (const _spec of ['@deepseek-ai/schemastery',
                       '/opt/dsh/node_modules/@deepseek-ai/schemastery/lib/index.cjs']) {
    try {
      const _m = _req(_spec)
      const _cand = _m && (_m.default || _m)
      if (_cand && typeof _cand.object === 'function') { z = _cand; break }
    } catch (_) { /* 换下一个候选 */ }
  }
} catch (_) { z = null }

export const name = 'dsh-go-shusheng-edu'

const HOME = os.homedir()
const POOL = path.join(HOME, '.dsh', 'accounts.json')
const STATUS = path.join(HOME, '.dsh', 'quota_status.json')
const LOG = path.join(HOME, '.dsh', 'quota_switch.log')
const HISTORY = path.join(HOME, '.dsh', 'quota_history.jsonl')
const REMOVED = path.join(HOME, '.dsh', 'accounts_removed.json')
const CRED = path.join(HOME, '.dsh', '.credentials.yaml')
const KEY_REF = 'CUSTOM_DISCOVERY_API_INTERN_AI_API_KEY'
const API = 'https://discovery.intern-ai.org.cn/api/tokenplan/v1/credits/balance'
const API_KEYS = 'https://discovery.intern-ai.org.cn/api/tokenplan/v1/keys'

const MAX_ROWS = 5                // 一页显示几行
const PAGE_SIZE = 5
let poolPage = 0                  // 当前页码（0 起）
let trashPage = 0                 // 回收站页码（0 起）
const TRASH_PAGE = 5

// ★可配置项（插件详情页「设置」里的 Config schema，2026-12-02 加）
//   这里是默认值，apply(ctx, config) 会用用户配置覆盖。
const CFG = {
  autoSwitch: true,
  lowRatio: 0.10,          // 余额或 5h 剩余低于该比例就切
  activeCheckMs: 60 * 1000,
  otherCheckMs: 60 * 60 * 1000,
  warnDays: 2,
  stripRefreshMs: 60 * 1000,   // 胶囊（输入框上方那一行）刷新间隔
}
let WARN_DAYS = CFG.warnDays
let LOW_RATIO = CFG.lowRatio
let ACTIVE_CHECK_MS = CFG.activeCheckMs
let OTHER_CHECK_MS = CFG.otherCheckMs

export const Config = (z && z.object && z.object({
  autoSwitch: z.boolean().default(true)
    .extra('description', { zh: '自动切换', en: 'Auto switch' }),
  lowRatio: z.number().min(0.01).max(0.5).default(0.10)
    .extra('description', { zh: '切换阈值比例', en: 'Low ratio' }),
  stripRefreshMs: z.number().min(10000).max(3600000).default(60000)
    .extra('description', { zh: '胶囊刷新毫秒', en: 'Strip refresh ms' })
    .extra('placeholder', '60000'),

  activeCheckMs: z.number().min(30000).max(3600000).default(60000)
    .extra('description', { zh: '当前号检查毫秒', en: 'Active check ms' }),
  otherCheckMs: z.number().min(600000).max(86400000).default(3600000)
    .extra('description', { zh: '其他号检查毫秒', en: 'Other check ms' }),
  warnDays: z.number().min(0).max(30).default(2)
    .extra('description', { zh: '令牌提醒天数', en: 'Warn days' }),
})) || undefined

function log(msg) {
  try {
    fs.appendFileSync(LOG, new Date().toISOString() + '  ' + msg + '\n')
  } catch {}
}

function readPool() {
  try {
    const d = JSON.parse(fs.readFileSync(POOL, 'utf8'))
    return Array.isArray(d.accounts) ? d : { accounts: [] }
  } catch { return { accounts: [] } }
}

function writePool(pool) {
  fs.mkdirSync(path.dirname(POOL), { recursive: true })
  fs.writeFileSync(POOL, JSON.stringify(pool, null, 2), { mode: 0o600 })
}

// ── 回收站 ───────────────────────────────────────────────
// 删号不再真删，整条记录（含 jwt/cookie/apiKey/cache）挪到这里，随时能恢复。
// 用户要求：永久保留，不自动清理。
function readRemoved() {
  try {
    const d = JSON.parse(fs.readFileSync(REMOVED, 'utf8'))
    return Array.isArray(d.accounts) ? d : { accounts: [] }
  } catch { return { accounts: [] } }
}

function writeRemoved(trash) {
  fs.mkdirSync(path.dirname(REMOVED), { recursive: true })
  fs.writeFileSync(REMOVED, JSON.stringify(trash, null, 2), { mode: 0o600 })
}

// 把号移进回收站：保留完整记录 + 删除时间 + 删除时余额 + 7D 恢复时间
function moveToTrash(acc, why) {
  const trash = readRemoved()
  const rec = Object.assign({}, acc)
  rec.deletedAt = new Date().toISOString()
  rec.deletedReason = why || ''
  rec.creditsAtDelete = (acc.cache && acc.cache.credits) || 0
  rec.recover7At = (acc.cache && acc.cache.recover7) || ''
  // 第一次查询：删完 15 分钟后。满额的号这时就能自动回来；
  // 没恢复的会在下面被判到「7D 恢复时刻 + 15 分钟」再查。
  rec.checkAt = new Date(Date.now() + 15 * 60000).toISOString()
  rec.recovered = false
  rec.tries = 0
  // 同一个号只保留最新一条
  trash.accounts = (trash.accounts || []).filter((a) => String(a.phone) !== String(acc.phone))
  trash.accounts.push(rec)
  writeRemoved(trash)
  return rec
}

// 分页那一行后面追加的回收站提示：没号时返回空串，不显示
function trashSuffix() {
  try {
    const n = (readRemoved().accounts || []).length
    return n ? ' · 回收站' + n + '个待恢复' : ''
  } catch { return '' }
}

// 按手机号后 4 位从回收站恢复（用户明确要求用后 4 位，不用序号）
function restoreFromTrash(tail) {
  const t = String(tail || '').trim()
  if (!/^\d{4}$/.test(t)) return { ok: false, msg: '填手机号后 4 位（4 个数字）' }
  const trash = readRemoved()
  const hit = (trash.accounts || []).filter((a) => String(a.phone || '').endsWith(t))
  if (!hit.length) return { ok: false, msg: '回收站里没有尾号 ' + t + ' 的号' }
  if (hit.length > 1) return { ok: false, msg: '尾号 ' + t + ' 匹配到 ' + hit.length + ' 个号，无法确定' }
  const acc = hit[0]
  const pool = readPool()
  if ((pool.accounts || []).some((a) => String(a.phone) === String(acc.phone))) {
    return { ok: false, msg: maskPhone(acc.phone) + ' 已经在列表里了' }
  }
  const back = Object.assign({}, acc)
  delete back.deletedAt
  delete back.deletedReason
  delete back.creditsAtDelete
  delete back.recover7At
  pool.accounts.push(back)
  writePool(pool)
  trash.accounts = trash.accounts.filter((a) => String(a.phone) !== String(acc.phone))
  writeRemoved(trash)
  log('从回收站恢复 ' + acc.phone)
  return { ok: true, phone: acc.phone, rec: back }
}

// ── 回收站面板用的辅助函数（2026-12-02 加，只做 查看 / 恢复 / 彻底删除）──
function readTrashList() {
  try { return readRemoved().accounts || [] } catch { return [] }
}

// 回收站每行的状态：7 天恢复期的语义是「到点额度回满 1 万」，不是「时间到了就能恢复」。
// 所以只有余额真的回到满额附近才写「可恢复」，到点没回满就写「等回满」。
function trashRestoreText(a) {
  const credits = Number((a.creditsNow ?? a.creditsAtDelete) || 0)
  const total = Number(a.creditsTotal || 10000)
  if (credits >= 9900) return '已回满，可恢复'
  // ★2026-12-08：书生改成每月基础包，补满时间看 current_cycle.end_at，
  //   余额看 remaining_credits，两者都来自 /credits/packages。
  // 凭证过期（401）→ 直接标出来，别再等补满时间
  if (a.credExpired) return '凭证过期，需重新登录'
  // ★2026-12-08：只用月包接口给的补满时间（recoverNextAt）。
  //   recover7At 是旧「7 天窗口」的产物，已经不能代表额度补满时刻，不能再用。
  const raw = a.recoverNextAt || (a.cache && a.cache.recoverNextAt)
  if (!raw) return '补满时间待刷新'
  const txt = String(raw).replace('T', ' ').slice(5, 16)      // 12-21 00:00
  return txt + ' 补满'
}

function trashPagePatch() {
  const list = readTrashList()
  const pages = Math.max(1, Math.ceil(list.length / TRASH_PAGE))
  if (trashPage > pages - 1) trashPage = pages - 1
  if (trashPage < 0) trashPage = 0
  const from = trashPage * TRASH_PAGE
  const slice = list.slice(from, from + TRASH_PAGE)
  return {
    trashInfo: (pages > 1
      ? ((trashPage + 1) + '/' + pages + '页 · 共' + list.length + ' 个待恢复')
      : ('共 ' + list.length + ' 个待恢复')),
    trashItems: slice.map((a, i0) => {
      const i = from + i0
      const c = Number(a.creditsNow ?? a.creditsAtDelete ?? 0)
      return {
        title: (i + 1) + '. ' + maskPhone(a.phone),
        subtitle: trashRestoreText(a),
        trailing: num(c, 0) + ' 墨点',
        tone: c >= 1000 ? 'ok' : 'warn',
      }
    }),
  }
}

// 按回收站列表序号恢复（用户明确要用列表序号）
function restoreTrashByIndex(n) {
  const list = readTrashList()
  if (!Number.isFinite(n) || n < 1 || n > list.length) return { ok: false, msg: '没有第 ' + n + ' 个，填列表上的序号' }
  const acc = list[n - 1]
  const pool = readPool()
  if ((pool.accounts || []).some((a) => String(a.phone) === String(acc.phone))) {
    return { ok: false, msg: maskPhone(acc.phone) + ' 已经在账号池里了' }
  }
  const back = Object.assign({}, acc)
  // ★2026-12-08（CodeRabbit review）：恢复账号时必须清掉过期标记和月包缓存，
  //   否则这个号再进回收站时 checkTrashDue 会以为凭证还是废的，永久跳过。
  for (const k of ['deletedAt', 'deletedReason', 'creditsAtDelete', 'recover7At',
                   'recoverNextAt', 'creditsTotal', 'credExpired',
                   'checkAt', 'recovered', 'tries', 'creditsNow', 'lastCheckAt']) delete back[k]
  pool.accounts.push(back)
  writePool(pool)
  const trash = readRemoved()
  trash.accounts = (trash.accounts || []).filter((a) => String(a.phone) !== String(acc.phone))
  writeRemoved(trash)
  log('从回收站恢复 ' + acc.phone)
  return { ok: true, phone: acc.phone }
}

// 彻底删除（从回收站移走，不可恢复）
function purgeTrashByIndex(n) {
  const list = readTrashList()
  if (!Number.isFinite(n) || n < 1 || n > list.length) return { ok: false, msg: '没有第 ' + n + ' 个，填列表上的序号' }
  const acc = list[n - 1]
  const trash = readRemoved()
  trash.accounts = (trash.accounts || []).filter((a) => String(a.phone) !== String(acc.phone))
  writeRemoved(trash)
  log('彻底删除 ' + acc.phone)
  return { ok: true, phone: acc.phone }
}


// 回收站到期检测：不做常规定时轮询。
// 只在「7D 额度恢复时刻 + 15 分钟」查一次；没恢复则 1 小时后再试一次，最多 6 次。
async function checkTrashDue() {
  const trash = readRemoved()
  const list = trash.accounts || []
  if (!list.length) return
  const now = Date.now()
  let changed = false
  const keep = []
  for (const a of list) {
    // ★2026-12-08：书生已改成「每月免费基础包」（每月 21 号 00:00 补满 1 万点），
    //   原先「查满 6 次就 +7 天」的 7 天窗口逻辑已失效，删掉。
    // 凭证已过期（401）的号不再反复查，等用户重新登录再说
    if (a.credExpired) { keep.push(a); continue }
    // ★还没拿到过月包补满时间（旧数据）→ 立刻查一次，不等到期
    let due = 0
    if (!a.recoverNextAt) {
      due = 0
    } else {
      due = a.checkAt ? Date.parse(a.checkAt) : 0
      if (!due) {
        const rn = Date.parse(String(a.recoverNextAt).replace(' ', 'T') + '+08:00') || 0
        due = (rn > 0 ? rn : now) + 15 * 60000
      }
    }
    if (due && now < due) { keep.push(a); continue }
    const tok = parseToken(a.jwt || '')
    if (!tok) { keep.push(a); continue }
    try {
      const d = await query(tok)
      const c = Number((d && d.available_credits) || 0)
      a.creditsNow = c
      a.lastCheckAt = new Date().toISOString()
      // ★月包接口：余额和下次补满时刻都以它为准（usage_windows.7d 只是防刷闸门，不代表补满）
      try {
        const pk = await queryPackages(tok)
        if (pk && pk.error === 'cred_expired') {
          // 凭证过期（401）：界面直接标"凭证过期"，不再显示补满时间
          if (!a.credExpired) { a.credExpired = true; changed = true }
        } else if (pk) {
          a.credExpired = false
          if (Number.isFinite(pk.remaining)) a.creditsNow = pk.remaining
          if (Number.isFinite(pk.total) && pk.total > 0) a.creditsTotal = pk.total
          if (pk.nextAt) { a.recoverNextAt = String(pk.nextAt); changed = true }
        }
      } catch (_) {}
      // 「已恢复」= 额度回到满额 1 万墨点附近（不低于 9900）
      if (c >= 9900) {
        // 自动加回账号池，不再需要手动恢复
        const pool = readPool()
        if (!(pool.accounts || []).some((x) => String(x.phone) === String(a.phone))) {
          const back = Object.assign({}, a)
          delete back.deletedAt
          delete back.deletedReason
          delete back.creditsAtDelete
          delete back.recover7At
          delete back.checkAt
          delete back.recovered
          delete back.tries
          delete back.creditsNow
          delete back.lastCheckAt
          back.cache = (() => {
            return {
              credits: c,
              days: jwtInfo(tok).days,
              at: Math.floor(Date.now() / 1000),
            }
          })()
          pool.accounts.push(back)
          writePool(pool)
          log('回收站号额度已恢复(满额)，自动加回账号池 ' + a.phone + ' 余额 ' + c)
        } else {
          log('回收站号额度已恢复，但已在账号池中，直接清出回收站 ' + a.phone)
        }
        changed = true
        continue   // 不放入 keep → 从回收站移除
      }
      a.tries = (a.tries || 0) + 1
      const r7t = a.recover7At ? Date.parse(String(a.recover7At).replace(' ', 'T') + '+08:00') : 0
      a.checkAt = new Date(r7t > now ? r7t + 15 * 60000 : now + 3600000).toISOString()
      log('回收站号仍未恢复 ' + a.phone + ' 余额 ' + c
        + (r7t > now ? '，等 7D 恢复时刻 ' + a.recover7At : '，1 小时后再试'))
      changed = true
      keep.push(a)
    } catch (e) {
      a.tries = (a.tries || 0) + 1
      a.checkAt = new Date(now + 3600000).toISOString()
      a.lastCheckAt = new Date().toISOString()
      changed = true
      keep.push(a)
    }
  }
  if (changed) {
    trash.accounts = keep
    writeRemoved(trash)
  }
}

function parseToken(raw) {
  if (!raw) return ''
  const s = String(raw)
  const isJwt = (x) => /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(x)
  // 1) cookie 里的 uaa-token
  const m = /uaa-token=([^;,\s]+)/.exec(s)
  if (m && isJwt(m[1].trim())) return m[1].trim()
  // 2) 整段里任意 eyJ 开头的 JWT
  const j = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/.exec(s)
  if (j) return j[0]
  // 3) 就是裸 token
  const t = s.trim().replace(/^Bearer\s+/i, '')
  return isJwt(t) ? t : ''
}

function jwtInfo(tok) {
  try {
    const p = tok.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')
    const d = JSON.parse(Buffer.from(p, 'base64').toString('utf8'))
    return { phone: d.phone || '', days: Math.round(((d.exp * 1000) - Date.now()) / 86400000 * 10) / 10 }
  } catch { return { phone: '', days: -1 } }
}

function activeKey() {
  try {
    const txt = fs.readFileSync(CRED, 'utf8')
    const re = new RegExp('^\\s*' + KEY_REF + ':\\s*(\\S+)\\s*$', 'm')
    const m = re.exec(txt)
    return m ? m[1] : ''
  } catch { return '' }
}

function setActiveKey(key, why) {
  // 切完 key 立即刷新胶囊，不等它的定时器
  try {
    const txt = fs.readFileSync(CRED, 'utf8')
    fs.writeFileSync(CRED + '.bak_' + Date.now(), txt, { mode: 0o600 })
    const re = new RegExp('^(\\s*' + KEY_REF + ':)\\s*\\S+\\s*$', 'm')
    const out = re.test(txt) ? txt.replace(re, '$1 ' + key) : txt.replace(/\s*$/, '') + '\n  ' + KEY_REF + ': ' + key + '\n'
    fs.writeFileSync(CRED, out, { mode: 0o600 })
    log('切 key → ' + key.slice(0, 12) + '… 原因: ' + why)
    refreshStrip()   // 立刻把胶囊刷成新号，不等定时器
    return true
  } catch (e) {
    log('切 key 失败: ' + e.message)
    return false
  }
}

async function ensureApiKey(acc) {
  if (acc.apiKey) return acc.apiKey
  const ck = acc.cookie || ''
  const tok = parseToken(acc.jwt || '')
  if (!ck || !tok) return ''
  try {
    const r = await fetch(API_KEYS, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + tok,
        Cookie: ck,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/plain, */*',
        'Idempotency-Key': (globalThis.crypto?.randomUUID?.() || String(Date.now()) + Math.random()),
        Origin: 'https://discovery.intern-ai.org.cn',
        Referer: 'https://discovery.intern-ai.org.cn/token-plan/home?tabIndex=0',
        'User-Agent': 'Mozilla/5.0 (Linux; Android 11; Mi9 Pro 5G) AppleWebKit/537.36 Chrome/135 Mobile Safari/537.36',
      },
      body: JSON.stringify({ name: 'dsh-' + String(acc.phone || '').slice(-4) }),
    })
    const j = await r.json()
    const key = j?.data?.key
    if (key && /^sk-[0-9a-f]{32,}$/i.test(key)) {
      log('自动建 key 成功 ' + acc.phone + ' → ' + key.slice(0, 10) + '…')
      return key
    }
    log('自动建 key 失败 ' + acc.phone + ': ' + JSON.stringify(j).slice(0, 120))
  } catch (e) {
    log('自动建 key 异常 ' + acc.phone + ': ' + e.message)
  }
  return ''
}

async function backfillKeys() {
  const pool = readPool()
  let changed = false
  for (const acc of pool.accounts || []) {
    if (acc.apiKey) continue
    const k = await ensureApiKey(acc)
    if (k) { acc.apiKey = k; changed = true }
  }
  if (changed) writePool(pool)
  return changed
}

async function query(tok) {
  // 5 秒保险丝：正常 0.6 秒返回，卡住的号最多等 5 秒，不拖累其它号
  const r = await fetch(API, {
    headers: {
      Authorization: 'Bearer ' + tok,
      Accept: 'application/json',
      'User-Agent': 'Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36 Chrome/135 Mobile Safari/537.36',
    },
    signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout
      ? AbortSignal.timeout(5000) : undefined,
  })
  const j = await r.json()
  return j?.data || null
}

// ★2026-12-08：书生把「7天恢复」改成「每月免费基础包」（每月 21 号 00:00 补满 1 万点）。
//   余额和补满时间都在 /credits/packages 里，比 usage_windows.7d 那个防刷闸门准。
async function queryPackages(tok) {
  try {
    const r = await fetch('https://discovery.intern-ai.org.cn/api/tokenplan/v1/credits/packages?page=1&page_size=20', {
      headers: {
        Authorization: 'Bearer ' + tok,
        Accept: 'application/json',
        'User-Agent': 'Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36 Chrome/135 Mobile Safari/537.36',
      },
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout
        ? AbortSignal.timeout(6000) : undefined,
    })
    // fetch 对 401 不抛异常，必须显式看状态码，否则永远走不到"凭证过期"分支
    if (r && r.status === 401) return { error: 'cred_expired' }
    const j = await r.json()
    const list = (j && j.data && j.data.packages) || []
    const p = list[0] || null
    if (!p) return null
    const cc = p.current_cycle || {}
    return {
      remaining: Number(p.remaining_credits || 0),
      total: Number(p.total_credits || 0),
      nextAt: cc.end_at || '',            // 下次补满时刻（如 2026-12-21 00:00:00）
      cycleType: p.cycle_type || '',      // monthly
      remark: p.remark || '',
    }
  } catch (e) {
    const msg = String((e && e.message) || e)
    if (msg.indexOf('401') >= 0 || msg.toLowerCase().indexOf('unauthorized') >= 0) {
      return { error: 'cred_expired' }
    }
    return null
  }
}

function num(x, n = 0) {
  const v = Number(x)
  return Number.isFinite(v) ? v.toFixed(n) : '—'
}

function maskPhone(p) {
  const t = String(p || '')
  return t.length >= 8 ? t.slice(0, 3) + '****' + t.slice(-4) : t
}

function relTime(iso) {
  if (!iso) return ''
  const t = Date.parse(String(iso).replace(' ', 'T') + '+08:00')
  if (!Number.isFinite(t)) return ''
  const diff = t - Date.now()
  if (diff <= 0) return '可恢复'
  const h = diff / 3600000
  if (h < 1) return Math.max(1, Math.round(diff / 60000)) + '分钟后'
  if (h < 24) return Math.round(h) + '小时后'
  return Math.round(h / 24) + '天后'
}

function usable(r) {
  if (r.error) {
    // 仅 1~2 次失败视为波动：如果它有缓存余额，仍然可用
    if ((r.failCount || 1) < 3) return !!(r.credits && r.credits > 0)
    return false
  }
  if (!r.credits || r.credits <= 0) return false
  // ★2026-12-08：书生改成每月基础包，5h/7d 那两套防刷窗口对跑批没意义（用不完也不会卡），
  //   统一只看账户真实余额 available_credits。
  return true
}

function lowEnough(r) {
  if (!usable(r)) return true
  if (!r.credits || r.credits <= 0) return true                      // 余额归零必切
  if (LOW_RATIO <= 0) return false                                    // 阈值 0：只认归零
  const _total = Number(r.creditsTotal || 10000) || 10000
  if (r.credits / _total < LOW_RATIO) return true                     // 余额低于月包总量的阈值
  return false
}

// 额度恢复倒计时：以 7 天窗口的恢复时间为准（5h 窗口只补小额，额度耗尽时主要靠 7d 周期）
function recoverIn(iso) {
  if (!iso) return ''
  const t = Date.parse(String(iso).replace(' ', 'T') + '+08:00')
  if (!Number.isFinite(t)) return ''
  const diff = t - Date.now()
  if (diff <= 0) return '可恢复'
  const d = Math.floor(diff / 86400000)
  const h = Math.floor((diff % 86400000) / 3600000)
  if (d > 0) return d + 'D' + (h > 0 ? h + 'H' : '') + '后恢复额度'
  if (h > 0) return h + 'H后恢复额度'
  return Math.max(1, Math.round(diff / 60000)) + '分钟后恢复额度'
}

function stateText(r, isActive) {
  // ★2026-12-08：状态只保留结论词，不再挂恢复倒计时（用户要求）
  //   在用 / 快用完 / 可用 / 无额度 / 5h限额 / 令牌将过期 / 查询异常 / 凭证过期
  if (isActive) return '在用'
  if (r.error) {
    const e = String(r.error)
    const n = r.failCount || 1
    if (n < 3) return '查询波动'
    if (/A0211|token expired|token\s*过期/i.test(e)) return '凭证过期'
    return '查询异常'
  }
  if (!r.credits || r.credits <= 0) return '无额度'
  if (lowEnough(r)) return '快用完'
  if (r.days >= 0 && r.days < WARN_DAYS) return '令牌将过期'
  return '可用'
}

// 查询失败计数：连续失败才判定真异常，避免把临时限流误判成凭证过期
const failCount = new Map()
const sleep = (ms) => new Promise((res) => setTimeout(res, ms))

async function collectOne(acc) {
  const tok = parseToken(acc.jwt || '')
  const info = jwtInfo(tok)
  const r = { phone: acc.phone || info.phone || '?', days: info.days, apiKey: (acc.apiKey || '').trim() }
  if (!tok) { r.error = '未填 token'; return r }
  let d = null
  let lastErr = ''
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      d = await query(tok)
      if (d) break
      lastErr = '接口无数据'
    } catch (e) {
      lastErr = String(e.message || e).slice(0, 60)
    }
    if (attempt === 0) await sleep(2000)   // 隔 2 秒重试一次，过滤临时限流
  }
  if (!d) {
    const n = (failCount.get(r.phone) || 0) + 1
    failCount.set(r.phone, n)
    r.error = lastErr || '查询失败'
    r.failCount = n
    log('查询失败 ' + r.phone + ' 第' + n + '次: ' + r.error)
    return r
  }
  failCount.delete(r.phone)
  try {
    // ★2026-12-08：不再解析 usage_windows（5h/7d 防刷窗口对跑批没意义，已废弃），
    //   只认账户真实余额 available_credits；月包总量由 /credits/packages 补。
    r.credits = Number(d.available_credits || 0)
    // 缓存最近一次查询结果，面板打开时先渲染它，不必等网络
    try {
      const _pool = readPool()
      const _row = (_pool.accounts || []).find((x) => String(x.phone) === String(r.phone))
      if (_row) {
        _row.cache = {
          credits: r.credits,
          days: r.days,
          at: Math.floor(Date.now() / 1000),
        }
        // 查询成功说明凭证可用，清掉可能残留的过期标记（CodeRabbit review）
        if ('credExpired' in _row) delete _row.credExpired
        writePool(_pool)
      }
    } catch (e) {}
    // 余额历史：每次查询成功都追加一行，用来算「今天/这周用了多少墨点」
    // 一行一个采样点，靠相邻采样点差值算消耗，不依赖平台用量接口。
    try {
      fs.appendFileSync(HISTORY, JSON.stringify({
        t: new Date().toISOString(),
        phone: r.phone,
        credits: r.credits,
      }) + '\n')
    } catch (e) {}
  } catch (e) { r.error = String(e.message || e).slice(0, 40) }
  return r
}

async function collectAll(filter) {
  const pool = readPool()
  const accs = (pool.accounts || []).filter((a) => (filter ? filter(a) : true))
  return Promise.all(accs.map(collectOne))
}

// 读缓存当作"先渲染的假数据"：不查网络，毫秒级
function cachedRows() {
  const pool = readPool()
  return (pool.accounts || []).map((a) => {
    const c = a.cache || {}
    return {
      phone: a.phone,
      apiKey: a.apiKey,
      credits: c.credits,
      days: c.days,
      cachedAt: c.at || 0,
      fromCache: true,
    }
  })
}

// 自动切换：当前号不够用就换成池子里下一个可用的
// force=true：接口已经明确报额度错误，不再重新判断余额，直接换（否则会被
// 「余额查询显示还够」否决掉，出现「提示余额不足却不切号」）
async function maybeSwitch(force = false) {
  if (!CFG.autoSwitch) return { switched: false, reason: 'auto switch off' }
  const cur = activeKey()
  const pool = readPool()
  const all = await collectAll()
  if (!all.length) return { switched: false, reason: 'no accounts' }
  const current = all.find((r) => cur && r.apiKey && r.apiKey === cur)
  const need = force || !current || lowEnough(current)
  if (!need) return { switched: false, reason: 'current ok' }
  const next = all.find((r) => r.apiKey && r.apiKey !== cur && usable(r) && !lowEnough(r))
  if (!next) {
    log('需要切换但没有可用号')
    return { switched: false, reason: 'no spare' }
  }
  const why = (current ? '当前号额度不足' : '当前 key 不在池中') + ' → 换 ' + next.phone
  const ok = setActiveKey(next.apiKey, why)
  return { switched: ok, reason: why }
}

const snapshot = { items: [] }

// 胶囊：读缓存生成文本（与面板同源），切 key 后可立即推一次。
// ⚠ 这三个必须放在模块顶层：setActiveKey() 是顶层函数，切号后要调 refreshStrip()；
//   以前写在 apply() 内部，运行时切号会抛 "refreshStrip is not defined"，
//   导致 key 已写成功、日志却记成「切 key 失败」。
let stripEmit = null
function stripPayload() {
  const res = cachedRows()
  const cur = activeKey()
  const act = res.find((r) => cur && r.apiKey && r.apiKey === cur) || res[0]
  if (!act) return { text: '书生额度 未配置' }
  const actIdx = res.indexOf(act) + 1
  const bad = res.filter((r) => lowEnough(r)).length
  const txt = ('书生额度 ' + actIdx + '号 ·余额 ' + num(act.credits, 0) + ' 墨点').slice(0, 24)
  return { text: txt, tone: bad ? 'warn' : undefined }
}
function refreshStrip() {
  try { if (typeof stripEmit === 'function') stripEmit(stripPayload()) } catch {}
}

export function apply(ctx, config = {}) {
  // 把设置页里的值灌进运行时常量（没配就用默认）
  if (config && typeof config === 'object') {
    if (typeof config.autoSwitch === 'boolean') CFG.autoSwitch = config.autoSwitch
    if (Number.isFinite(config.lowRatio)) { CFG.lowRatio = config.lowRatio; LOW_RATIO = config.lowRatio }
    if (Number.isFinite(config.activeCheckMs)) { CFG.activeCheckMs = config.activeCheckMs; ACTIVE_CHECK_MS = config.activeCheckMs }
    if (Number.isFinite(config.otherCheckMs)) { CFG.otherCheckMs = config.otherCheckMs; OTHER_CHECK_MS = config.otherCheckMs }
    if (Number.isFinite(config.warnDays)) { CFG.warnDays = config.warnDays; WARN_DAYS = config.warnDays }
    if (Number.isFinite(config.stripRefreshMs)) { CFG.stripRefreshMs = config.stripRefreshMs }
  }
  // 会话事件流：llm/retry 里带 failure，撞到额度类错误就立刻切 key（不等定时器）
  try {
    ctx.on?.('session/event', (session, event) => {
      try {
        if (!event) return
        const KW = /quota|429|exceeded|insufficient|ratelimit|余额|额度|欠费|不足|超限/i
        if (event.type === 'turn/end') {
          // 429 quota exceeded 这类是「不可重试」的错误，DSH 直接结束这一轮，
          // 不会发 llm/retry，只认 retry 的话整个额度不足都监听不到 → 永远不切号
          const reason = (event.data && event.data.reason) || null
          if (!reason || reason.kind !== 'error') return
          const detail = JSON.stringify(reason.error || {})
          if (!KW.test(detail)) return
          log('轮次因额度错误结束，强制切换: ' + detail.slice(0, 120))
          maybeSwitch(true).catch(() => {})
          return
        }
        if (event.type !== 'llm/retry') return
        const detail = JSON.stringify(event.data || {})
        if (!KW.test(detail)) return
        log('撞到额度错误，立即切换: ' + detail.slice(0, 120))
        maybeSwitch(true).catch(() => {})
      } catch {}
    })
  } catch (e) {
    try { log('注册 session/event 监听失败: ' + e.message) } catch {}
  }

  
// 按当前页码从缓存生成面板数据（翻页时直接用 patch 推送）
function pagePatch() {
  const res = cachedRows()
  const cur = activeKey()
  const total = res.length
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE))
  if (poolPage > pages - 1) poolPage = pages - 1
  if (poolPage < 0) poolPage = 0
  const from = poolPage * PAGE_SIZE
  const slice = res.slice(from, from + PAGE_SIZE)
  return {
    pageInfo: (pages > 1
      ? ((poolPage + 1) + '/' + pages + '页 · 共' + total + '个号')
      : ('共' + total + '个号')) + trashSuffix(),
    accItems: slice.map((r, i0) => {
      const i = from + i0
      const isActive = !!(cur && r.apiKey && r.apiKey === cur)
      return {
        title: (i + 1) + '. ' + maskPhone(r.phone),
        subtitle: r.error ? ('查询失败：' + r.error)
                  : (r.apiKey ? stateText(r, isActive) : '无 API key'),
        trailing: r.error ? '-' : (num(r.credits, 0) + ' 墨点'),
        tone: r.error ? 'bad' : (lowEnough(r) ? 'warn' : 'ok'),
      }
    }),
  }
}


// 胶囊定义已提到模块顶层（见 setActiveKey 上方），这里不再重复声明

ctx.inject(['dshGo'], (ctx) => {
    let timer = null
    const tick = async () => {
      try {
        await backfillKeys()
        const res = await maybeSwitch()
        if (res.switched) log('自动切换完成: ' + res.reason)
        await checkTrashDue()   // 回收站：只在额度恢复时刻后查一次，不常规轮询
      } catch (e) { log('定时检查异常: ' + e.message) }
    }
    // 当前号 5 分钟；中间穿插整池 1 小时的全量检查
    timer = setInterval(tick, ACTIVE_CHECK_MS)
    timer.unref?.()
    const slow = setInterval(async () => { await collectAll().catch(() => {}) }, OTHER_CHECK_MS)
    slow.unref?.()
    tick()

    ctx.dshGo.strip('quota-strip', (scope, emit) => {
      stripEmit = emit
      const push = () => { try { emit(stripPayload()) } catch {} }
      push()
      // 刷新间隔可在插件设置里调（默认 60 秒）
      const timer = setInterval(push, CFG.stripRefreshMs || 60000)
      timer.unref?.()
      return () => { clearInterval(timer); stripEmit = null }
    })

    ctx.dshGo.panel('quota', {
      view: () => ({
        v: 2,
        type: 'stack',
        title: '书生额度·账号池',
        children: [
          {
            type: 'list',
            items: { $: 'data.accItems' },
          },
          {
            type: 'text',
            style: { size: 'caption' },
            tone: 'muted',
            text: { $: 'data.pageInfo' },
          },
          {
            type: 'actions',
            items: [
              { label: '◀ 上一页', action: 'prevPage' },
              { label: '下一页 ▶', action: 'nextPage' },
            ],
          },
          {
            type: 'form',
            submit: 'switchTo',
            submitLabel: '切换到此账号',
            children: [
              { type: 'textField', label: '切换到第几个号', placeholder: '填列表上的序号，如 2', bind: 'data.switchIdx', maxLength: 3, multiline: false },
            ],
          },
          {
            type: 'form',
            submit: 'del',
            submitLabel: '清除账号',
            children: [
              { type: 'textField', label: '清除第几个号', placeholder: '填列表上的序号，如 2', bind: 'data.delIdx', maxLength: 3, multiline: false },
            ],
          },
          {
            type: 'form',
            submit: 'save-token',
            submitLabel: '保存令牌',
            children: [
              { type: 'textField', label: 'uaa-token', placeholder: '粘贴整段 Cookie 自动识别', bind: 'data.token', maxLength: 2000, multiline: false },
            ],
          },
          {
            type: 'actions',
            items: [
              { label: '复制登录链接', action: 'login' },
              { label: '下载 Alook', action: 'alook' },
            ],
          },
          {
            type: 'text',
            style: { size: 'caption', align: 'center' },
            tone: 'muted',
            text: '回收站',
          },
          { type: 'list', items: { $: 'data.trashItems' } },
          { type: 'text', style: { size: 'caption' }, tone: 'muted', text: { $: 'data.trashInfo' } },
          {
            type: 'actions',
            items: [
              { label: '◀ 上一页', action: 'prevTrash' },
              { label: '下一页 ▶', action: 'nextTrash' },
            ],
          },
          {
            type: 'form',
            submit: 'restore',
            submitLabel: '恢复账号',
            children: [
              { type: 'textField', label: '要恢复的序号', placeholder: '填上面列表里的序号，如 1', bind: 'data.restoreIdx', maxLength: 3, multiline: false },
            ],
          },
          {
            type: 'form',
            submit: 'purge',
            submitLabel: '彻底删除',
            children: [
              { type: 'textField', label: '要删除的序号', placeholder: '填上面列表里的序号，如 1', bind: 'data.purgeIdx', maxLength: 3, multiline: false },
            ],
          },
          {
            type: 'text',
            tone: 'muted',
            style: { size: 'caption' },
            text: '恢复账号：把号放回账号池，余额和令牌原样保留。\n彻底删除：从回收站移走，删了就找不回来。',
          },
        ],
      }),
      data: (scope, emit) => {
        let stopped = false
        const cur = activeKey()
        const shape = (res) => {
          const data = {}
          const alerts = []
          const _n = Math.max(res.length, 1)
          for (let i = 0; i < _n; i++) {
            const r = res[i]
            if (!r) continue
            const isActive = !!(cur && r.apiKey && r.apiKey === cur)
            if (isActive) {
              if (r.error) alerts.push(`当前号查询失败：${r.error}`)
              else if (!r.credits) alerts.push('当前号墨点已用尽，将自动切换')
              else if (lowEnough(r)) alerts.push('当前号额度不足 10%，将自动切换')
              if (r.days >= 0 && r.days < WARN_DAYS) alerts.push(`当前号令牌只剩 ${r.days} 天`)
            }
          }
          const activeRow = res.find((r) => cur && r.apiKey && r.apiKey === cur)
          if (cur && !activeRow) alerts.push('当前 key 不在账号池里，建议重新粘贴 cookie')
          // 列表每行：序号+手机号 / 状态或错误 / 剩余墨点
          const _total = res.length
          const _pages = Math.max(1, Math.ceil(_total / PAGE_SIZE))
          if (poolPage > _pages - 1) poolPage = _pages - 1
          if (poolPage < 0) poolPage = 0
          const _from = poolPage * PAGE_SIZE
          const _slice = res.slice(_from, _from + PAGE_SIZE)
          data.pageInfo = (_pages > 1 ? ((poolPage + 1) + '/' + _pages + '页 · 共' + _total + '个号') : ('共' + _total + '个号')) + trashSuffix()
          data.accItems = _slice.map((r, i0) => {
            const i = _from + i0
            const isActive = !!(cur && r.apiKey && r.apiKey === cur)
            return {
              title: (i + 1) + '. ' + maskPhone(r.phone),
              subtitle: r.error
                ? ((r.failCount || 1) < 3
                    ? ('查询波动，稍后重试')
                    : (/A0211|token expired/i.test(String(r.error))
                        ? '凭证过期，请重粘 Cookie'
                        : ('查询失败：' + r.error)))

                        : (r.apiKey ? stateText(r, isActive) : '无 API key'),
              trailing: r.error ? '-' : (num(r.credits, 0) + ' 墨点'),
              tone: r.error ? 'bad' : (lowEnough(r) ? 'warn' : 'ok'),
            }
          })
          data.hint = alerts.length ? alerts.join('；') : '一切正常，当前号额度充足'
          data.tone = alerts.length ? 'warn' : 'good'
          data.textTone = alerts.length ? undefined : 'muted'
          // 回收站数据一起推给同一个界面（原独立面板已合并进来）
          try { Object.assign(data, trashPagePatch()) } catch (_) {}
          return data
        }
        try {
          emit(shape(cachedRows()))   // 只读缓存，不发任何网络请求
        } catch (e) {
          try { emit({ accItems: [], pageInfo: '读取账号池失败：' + (e && e.message || e) }) } catch {}
        }
        return () => { stopped = true }
      },
      actions: {
        login: () => ({ copy: 'https://sso.openxlab.org.cn/login', toast: '已复制登录链接，去 Alook 打开' }),
        switchTo: (scope, event) => {
          const ev = event?.value || {}
          const raw = ev.values?.['data.switchIdx'] ?? ev['data.switchIdx'] ?? ev.switchIdx
                    ?? ev.values?.switchIdx ?? ev.value ?? ''
          const n = parseInt(String(raw).trim(), 10)
          const list = readPool().accounts || []
          if (!Number.isFinite(n) || n < 1 || n > list.length) return { toast: '没有第 ' + n + ' 个号，填列表上的序号' }
          const acc = list[n - 1]
          if (!acc.apiKey) return { toast: maskPhone(acc.phone) + ' 还没有 API key，先粘 cookie 建一个' }
          const ok = setActiveKey(acc.apiKey, '手动切换')
          return ok
            ? { toast: '已切换到 ' + maskPhone(acc.phone), refresh: true }
            : { toast: '切换失败，看看引擎日志' }
        },
        del: async (scope, event) => {
          const _ev = event?.value || {}
          const raw = _ev.values?.['data.delIdx'] ?? _ev['data.delIdx'] ?? _ev.delIdx
                    ?? _ev.values?.delIdx ?? _ev.value ?? ''
          const n = parseInt(String(raw).trim(), 10)
          if (!Number.isFinite(n) || n < 1) return { toast: '请填写列表上的序号' }
          const pool = readPool()
          const list = pool.accounts || []
          if (n > list.length) return { toast: '没有第 ' + n + ' 个号' }
          try {
            fs.writeFileSync(POOL + '.bak_' + Date.now(), JSON.stringify(pool, null, 2), { mode: 0o600 })
          } catch {}
          const removed = list.splice(n - 1, 1)[0]
          writePool(pool)
          // 移入回收站（不真删），保留 jwt/cookie/apiKey，随时能按手机号后 4 位恢复
          try { moveToTrash(removed, '手动清除') } catch (e) { log('移入回收站失败: ' + e.message) }
          log('移入回收站 第 ' + n + ' 个号 ' + removed.phone)
          // 立刻重算数据并 patch，让面板直接更新，不用等 App 重取
          let patch = null
          try {
            const res = await collectAll()
            const cur2 = activeKey()
            patch = {
              accItems: res.map((r, i) => {
                const isActive = !!(cur2 && r.apiKey && r.apiKey === cur2)
                return {
                  title: (i + 1) + '. ' + maskPhone(r.phone),
                  subtitle: r.error ? ('查询失败：' + r.error)
                            : (r.apiKey ? stateText(r, isActive) : '无 API key'),
                  trailing: r.error ? '-' : (num(r.credits, 0) + ' 墨点'),
                  tone: r.error ? 'bad' : (lowEnough(r) ? 'warn' : 'ok'),
                }
              }),
            }
          } catch (e) {}
          return { toast: '已移入回收站：' + maskPhone(removed.phone) + '（满额后自动回来）', ...(patch ? { patch } : {}), refresh: true }
        },
        prevPage: () => {
          if (poolPage > 0) poolPage -= 1
          return { patch: pagePatch() }
        },
        nextPage: () => {
          const n = Math.ceil((readPool().accounts || []).length / PAGE_SIZE) || 1
          if (poolPage < n - 1) poolPage += 1
          return { patch: pagePatch() }
        },
        alook: () => ({ link: 'https://alookweb.com' }),
        prevTrash: () => { if (trashPage > 0) trashPage -= 1; return { patch: trashPagePatch() } },
        nextTrash: () => {
          const n = Math.ceil(readTrashList().length / TRASH_PAGE) || 1
          if (trashPage < n - 1) trashPage += 1
          return { patch: trashPagePatch() }
        },
        restore: (scope, event) => {
          const ev = event?.value || {}
          const raw = ev.values?.['data.restoreIdx'] ?? ev['data.restoreIdx'] ?? ev.restoreIdx ?? ''
          const r = restoreTrashByIndex(parseInt(String(raw).trim(), 10))
          if (!r.ok) return { toast: r.msg }
          return { toast: '已恢复 ' + maskPhone(r.phone) + ' 到账号池', patch: trashPagePatch(), refresh: true }
        },
        purge: (scope, event) => {
          const ev = event?.value || {}
          const raw = ev.values?.['data.purgeIdx'] ?? ev['data.purgeIdx'] ?? ev.purgeIdx ?? ''
          const r = purgeTrashByIndex(parseInt(String(raw).trim(), 10))
          if (!r.ok) return { toast: r.msg }
          return { toast: '已彻底删除 ' + maskPhone(r.phone), patch: trashPagePatch(), refresh: true }
        },
        refresh: () => ({ refresh: true }),
        'save-token': (scope, event) => {
          const ev = event?.value || {}
          // App 回传结构：{ values: { "data.token": "..." } }
          const raw = ev.values?.['data.token'] ?? ev['data.token'] ?? ev.token
                    ?? ev.values?.token ?? ev.value ?? ''
          log('save-token 收到 ' + String(raw).length + ' 字')
          const tok = parseToken(raw)
          if (!tok) return { toast: '没识别到令牌，检查一下粘贴内容' }
          const info = jwtInfo(tok)
          const pool = readPool()
          const phone = info.phone || 'unknown'
          const cookieRaw = String(raw).includes('uaa-token=') ? String(raw) : ''
          const idx = (pool.accounts || []).findIndex((a) => a.phone === phone)
          if (idx >= 0) {
            pool.accounts[idx].jwt = tok
            if (cookieRaw) pool.accounts[idx].cookie = cookieRaw
          } else {
            pool.accounts.push({ phone, jwt: tok, cookie: cookieRaw, apiKey: '', note: '' })
          }
          writePool(pool)
          log('更新令牌 ' + phone + (cookieRaw ? '（含 cookie）' : '（无 cookie，无法自动建 key）'))
          const acc = pool.accounts.find((a) => a.phone === phone)
          if (acc && !acc.apiKey && acc.cookie) {
            ensureApiKey(acc).then((k) => {
              if (!k) return
              const p2 = readPool()
              const a2 = (p2.accounts || []).find((x) => x.phone === phone)
              if (a2) { a2.apiKey = k; writePool(p2) }
              // 建完 key 立刻查一次余额写缓存，让面板刷新就能看到数字
              collectOne(readPool().accounts.find((x) => x.phone === phone) || acc).catch(() => {})
            })
          } else if (acc) {
            // 已有 key 的号：同样马上查一次，刷新后立即可见
            collectOne(acc).catch(() => {})
          }
          const hasCookie = !!(acc && acc.cookie)
          return {
            toast: `已保存 ${phone}（剩 ${info.days} 天）` + (hasCookie ? '，正在自动建 key' : '，但没带 cookie 无法建 key'),
            refresh: true,
          }
        },
      },
    })


    // ── 回收站面板（2026-12-02 加）：列表照搬账号池那套，只做 恢复 / 彻底删除 ──
  })
}
