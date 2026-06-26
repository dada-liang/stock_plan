/* ============================================================
 * 持仓聚合算法
 *
 * 流水即真相：当前持仓由 trades + manual_prices + price_cache 实时聚合得到，
 * 不单独存储。改了任一笔流水，全局自动重算。
 *
 * 算法：移动加权平均（WAC, Weighted Average Cost）
 *   - 买入累加：cost += qty*price + fee；qty += qty
 *   - 卖出按当前 avgCost 扣减成本，差额计入已实现盈亏
 *   - 卖光后再买等于新建（cost 已归零）
 *   - 浮点保护：qty < 1e-9 视为 0
 *
 * 关键：必须按 datetime 升序逐笔遍历，保证结果与录入顺序无关
 * ========================================================= */

/* ---------- 工具 ---------- */

function groupByKey(list, keyFn) {
  const map = new Map();
  for (const item of list) {
    const k = keyFn(item);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(item);
  }
  return map;
}

/* ---------- 单一权威实现 ---------- */

/**
 * 聚合 trades 得到当前持仓 + 已实现盈亏（按 platform_ticker 维度）。
 * @param {Array} trades  完整流水
 * @returns {{
 *   positions: Map<string, {platform, ticker, qty, cost, avgCost, realized}>,
 *   realizedByKey: Map<string, number>,
 *   soldOut: Array<{platform, ticker, realized, firstBuy, lastSell, totalBuys, totalSells}>
 * }}
 */
function aggregateTrades(trades) {
  const groups = groupByKey(trades, t => `${t.platform}_${t.ticker}`);
  const positions = new Map();
  const realizedByKey = new Map();
  const soldOut = [];

  for (const [key, list] of groups) {
    // 按时间升序，时间相同时按 id 兜底排序（保证确定性）
    list.sort((a, b) => {
      if (a.datetime !== b.datetime) return a.datetime.localeCompare(b.datetime);
      return (a.id || '').localeCompare(b.id || '');
    });

    let qty = 0;
    let cost = 0;
    let realized = 0;
    let firstBuy = null;
    let lastSell = null;
    let totalBuys = 0;
    let totalSells = 0;

    for (const t of list) {
      const fee = Number(t.fee_u) || 0;
      const tradeQty = Number(t.qty) || 0;
      const tradePrice = Number(t.price) || 0;

      if (t.side === 'buy') {
        cost += tradeQty * tradePrice + fee;
        qty  += tradeQty;
        if (!firstBuy) firstBuy = t.datetime;
        totalBuys++;
      } else if (t.side === 'sell') {
        if (qty <= 0) {
          // 异常：无持仓时卖出（数据脏） → 跳过但记录
          console.warn('[holdings] 无持仓时出现卖出:', t);
          continue;
        }
        const avgCost = cost / qty;
        const sellRevenue = tradeQty * tradePrice - fee;
        const sellCost = tradeQty * avgCost;
        realized += sellRevenue - sellCost;
        cost -= sellCost;
        qty  -= tradeQty;
        lastSell = t.datetime;
        totalSells++;
        // 浮点累计误差归零
        if (qty < 1e-9) { qty = 0; cost = 0; }
      } else if (t.side === 'dividend') {
        // 分红：现金流入，不影响持仓成本（在 cash 表反映），但累入已实现
        realized += Number(t.amount_u) || 0;
      } else if (t.side === 'fee_adjust') {
        // 两种语义（按 qty / amount_u 判断；v6 快调面板写的是前者）：
        //   A) qty != 0：修正持仓数量（不改 avgCost）
        //      - qty += tradeQty （可正可负）
        //      - cost += tradeQty * avgCost，保证均价不动
        //      - 不进 realized
        //   B) qty == 0：旧的"手续费补偿/扣减"流水
        //      - amount_u 累入 realized，不动 qty / cost
        if (tradeQty !== 0) {
          if (qty <= 0) {
            console.warn('[holdings] fee_adjust 无持仓时调整数量，跳过:', t);
            continue;
          }
          const avgCost = cost / qty;
          qty  += tradeQty;
          cost += tradeQty * avgCost;
          if (qty < 1e-9) { qty = 0; cost = 0; }
        } else {
          realized += Number(t.amount_u) || 0;
        }
      }
    }

    const [platform, ticker] = key.split('_');
    realizedByKey.set(key, realized);

    if (qty > 0) {
      positions.set(key, {
        platform, ticker, qty, cost,
        avgCost: cost / qty,
        realized,
      });
    } else if (totalBuys > 0) {
      // 历史持过但已清仓 → 进入"已卖出"
      soldOut.push({
        platform, ticker, realized,
        firstBuy, lastSell,
        totalBuys, totalSells,
      });
    }
  }

  return { positions, realizedByKey, soldOut };
}

