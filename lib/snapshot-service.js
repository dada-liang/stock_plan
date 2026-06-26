/* ============================================================
 * SnapshotService - 快照管理
 *
 * 职责：
 *   - 创建每日快照（同日覆盖）
 *   - 存储快照到 localStorage
 *   - 管理快照清理（90 天）
 *   - 生成快照摘要（供趋势页使用）
 *
 * 快照频率策略：
 *   - 同日覆盖：一天内多次刷新只保留最新
 *   - 跨天保留：每天一条
 *   - 手动版本：带时间戳的独立 key（暂未启用，预留）
 *
 * 历史：v0.x 同时支持 FS API 与 localStorage，2026-06-25 简化为
 *      纯 localStorage 单机版后只保留 LS 路径。
 * ========================================================= */

class SnapshotService {
  constructor(storage) {
    this.storage = storage;
  }

  /* ---------- 创建快照 ---------- */

  async createSnapshot(data, holdings, cash, trigger = 'manual') {
    const now = new Date();
    const dateStr = now.toISOString().slice(0, 10);  // YYYY-MM-DD

    const snapshot = {
      snapshot_at: now.toISOString(),
      trigger,  // 'manual' / 'auto' / 'refresh'
      total_u: holdings.reduce((s, h) => s + (h.marketU || 0), 0) + cash.reduce((s, c) => s + c.amountU, 0),
      total_cny: 0,  // 计算
      pnl_cny: 0,    // 计算
      price_cache: { ...data.price_cache },
      holdings_summary: holdings.map(h => ({
        platform: h.platform,
        ticker: h.ticker,
        qty: h.qty,
        market_u: h.marketU,
        pnl_u: h.pnlU,
      })),
      cash_summary: cash.map(c => ({
        platform: c.platform,
        amount_u: c.amountU,
      })),
    };

    snapshot.total_cny = snapshot.total_u * (data.settings.usdt_cny_rate || 0);
    snapshot.pnl_cny = snapshot.total_cny - (data.settings.principal_cny || 0);

    await this.saveSnapshotLS(dateStr, snapshot);
    return snapshot;
  }

  /* ---------- localStorage 保存（仅保留 90 天） ---------- */

  async saveSnapshotLS(dateStr, snapshot) {
    try {
      const key = `portfolio.snapshot.${dateStr}`;
      localStorage.setItem(key, JSON.stringify(snapshot));

      // 清理 90 天前的
      this.cleanupOldSnapshotsLS();
    } catch (e) {
      console.error('[Snapshot] localStorage 保存失败:', e);
      throw e;
    }
  }

  /* ---------- 清理 90 天前的快照 ---------- */

  cleanupOldSnapshotsLS() {
    const now = Date.now();
    const threshold = 90 * 24 * 60 * 60 * 1000;  // 90 天

    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && key.startsWith('portfolio.snapshot.')) {
        const dateStr = key.replace('portfolio.snapshot.', '');
        const date = new Date(dateStr);
        if (now - date.getTime() > threshold) {
          localStorage.removeItem(key);
          console.log(`[Snapshot] 清理: ${dateStr}`);
        }
      }
    }
  }

  /* ---------- 加载所有快照（用于趋势页） ---------- */

  async loadAllSnapshots() {
    return await this.loadSnapshotsLS();
  }

  async loadSnapshotsLS() {
    const snapshots = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && key.startsWith('portfolio.snapshot.')) {
        try {
          const snapshot = JSON.parse(localStorage.getItem(key));
          snapshots.push(snapshot);
        } catch (e) {
          console.warn(`[Snapshot] 解析 ${key} 失败:`, e);
        }
      }
    }

    snapshots.sort((a, b) => a.snapshot_at.localeCompare(b.snapshot_at));
    return snapshots;
  }

  /* ---------- 生成快照摘要（最近 90 天） ---------- */

  async getRecentSummary(days = 90) {
    const all = await this.loadAllSnapshots();
    const threshold = Date.now() - days * 24 * 60 * 60 * 1000;

    return all
      .filter(s => new Date(s.snapshot_at).getTime() > threshold)
      .map(s => ({
        date: s.snapshot_at.slice(0, 10),
        total_u: s.total_u,
        total_cny: s.total_cny,
        pnl_cny: s.pnl_cny,
      }));
  }
}

// 导出
window.SnapshotService = SnapshotService;
