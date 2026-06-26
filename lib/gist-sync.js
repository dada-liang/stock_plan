/* ============================================================
 * GitHub Gist 同步层（Plan A，2026-06-26 重做）
 *
 * 历史：
 *   2026-06-25 删掉了原来的 sync-service.js + crypto-service.js（加密 Gist 同步），
 *               全量瘦身成 localStorage 单机版。
 *   2026-06-26 用户和朋友 2 人多设备使用，手动 JSON 互发不可持续，
 *               重新加回 Gist 同步——这次完全无加密、配置全在客户端、零服务器。
 *
 * 设计要点：
 *   1. 整个 data.json 当作单文件丢进一个 secret gist 的 portfolio-data.json
 *   2. PAT / gist_id / identity 全部"本地配置"，不进入 data 本体
 *      （所以不会随 push 暴露到 gist 给对端看到对方的 PAT）
 *   3. 冲突策略：last-write-wins，用 data.meta.updated_at 比较
 *      （Schema 里 saver 每次写盘都会刷 updated_at，所以这个时间戳很可靠）
 *   4. 启动后台拉一次：远端新 → 覆盖本地；本地新 → 反向推一次
 *      （防止上次会话最后的本地变更没推上去，下次启动被远端覆盖）
 *   5. 每次本地 save 完成后 3s 防抖 push（saver 那边给的 afterSave 钩子）
 *   6. 状态机：disabled / idle / syncing / synced / error
 *
 * 公开 API：
 *   const gs = new GistSync();
 *   gs.on(state => ...)              // 订阅状态变化
 *   await gs.testCredentials(pat)    // 校验 PAT，返回 GitHub 用户对象
 *   await gs.createGist(pat, data)   // 新建空白 gist，返回 gist_id
 *   await gs.pull(pat, gistId)       // → { data, updatedAt }
 *   await gs.push(pat, gistId, data, identity) → { updatedAt }
 *
 * GitHub API 文档：https://docs.github.com/en/rest/gists
 * PAT 权限范围：classic token 勾 `gist`；fine-grained 不支持 gist scope，
 *               只能用 classic。
 * ========================================================= */

const GIST_FILENAME = 'portfolio-data.json';
const GIST_API      = 'https://api.github.com/gists';
const USER_API      = 'https://api.github.com/user';
const ACCEPT_HEADER = 'application/vnd.github.v3+json';

class GistSync {
  constructor() {
    this.status        = 'disabled';   // disabled / idle / syncing / synced / error
    this.error         = '';
    this.lastSyncedAt  = null;
    this.listeners     = new Set();
  }

  /* ---------- 订阅状态 ---------- */
  on(fn) {
    this.listeners.add(fn);
    fn(this._snapshot());                 // 立刻给一个初始状态
    return () => this.listeners.delete(fn);
  }

  _snapshot() {
    return {
      status:       this.status,
      error:        this.error,
      lastSyncedAt: this.lastSyncedAt,
    };
  }

  _setStatus(status, error = '') {
    this.status = status;
    this.error  = error;
    if (status === 'synced') this.lastSyncedAt = Date.now();
    const snap = this._snapshot();
    this.listeners.forEach(fn => {
      try { fn(snap); } catch (e) { /* ignore listener errors */ }
    });
  }

  /* ---------- 凭据校验 ---------- */
  async testCredentials(pat) {
    if (!pat) throw new Error('PAT 不能为空');
    const r = await fetch(USER_API, {
      headers: { Authorization: `token ${pat}`, Accept: ACCEPT_HEADER },
    });
    if (r.status === 401) throw new Error('PAT 无效或已过期');
    if (r.status === 403) throw new Error('PAT 权限不足（需要 gist scope）');
    if (!r.ok)            throw new Error(`GitHub 返回 ${r.status}`);
    return r.json();
  }

