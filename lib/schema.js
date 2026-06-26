/* ============================================================
 * Schema 定义 + 迁移机制
 *
 * 顶层结构（v1）：
 *   {
 *     schema_version: 1,
 *     meta:        { created_at, updated_at, device_id, app_version },
 *     settings:    { principal_cny, usdt_cny_rate, platforms, display, finnhub_api_key, sync },
 *                  // principal_cny 现在是 sum(capital_injections.amount_cny) 的快照
 *                  // 写入路径见 app.js 的 recompute()，禁止从 UI 直接改这个字段
 *     trades:      [ { id, datetime, platform, ticker, side, qty, price, amount_u, fee_u, note } ],
 *     cash:        [ { platform, amount_u, updated_at } ],
 *                  // 平台除了 BN / BIT，还多了一个 WALLET（待配置资产）
 *                  // 每次追加本金默认进 WALLET，再通过快调"跨平台互转"挪到 BN / BIT
 *     capital_injections: [
 *       { id, date, amount_cny, rate_at_time, amount_u, note }
 *     ],                                                    // v14 新增：本金分次追加流水
 *     manual_prices: [ { platform, ticker, price_u, updated_at, note } ],
 *     ticker_meta: { TICKER: { name_cn, industry, logo } },
 *     price_cache: { TICKER: { price_u, prev_close_u, updated_at, source } },
 *                  // prev_close_u v14 新增：上一交易日收盘价（Finnhub /quote 的 pc 字段）
 *     snapshots_recent: [ { date, total_u, total_cny, pnl_cny } ]   // 移动端用
 *   }
 * ========================================================= */

const CURRENT_SCHEMA_VERSION = 1;
const APP_VERSION = '0.2.0';

/* ---------- 默认值 ---------- */

function makeDeviceId() {
  const ua = navigator.userAgent;
  let kind = 'web';
  if (/Windows/.test(ua))      kind = 'win';
  else if (/Macintosh/.test(ua)) kind = 'mac';
  else if (/iPad/.test(ua))      kind = 'ipad';
  else if (/iPhone/.test(ua))    kind = 'iphone';
  else if (/Android/.test(ua))   kind = 'android';
  const rand = Math.random().toString(36).slice(2, 6);
  return `${kind}-${rand}`;
}

function nowIso() {
  return new Date().toISOString();
}

const DEFAULT_PLATFORMS = [
  { id: 'BN',     name: 'Binance',  fee_buy: 0.001, fee_sell: 0.001, color: '#1F3864' },
  { id: 'BIT',    name: 'Bitget',   fee_buy: 0.001, fee_sell: 0.001, color: '#C55A11' },
  // v14：本金追加默认进的"待配置资产"平台。0 手续费，纯现金占位。
  { id: 'WALLET', name: '待配置',   fee_buy: 0,     fee_sell: 0,     color: '#5B9BD5' },
];

const DEFAULT_TICKER_META = {
  GOOG: { name_cn: '谷歌-C',                  industry: '科技', logo: '' },
  DRAM: { name_cn: 'Roundhill Memory ETF',    industry: 'ETF',  logo: '' },
  VOO:  { name_cn: 'Vanguard S&P 500 ETF',    industry: 'ETF',  logo: '' },
  INTC: { name_cn: '英特尔',                  industry: '科技', logo: '' },
  MRVL: { name_cn: '迈威尔科技',              industry: '科技', logo: '' },
  SPCH: { name_cn: '2倍做多 SpaceX ETF',      industry: 'ETF',  logo: '' },
};

function createEmptyData() {
  return {
    schema_version: CURRENT_SCHEMA_VERSION,
    meta: {
      created_at: nowIso(),
      updated_at: nowIso(),
      device_id:  makeDeviceId(),
      app_version: APP_VERSION,
    },
    settings: {
      // v14：principal_cny 改成 capital_injections 累加的派生值，
      // 这里保留字段是为了快照 / 旧代码读取兼容，写入时由 app 同步更新。
      // 空账本默认 0 — 由用户点 KPI 卡 1 追加第一笔。
      principal_cny:      0,
      usdt_cny_rate:      6.78,
      rate_auto_refresh:  false,
      platforms:          DEFAULT_PLATFORMS.slice(),
      display: {
        currency_default: 'USD',
        privacy_mode:     false,
        dark_mode:        false,
        decimal_u:        2,
        decimal_cny:      2,
      },
      finnhub_api_key: '',
      sync: {
        enabled:            false,
        github_pat:         '',
        gist_id:            '',
        encryption_enabled: true,
      },
    },
    trades:           [],
    cash:             [],
    // v14：本金流水。每笔 { id, date, amount_cny, rate_at_time, amount_u, note }
    // 累加得到 settings.principal_cny；追加时同步把 amount_u 加到 WALLET 现金行
    capital_injections: [],
    manual_prices:    [],
    ticker_meta:      { ...DEFAULT_TICKER_META },
    price_cache:      {},
    snapshots_recent: [],
  };
}