/**
 * 给定 positions 和价格表，输出 UI 友好的 holdings 数组（含 marketU / pnl / weight）。
 * @param {Map} positions      aggregateTrades 输出
 * @param {Object} priceMap    { TICKER: priceU }
 * @param {Object} tickerMeta  { TICKER: { name_cn, industry, ... } }
 * @param {Array}  manualPrices  [{ platform, ticker, price_u }]
 * @param {Array}  cashList    [{ platform, amount_u }]
 * @param {Object} prevCloseMap  v14 新增：{ TICKER: prevCloseU }（Finnhub /quote 的 pc 字段）
 * @returns Array<holding>
 */
function buildHoldings(positions, priceMap, tickerMeta, manualPrices, cashList, prevCloseMap) {
  const manualMap = new Map();
  for (const m of manualPrices || []) {
    manualMap.set(`${m.platform}_${m.ticker}`, m.price_u);
  }

  const holdings = [];
  for (const [key, p] of positions) {
    const manual = manualMap.get(key);
    const price = manual !== undefined ? manual : (priceMap[p.ticker] ?? 0);
    // v14：昨收。手动价的标的没有"昨收"概念 → 取 priceU 退化（涨跌 0）
    const prevClose = manual !== undefined
      ? price
      : ((prevCloseMap && prevCloseMap[p.ticker]) || 0);
    const marketU = p.qty * price;
    const todayPnlU = prevClose > 0 ? (price - prevClose) * p.qty : 0;
    const todayPnlPct = prevClose > 0 ? (price - prevClose) / prevClose : 0;
    const meta = tickerMeta?.[p.ticker] || {};
    holdings.push({
      platform:    p.platform,
      ticker:      p.ticker,
      nameCn:      meta.name_cn || p.ticker,
      industry:    meta.industry || '',
      qty:         p.qty,
      avgCost:     p.avgCost,
      priceU:      price,
      prevCloseU:  prevClose,        // v14：昨收
      todayPnlU,                     // v14：今日单股盈亏（按昨收基准）
      todayPnlPct,                   // v14：今日单股涨跌%
      marketU,
      costU:       p.cost,
      pnlU:        marketU - p.cost,
      pnlPct:      p.cost > 0 ? (marketU - p.cost) / p.cost : 0,
      realizedU:   p.realized,
      manualPrice: manual !== undefined,
      isNew:       false,    // 由调用方根据 firstBuy 时间决定（7 天内算新）
    });
  }

  // 计算 weight（依赖总资产）
  const totalMarket = holdings.reduce((s, h) => s + h.marketU, 0);
  const totalCash   = (cashList || []).reduce((s, c) => s + (c.amount_u || 0), 0);
  const total = totalMarket + totalCash;
  holdings.forEach(h => { h.weight = total > 0 ? h.marketU / total : 0; });

  // 默认排序：平台 → 市值降序
  holdings.sort((a, b) => {
    if (a.platform !== b.platform) return a.platform.localeCompare(b.platform);
    return b.marketU - a.marketU;
  });

  return holdings;
}

/**
 * 标记"新增"：最早买入时间在过去 7 天内的持仓
 */
function markNewHoldings(holdings, trades, daysWindow = 7) {
  const cutoff = new Date(Date.now() - daysWindow * 86400_000).toISOString();
  // 找每只持仓的第一次买入时间
  const firstBuyMap = new Map();
  for (const t of trades) {
    if (t.side !== 'buy') continue;
    const key = `${t.platform}_${t.ticker}`;
    const prev = firstBuyMap.get(key);
    if (!prev || t.datetime < prev) firstBuyMap.set(key, t.datetime);
  }
  for (const h of holdings) {
    const first = firstBuyMap.get(`${h.platform}_${h.ticker}`);
    h.isNew = !!(first && first >= cutoff);
  }
  return holdings;
}

/* ---------- 导出 ---------- */

window.Holdings = {
  aggregateTrades,
  buildHoldings,
  markNewHoldings,
};