  /* ---------- 新建空白 gist ---------- */
  async createGist(pat, initialData = null) {
    if (!pat) throw new Error('PAT 不能为空');
    const seed = initialData != null ? initialData : { _seed: true, created_at: new Date().toISOString() };
    const r = await fetch(GIST_API, {
      method: 'POST',
      headers: {
        Authorization: `token ${pat}`,
        Accept: ACCEPT_HEADER,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        description: 'portfolio-data (secret, do not share)',
        public: false,
        files: {
          [GIST_FILENAME]: { content: JSON.stringify(seed, null, 2) },
        },
      }),
    });
    if (!r.ok) {
      const detail = await r.text().catch(() => '');
      throw new Error(`创建 gist 失败 (${r.status}) ${detail.slice(0, 120)}`);
    }
    const gist = await r.json();
    return gist.id;
  }

  /* ---------- 拉取远端 ----------
   * 返回：
   *   { data: parsedObject | null, updatedAt: gistUpdatedAt | null }
   *   data === null  → 远端 gist 文件不存在 / 内容是种子占位
   * ========================================================= */
  async pull(pat, gistId) {
    if (!pat)    throw new Error('PAT 未配置');
    if (!gistId) throw new Error('Gist ID 未配置');
    this._setStatus('syncing');
    try {
      const r = await fetch(`${GIST_API}/${gistId}`, {
        headers: { Authorization: `token ${pat}`, Accept: ACCEPT_HEADER },
      });
      if (r.status === 404) throw new Error('Gist 不存在或当前 PAT 无权访问');
      if (!r.ok)            throw new Error(`拉取失败 (${r.status})`);
      const gist = await r.json();
      const file = gist.files && gist.files[GIST_FILENAME];
      if (!file) {
        this._setStatus('synced');
        return { data: null, updatedAt: gist.updated_at };
      }
      let content = file.content;
      // gist 文件 > 1MB 会被 API 截断，得通过 raw_url 取完整内容
      if (file.truncated && file.raw_url) {
        const raw = await fetch(file.raw_url);
        if (!raw.ok) throw new Error(`raw 拉取失败 (${raw.status})`);
        content = await raw.text();
      }
      let parsed;
      try {
        parsed = JSON.parse(content);
      } catch (e) {
        throw new Error('远端数据解析失败（JSON 格式错误）');
      }
      this._setStatus('synced');
      // 种子占位（createGist 时填的） → 视为空
      if (parsed && parsed._seed === true) {
        return { data: null, updatedAt: gist.updated_at };
      }
      return { data: parsed, updatedAt: gist.updated_at };
    } catch (e) {
      this._setStatus('error', e.message || String(e));
      throw e;
    }
  }

  /* ---------- 推送到远端 ----------
   * 在 data.meta 里塞 last_synced_by / last_synced_at（让对端能看见"谁最后改的"）
   * 这两个字段是兜底诊断字段，schema 里没硬性要求，migrate 不会动它们。
   * ========================================================= */
  async push(pat, gistId, data, identity = '') {
    if (!pat)    throw new Error('PAT 未配置');
    if (!gistId) throw new Error('Gist ID 未配置');
    if (!data)   throw new Error('数据为空');
    this._setStatus('syncing');
    try {
      const payload = JSON.parse(JSON.stringify(data));   // 深拷贝避免污染本地 Alpine 状态
      payload.meta = payload.meta || {};
      payload.meta.last_synced_by = identity || payload.meta.device_id || 'unknown';
      payload.meta.last_synced_at = new Date().toISOString();
      const r = await fetch(`${GIST_API}/${gistId}`, {
        method: 'PATCH',
        headers: {
          Authorization: `token ${pat}`,
          Accept: ACCEPT_HEADER,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          files: {
            [GIST_FILENAME]: { content: JSON.stringify(payload, null, 2) },
          },
        }),
      });
      if (r.status === 404) throw new Error('Gist 不存在或当前 PAT 无权访问');
      if (r.status === 422) throw new Error('数据格式不符（可能超过 gist 单文件 100MB 上限）');
      if (!r.ok)            throw new Error(`推送失败 (${r.status})`);
      const gist = await r.json();
      this._setStatus('synced');
      return { updatedAt: gist.updated_at };
    } catch (e) {
      this._setStatus('error', e.message || String(e));
      throw e;
    }
  }
}

window.GistSync = GistSync;