/* ---------- 迁移 ---------- */

const MIGRATIONS = {
  // 1: 初始版本，无前置迁移
  1: (data) => data,
  // 未来加字段时：
  // 2: (data) => { data.foo = []; return data; },
};

function migrate(data) {
  if (!data || typeof data !== 'object') {
    return createEmptyData();
  }
  if (typeof data.schema_version !== 'number') {
    data.schema_version = 1;
  }
  while (data.schema_version < CURRENT_SCHEMA_VERSION) {
    const next = data.schema_version + 1;
    const step = MIGRATIONS[next];
    if (!step) {
      throw new Error(`缺少迁移步骤 v${data.schema_version} → v${next}`);
    }
    data = step(data);
    data.schema_version = next;
  }
  // 补齐缺失字段（容错：旧数据可能字段不全）
  data.meta              = data.meta              || {};
  data.settings          = data.settings          || createEmptyData().settings;
  data.settings.display  = data.settings.display  || createEmptyData().settings.display;
  data.settings.sync     = data.settings.sync     || createEmptyData().settings.sync;
  data.settings.platforms= data.settings.platforms|| DEFAULT_PLATFORMS.slice();
  data.trades            = Array.isArray(data.trades)         ? data.trades         : [];
  data.cash              = Array.isArray(data.cash)           ? data.cash           : [];
  data.manual_prices     = Array.isArray(data.manual_prices)  ? data.manual_prices  : [];
  data.ticker_meta       = data.ticker_meta || {};
  data.price_cache       = data.price_cache || {};
  data.snapshots_recent  = Array.isArray(data.snapshots_recent)? data.snapshots_recent : [];

  // v14：capital_injections 字段补齐 + 旧 principal_cny 一次性迁移
  // 旧账本只有标量 settings.principal_cny，没有 capital_injections 数组。
  // 第一次加载时把标量包成一条流水（rate 用当时的 usdt_cny_rate）。
  if (!Array.isArray(data.capital_injections)) {
    data.capital_injections = [];
  }
  if (data.capital_injections.length === 0
      && data.settings.principal_cny > 0
      && data.settings.usdt_cny_rate > 0) {
    const rate = data.settings.usdt_cny_rate;
    const amountCny = data.settings.principal_cny;
    data.capital_injections.push({
      id: `cap_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      date: (data.meta && data.meta.created_at) || nowIso(),
      amount_cny:   amountCny,
      rate_at_time: rate,
      amount_u:     amountCny / rate,
      note: '迁移自旧 principal_cny 标量',
    });
  }
  // 同步 principal_cny = sum(amount_cny)，保持向后兼容（快照写入仍读这个字段）
  data.settings.principal_cny = data.capital_injections.reduce(
    (s, x) => s + (x.amount_cny || 0), 0,
  );

  return data;
}

/* ---------- 校验 ---------- */

function validateTrade(t) {
  const errs = [];
  if (!t.id || typeof t.id !== 'string') errs.push('id 缺失');
  if (!t.datetime) errs.push('datetime 缺失');
  if (!t.platform) errs.push('platform 缺失');
  if (!t.ticker)   errs.push('ticker 缺失');
  if (!['buy', 'sell', 'dividend', 'fee_adjust', 'capital_in'].includes(t.side)) {
    errs.push(`side 非法: ${t.side}`);
  }
  if (t.side === 'buy' || t.side === 'sell') {
    if (!(t.qty > 0))   errs.push('qty 必须 > 0');
    if (!(t.price > 0)) errs.push('price 必须 > 0');
  }
  if (t.side === 'capital_in') {
    if (!(t.amount_u > 0)) errs.push('amount_u 必须 > 0');
  }
  if (t.fee_u != null && t.fee_u < 0) errs.push('fee_u 必须 ≥ 0');
  return errs;
}

function validateCash(c) {
  const errs = [];
  if (!c.platform) errs.push('platform 缺失');
  if (c.amount_u == null || c.amount_u < 0) errs.push('amount_u 必须 ≥ 0');
  return errs;
}

function validateData(data) {
  const errs = [];
  if (data.schema_version !== CURRENT_SCHEMA_VERSION) {
    errs.push(`schema_version 不匹配：${data.schema_version} vs ${CURRENT_SCHEMA_VERSION}`);
  }
  if (!(data.settings.principal_cny >= 0)) errs.push('principal_cny 必须 ≥ 0');
  if (!(data.settings.usdt_cny_rate > 0)) errs.push('usdt_cny_rate 必须 > 0');
  if (!Array.isArray(data.capital_injections)) {
    errs.push('capital_injections 必须是数组');
  } else {
    data.capital_injections.forEach((c, i) => {
      if (!c.id) errs.push(`capital_injections[${i}].id 缺失`);
      if (!c.date) errs.push(`capital_injections[${i}].date 缺失`);
      if (!(c.amount_cny > 0)) errs.push(`capital_injections[${i}].amount_cny 必须 > 0`);
      if (!(c.rate_at_time > 0)) errs.push(`capital_injections[${i}].rate_at_time 必须 > 0`);
    });
  }
  data.trades.forEach((t, i) => {
    const te = validateTrade(t);
    if (te.length) errs.push(`trades[${i}]: ${te.join(', ')}`);
  });
  data.cash.forEach((c, i) => {
    const ce = validateCash(c);
    if (ce.length) errs.push(`cash[${i}]: ${ce.join(', ')}`);
  });
  return errs;
}

/* ---------- ID 生成 ---------- */

function newTradeId() {
  return `trade_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
}

function newInjectionId() {
  return `inj_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
}

/* ---------- 导入文件识别 ----------
 * 检测一个 parse 后的 JSON 是否长得像 portfolio data。
 * migrate() 容错很强，遇到不相干的 JSON 也会"补全"成空账本，
 * 用户会看到"导入成功但数据全空"的诡异现象。这里在 migrate 前先识别。
 *
 * 返回 { ok: true } 或 { ok: false, reason: '...' }
 *
 * 识别规则（满足任一即认为是 portfolio data）：
 *   1. 顶层有 schema_version 字段
 *   2. 顶层同时有 trades / cash 两个数组
 *   3. 顶层有 settings 且 settings 里有 principal_cny
 * ========================================================= */
function looksLikePortfolioData(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: '不是合法的 JSON 对象' };
  }
  if (typeof raw.schema_version === 'number') return { ok: true };
  if (Array.isArray(raw.trades) && Array.isArray(raw.cash)) return { ok: true };
  if (raw.settings && typeof raw.settings.principal_cny === 'number') return { ok: true };

  // 给出针对性提示：如果看起来是 excel-dump.json（按 sheet 名分组的二维数组）
  const keys = Object.keys(raw);
  const looksLikeExcelDump = keys.length > 0
    && keys.every(k => Array.isArray(raw[k]) && raw[k].every(row => Array.isArray(row)));
  if (looksLikeExcelDump) {
    return {
      ok: false,
      reason: '检测到 Excel 原始 dump（每个工作表一个二维数组）。请改用 data-seed.json（由 excel_to_json.py 生成的 schema 格式）',
    };
  }
  return {
    ok: false,
    reason: '不是 portfolio 数据格式。需要顶层包含 schema_version / trades+cash / settings.principal_cny 之一',
  };
}

/* ---------- 导出（挂到全局，避免 ES Module 依赖） ---------- */

window.Schema = {
  CURRENT_VERSION: CURRENT_SCHEMA_VERSION,
  APP_VERSION,
  DEFAULT_PLATFORMS,
  DEFAULT_TICKER_META,
  createEmptyData,
  migrate,
  validateData,
  validateTrade,
  validateCash,
  newTradeId,
  newInjectionId,
  nowIso,
  looksLikePortfolioData,
};
