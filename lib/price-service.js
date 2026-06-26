/* ============================================================
 * PriceService - 价格拉取与缓存
 *
 * 职责：
 *   - 从 Finnhub API 批量拉取股票价格
 *   - 内存缓存 60s（减少 API 调用）
 *   - 手动价格优先（SPCH 等平台特定标的）
 *   - 错误处理（API 挂了显示上次缓存）
 *
 * 使用：
 *   const service = new PriceService(apiKey);
 *   await service.refreshAll(tickers);
 *   const price = await service.getPrice('GOOG');
 * ========================================================= */

class PriceService {
  constructor(apiKey) {
    this.apiKey = apiKey;
    this.cache = new Map();          // 内存缓存
    this.cacheTtl = 60_000;          // 60 秒
    this.lastFetch = new Map();      // 上次拉取时间
    this.rateLimitDelay = 100;       // 限流延迟（避免并发过高）
  }

  /* ---------- 单个股票价格 ---------- */

  async getPrice(ticker, manualPrices = [], forceRefresh = false) {
    const now = Date.now();

    // 1. 手动价格最优先（SPCH 等无 API 标的）
    const manual = manualPrices.find(p => p.ticker === ticker);
    if (manual) {
      return {
        ticker,
        price_u: manual.price_u,
        source: 'manual',
        updated_at: manual.updated_at,
        success: true,
      };
    }

    // 2. 检查内存缓存（60s 内）
    const cached = this.cache.get(ticker);
    if (!forceRefresh && cached && now - cached.fetched_at < this.cacheTtl) {
      return { ...cached, success: true };
    }

    // 3. 调用 Finnhub API
    if (!this.apiKey) {
      return {
        ticker,
        price_u: cached?.price_u || 0,
        source: 'cache',
        error: 'API Key 未配置',
        success: false,
      };
    }

    try {
      const url = `https://finnhub.io/api/v1/quote?symbol=${ticker}&token=${this.apiKey}`;
      const response = await fetch(url);

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      const data = await response.json();

      // Finnhub 返回格式：{ c: 当前价, o: 开盘, h: 最高, l: 最低, pc: 昨收, dp: 涨跌幅% }
      if (!data.c || data.c === 0) {
        throw new Error('无报价数据');
      }

      const result = {
        ticker,
        price_u: data.c,
        open: data.o,
        high: data.h,
        low: data.l,
        prev_close: data.pc,
        change_pct: data.dp,
        source: 'finnhub',
        updated_at: new Date().toISOString(),
        fetched_at: now,
        success: true,
      };

      this.cache.set(ticker, result);
      this.lastFetch.set(ticker, now);
      return result;

    } catch (error) {
      console.warn(`[PriceService] 拉取 ${ticker} 失败:`, error.message);

      // 返回缓存兜底
      if (cached) {
        return {
          ...cached,
          error: error.message,
          success: false,
        };
      }

      return {
        ticker,
        price_u: 0,
        source: 'error',
        error: error.message,
        success: false,
      };
    }
  }

  /* ---------- 批量刷新 ---------- */

  async refreshAll(tickers, manualPrices = []) {
    const results = [];

    // 分批请求（避免并发过高触发限流）
    for (let i = 0; i < tickers.length; i++) {
      const ticker = tickers[i];
      const result = await this.getPrice(ticker, manualPrices, true);
      results.push(result);

      // 限流延迟（除最后一个）
      if (i < tickers.length - 1) {
        await new Promise(r => setTimeout(r, this.rateLimitDelay));
      }
    }

    return results;
  }

  /* ---------- 汇率拉取 ---------- */

  async fetchExchangeRate() {
    try {
      const url = 'https://open.er-api.com/v6/latest/USD';
      const response = await fetch(url);

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      const data = await response.json();

      if (!data.rates || !data.rates.CNY) {
        throw new Error('无汇率数据');
      }

      return {
        rate: data.rates.CNY,
        updated_at: new Date().toISOString(),
        success: true,
      };

    } catch (error) {
      console.warn('[PriceService] 拉取汇率失败:', error.message);
      return {
        rate: 0,
        error: error.message,
        success: false,
      };
    }
  }

  /* ---------- 清空缓存 ---------- */

  clearCache() {
    this.cache.clear();
    this.lastFetch.clear();
  }
}

// 导出到 window
window.PriceService = PriceService;
