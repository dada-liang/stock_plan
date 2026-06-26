/* ============================================================
 * 存储层（localStorage 单一实现）
 *
 * 历史：早期同时支持 File System Access API（写本地文件夹）+ localStorage 兜底，
 *       2026-06-25 简化版砍掉 FS API 分支，改成纯 localStorage，每个浏览器
 *       自己存自己的。导入 / 导出 JSON 是数据搬运的唯一手段。
 *
 * 公开 API（保留旧形态以避免上层重写）：
 *   const storage = await Storage.create();
 *   await storage.load()          → { data, source }
 *   await storage.save(data)      → void
 *   await storage.saveSnapshot(s) → void
 *   storage.kind                  → 'localstorage'
 *   storage.hasFolder             → true（概念不适用，永远 ready）
 *
 * 数据落地：
 *   localStorage['portfolio.data']                — 主数据
 *   localStorage['portfolio.snapshot.YYYY-MM-DD'] — 每日快照（保留 30 天）
 * ========================================================= */

const LS_KEY = 'portfolio.data';

/* ---------- 唯一实现 ---------- */

class LsStorage {
  constructor() {
    this.kind = 'localstorage';
  }

  get hasFolder() { return true; }   // 概念不适用，永远 ready

  // 这些是历史 FS 分支留下的概念，砍干净了；调用方如果还有残留可以无副作用 no-op
  async chooseFolder() { return true; }
  async tryRestoreFolder() { return true; }
  async requestPermission() { return true; }
  async forgetFolder() { localStorage.removeItem(LS_KEY); }

  async load() {
    const raw = localStorage.getItem(LS_KEY);
    if (!raw) return { data: null, source: 'ls-empty' };
    try {
      return { data: JSON.parse(raw), source: 'ls' };
    } catch (e) {
      console.error('[storage] localStorage 数据损坏:', e);
      return { data: null, source: 'ls-corrupt' };
    }
  }

  async save(data) {
    localStorage.setItem(LS_KEY, JSON.stringify(data));
  }

  async saveSnapshot(snapshot) {
    // localStorage 容量有限，只保留最近 30 天到独立 key
    const date = (snapshot.snapshot_at || new Date().toISOString()).slice(0, 10);
    const key = `portfolio.snapshot.${date}`;
    try {
      localStorage.setItem(key, JSON.stringify(snapshot));
      this.pruneOldSnapshots(30);
    } catch (e) {
      console.warn('[storage] 快照写入失败（可能容量不足）:', e);
    }
  }

  pruneOldSnapshots(keepDays) {
    const prefix = 'portfolio.snapshot.';
    const cutoff = new Date(Date.now() - keepDays * 86400_000).toISOString().slice(0, 10);
    const toDelete = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(prefix)) {
        const date = k.slice(prefix.length);
        if (date < cutoff) toDelete.push(k);
      }
    }
    toDelete.forEach(k => localStorage.removeItem(k));
  }
}

/* ---------- 工厂（保留以兼容上层 await Storage.create() 写法） ---------- */

async function createStorage() {
  return new LsStorage();
}

/* ---------- 导出 ---------- */

window.Storage = {
  create: createStorage,
  LS_KEY,                              // 调试 / 抹除流程用
  LsStorage,                           // 测试和高级用法
};
