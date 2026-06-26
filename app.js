/* ============================================================
 * 投资账户复核 · 应用逻辑
 *
 * 简化版（v5）：纯 localStorage 单机版，每个浏览器各存各的。
 *   - 数据从 storage 加载，落地到浏览器 localStorage
 *   - 持仓由 trades 流水实时聚合（lib/holdings.js）
 *   - 首次启动 → 向导二选一（导入 / 从零开始）
 *
 * 历史版本（v4 之前）曾包含：
 *   - File System Access API 路径（写本地文件夹）
 *   - 加密 Gist 跨设备同步（AES-256-GCM + PBKDF2）
 * 用户 2026-06-25 决定砍掉，详见 接手文档.md。
 *
 * 依赖（已在 index.html 中按顺序引入）：
 *   - lib/schema.js   →  window.Schema
 *   - lib/storage.js  →  window.Storage
 *   - lib/holdings.js →  window.Holdings
 * ========================================================= */

const TABS = [
  { id: 'holdings', label: '当前持仓', icon: 'layers' },
  { id: 'sold',     label: '已卖出',   icon: 'archive' },
  { id: 'trades',   label: '流水',     icon: 'list' },
  { id: 'trend',    label: '趋势',     icon: 'line-chart' },
  { id: 'settings', label: '设置',     icon: 'settings' },
];

/* ============================================================
 * v6 快调面板：输入语法解析
 *
 * 三种语法：
 *   "+50"     → delta 模式，目标 = base + 50
 *   "-30"     → delta 模式，目标 = base - 30
 *   "850"     → absolute 模式，目标 = 850（delta = 850 - base）
 *
 * 统一返回 { ok, mode, delta, target, error }，永不 throw / null：
 *   - 合法： { ok: true,  mode, delta, target }
 *   - 空串： { ok: false, error: '' }      上层用 empty 判断而非 ok=false
 *   - 非法： { ok: false, error: '...' }   上层用 error 提示
 *
 * 注意："+0" / "-0" / "0" 都是合法输入，但会被识别为 delta=0，
 * 上层把它当作"没改动"过滤掉，避免写出无意义的流水。
 * ========================================================= */
function parseAdjustInput(raw, base) {
  if (raw == null) return { ok: false, error: '' };
  const s = String(raw).trim();
  if (s === '') return { ok: false, error: '' };
  if (!/^[+\-]?\d+(\.\d+)?$/.test(s)) {
    return { ok: false, error: `非法输入（仅支持 +N / -N / N）` };
  }
  const num = Number(s);
  if (!Number.isFinite(num)) {
    return { ok: false, error: `非法输入` };
  }
  const baseNum = Number(base) || 0;
  if (s[0] === '+' || s[0] === '-') {
    return { ok: true, mode: 'delta', delta: num, target: baseNum + num };
  }
  return { ok: true, mode: 'absolute', delta: num - baseNum, target: num };
}

/* ============================================================
 * 持久化：把 Alpine 当前状态写回 storage
 * 采用防抖（300ms），避免频繁写盘
 *
 * v16：可选 afterSave 回调，本地落盘成功后被调用一次，
 *      GistSync 在那里挂自己的"3 秒后推送"二级防抖。
 *      回调用 try/catch 包好，远端推失败不能影响本地写入主路径。
 * ========================================================= */
function makeDebouncedSaver(storage, getDataFn, afterSave) {
  let timer = null;
  let pending = false;
  return () => {
    pending = true;
    clearTimeout(timer);
    timer = setTimeout(async () => {
      if (!pending) return;
      pending = false;
      const data = getDataFn();
      data.meta.updated_at = Schema.nowIso();
      try {
        await storage.save(data);
      } catch (e) {
        console.error('[app] 保存失败:', e);
        return;
      }
      if (typeof afterSave === 'function') {
        try { afterSave(data); } catch (e) { console.error('[app] afterSave 钩子异常:', e); }
      }
    }, 300);
  };
}

// ====================== 顶层应用工厂 ======================
function portfolioApp() {
  return {
    // ---------- UI 状态 ----------
    activeTab: 'holdings',
    tabs: TABS,
    privacyMode: false,
    darkMode: localStorage.getItem('theme') === 'dark',
    refreshing: false,
    lastRefreshAt: null,
    marketStatus: 'loading',

    // ---------- Phase 3: 添加交易弹窗状态 ----------
    showTradeModal: false,
    tradeModalMode: 'simple',  // 'simple' (模式A) / 'precise' (模式B) / 'parse' (模式C)
    tradeForm: {
      platform: 'BN',
      ticker: '',
      side: 'buy',
      amountU: '',      // 模式A：我花了多少钱
      qty: '',          // 模式B：数量
      price: '',        // 模式B：均价
      feeU: '',         // 手续费
      note: '',
      datetime: '',
      parseText: '',    // 模式C：订单文本
    },
    tradeFormError: '',
    currentPrice: 0,     // 模式A用：拉取的实时价
    autoCalcQty: 0,      // 模式A用：自动计算的数量
    editingTradeId: null, // 编辑模式时的 trade.id

    // ---------- v6 快速调整面板 ----------
    showQuickAdjustModal: false,
    quickAdjustSubmitting: false,
    quickAdjustForm: {
      cash:     { BN: '', BIT: '' },          // 每平台一个原始输入字符串（+N/-N/N）
      holdings: {},                            // { 'BN_AAPL': '-0.5', ... }
      transfer: { from: 'BN', to: 'BIT', amount: '' },
    },
    quickAdjustError: '',                           // 全局错误提示（提交时校验失败用）

    // ---------- 数据层 ----------
    storage: null,
    storageReady: false,
    data: null,                // 完整 data.json 内存副本
    showWizard: false,
    wizardStep: 'choose',      // 'choose' / 'folder' / 'import' / 'manual'
    wizardError: '',
    importHint: '',
    saver: () => {},

    // ---------- v16 GitHub Gist 同步（Plan A，无加密）----------
    // 配置项放在 localStorage（key: 'portfolio.sync.config'），不进入 data.json
    // —— 这样推送时 PAT 不会暴露到 gist 里给对端读到。
    //   identity 是身份标识（'alice' / 'bob' 任意字符串），仅用于 last_synced_by
    //   提示，不当主键，不用来鉴别"是谁"的数据。
    gistSync: null,
    syncConfig: { enabled: false, pat: '', gistId: '', identity: '' },
    syncStatus: { status: 'disabled', error: '', lastSyncedAt: null },
    syncPushTimer: null,                  // 二级防抖句柄（本地 saver 触发后 3s 再 push）
    syncBusy: false,                      // 设置页按钮统一防重
    showSyncSetupModal: false,
    syncSetupForm: { pat: '', gistId: '', identity: 'alice', mode: 'existing' }, // 'existing' / 'create'
    syncSetupError: '',
    // 启动 pull 后的冲突信息：null / { localUpdatedAt, remoteUpdatedAt, remoteData }
    syncConflict: null,


    // ---------- Phase 4: 价格服务 ----------
    priceService: null,

    // ---------- Phase 6: 快照与趋势 ----------
    snapshotService: null,
    snapshots: [],
    trendRange: 30,  // 7 / 30 / 90 / 0 (全部)
    trendChart: null,

    // ---------- 衍生：持仓（由 trades 聚合得到） ----------
    holdings: [],              // markNewHoldings 后的 holdings 数组
    soldOut: [],

    // ---------- v14 追加本金 modal 状态 ----------
    // v15：金额支持双向输入 — inputMode='cny' 时填人民币 / 'u' 时填 USDT。
    // 不再同时存两个字段，避免互相干扰；展示侧实时根据 inputMode + rate 算另一边。
    showAddCapitalModal: false,
    showCapitalHistoryModal: false,
    addCapitalForm: { inputMode: 'cny', amountCny: '', amountU: '', rate: '', note: '' },
    addCapitalError: '',

    // ---------- v15 首次启动·分步引导（"从零开始"后自动开启） ----------
    // 流程：welcome → principal（本金）→ holdings（持仓）→ done
    // 每步都能"跳过此步"，跳过 = 本步骤不写任何数据，继续走下一步。
    // 完成时一次性落盘：principal 走 capital_injections + 流水 + WALLET，
    // holdings 各行走 addTrade(buy)，由 holdings.js 聚合出持仓。
    showSetupGuide: false,
    setupStep: 'welcome',      // 'welcome' / 'principal' / 'holdings' / 'done'
    setupError: '',
    setupForm: {
      principal: { inputMode: 'cny', amountCny: '', amountU: '', rate: 7.0, note: '初始本金' },
      // 每行 mode='qty' 时填数量、mode='amount' 时填金额（金额/成本价=数量）
      // 用 mode 切换避免两个字段互相干扰
      holdings: [
        { platform: 'BN', ticker: '', avgCost: '', qty: '', amountU: '', mode: 'qty' },
      ],
    },

    // ---------- 设置代理（读 data.settings，写也回写 data） ----------
    // v14：principal_cny 改成派生值 = sum(capital_injections.amount_cny)。
    // 不再有 setter——改本金请走 openAddCapitalModal() 追加流水。
    // settings.principal_cny 字段仍保留，由 recompute() 同步写一次，给快照 / 旧代码读。
    get principalCny() {
      if (!this.data) return 0;
      const list = this.data.capital_injections;
      if (Array.isArray(list) && list.length > 0) {
        return list.reduce((s, x) => s + (x.amount_cny || 0), 0);
      }
      return this.data.settings?.principal_cny ?? 0;
    },
    get capitalInjectionsCount() {
      return this.data?.capital_injections?.length ?? 0;
    },
    get walletCashU() {
      const w = this.data?.cash?.find(c => c.platform === 'WALLET');
      return w?.amount_u ?? 0;
    },
    get walletCashCny() { return this.walletCashU * this.usdtCnyRate; },
    // 追加本金 modal 用：U 预览（amountCny / rate）
    get addCapitalPreviewU() {
      const a = parseFloat(this.addCapitalForm.amountCny);
      const r = parseFloat(this.addCapitalForm.rate);
      if (!(a > 0) || !(r > 0)) return 0;
      return a / r;
    },
    // 历史排序：日期倒序
    get capitalInjectionsList() {
      const list = this.data?.capital_injections || [];
      return list.slice().sort((a, b) => (b.date || '').localeCompare(a.date || ''));
    },
    get usdtCnyRate() { return this.data?.settings?.usdt_cny_rate ?? 0; },
    set usdtCnyRate(v) { if (this.data) { this.data.settings.usdt_cny_rate = +v; this.recomputeAndSave(); } },
    get finnhubKey() { return this.data?.settings?.finnhub_api_key ?? ''; },
    set finnhubKey(v) { if (this.data) { this.data.settings.finnhub_api_key = v; this.saver(); } },

    // ---------- 衍生：现金 ----------
    get cash() {
      if (!this.data) return [];
      return this.data.cash.map(c => ({
        platform: c.platform,
        amountU:  c.amount_u,
        label:    c.note || `${c.platform} 现金`,
      }));
    },

    // ---------- 衍生：分组 ----------
    get bnHoldings() { return this.holdings.filter(h => h.platform === 'BN'); },
    get bitHoldings() { return this.holdings.filter(h => h.platform === 'BIT'); },
    get bnCash() {
      const c = this.cash.find(c => c.platform === 'BN');
      return c || null;
    },
    get bitCash() {
      const c = this.cash.find(c => c.platform === 'BIT');
      return c || null;
    },

    // ---------- 衍生：平台聚合 ----------
    get bnTotalMarketU() {
      return this.holdings.filter(h => h.platform === 'BN').reduce((s, h) => s + (h.marketU || 0), 0);
    },
    get bitTotalMarketU() {
      return this.holdings.filter(h => h.platform === 'BIT').reduce((s, h) => s + (h.marketU || 0), 0);
    },
    get bnPnlU() {
      return this.holdings.filter(h => h.platform === 'BN').reduce((s, h) => s + h.pnlU, 0);
    },
    get bitPnlU() {
      return this.holdings.filter(h => h.platform === 'BIT').reduce((s, h) => s + h.pnlU, 0);
    },

    // ---------- KPI ----------
    get totalMarketU() { return this.holdings.reduce((s, h) => s + (h.marketU || 0), 0); },
    get totalCashU() { return this.cash.reduce((s, c) => s + (c.amountU || 0), 0); },
    get totalU() { return this.totalMarketU + this.totalCashU; },
    get totalCny() { return this.totalU * this.usdtCnyRate; },
    get pnlCny() { return this.totalCny - this.principalCny; },
    get pnlPct() { return this.principalCny ? this.pnlCny / this.principalCny : 0; },
    get totalPnlU() { return this.holdings.reduce((s, h) => s + h.pnlU, 0); },
    get totalRealizedU() { return this.soldOut.reduce((s, item) => s + item.realized, 0); },

    // ---------- 状态文本 ----------
    get marketStatusText() {
      const map = { open: '开盘中', closed: '已收盘', premarket: '盘前', aftermarket: '盘后', loading: '加载中' };
      return map[this.marketStatus] || '';
    },
    get lastUpdate() {
      if (!this.lastRefreshAt) return '尚未刷新';
      const diff = Math.floor((Date.now() - this.lastRefreshAt) / 1000);
      if (diff < 60) return '刚刚';
      if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
      if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
      return new Date(this.lastRefreshAt).toLocaleString('zh-CN', {
        month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
      });
    },

    get storageHint() {
      return '浏览器本地存储';
    },

    // ============================================================
    // 初始化
    // ============================================================
    async init() {
      this.marketStatus = this.computeMarketStatus();
      setInterval(() => { this.marketStatus = this.computeMarketStatus(); }, 60_000);

      // 主题
      this.$watch('darkMode', (v) => {
        localStorage.setItem('theme', v ? 'dark' : 'light');
        document.documentElement.classList.toggle('dark', v);
      });
      document.documentElement.classList.toggle('dark', this.darkMode);

      // Tab / 模式切换后重画图标
      const rerender = () => this.$nextTick(() => this.renderIcons());
      this.$watch('activeTab',   rerender);
      this.$watch('privacyMode', rerender);
      this.$watch('darkMode',    rerender);
      this.$watch('showWizard',  rerender);
      this.$watch('wizardStep',  rerender);

      // 2026-06-26：彻底砍掉 PWA 缓存。
      // 老用户浏览器里可能还残留着 portfolio-v1..v11 的 SW，需要主动 unregister
      // 并清空所有 caches，否则他们永远拿到旧版资源（之前每次都要手动强刷的根因）。
      //
      // 注意：service-worker.js 文件本身没删，里面是一个"自毁脚本"——会被浏览器
      // 检测到版本变化后接管 → activate 时清 caches + unregister 自己。
      // 这里再补一道前端的保险，双重清理：
      if ('serviceWorker' in navigator) {
        try {
          const regs = await navigator.serviceWorker.getRegistrations();
          await Promise.all(regs.map((r) => r.unregister()));
          if (regs.length) console.log(`[SW] unregister ${regs.length} 个老 SW`);
        } catch (e) { /* ignore */ }
        if ('caches' in window) {
          try {
            const names = await caches.keys();
            await Promise.all(names.map((n) => caches.delete(n)));
            if (names.length) console.log('[SW] 已清空 caches:', names);
          } catch (e) { /* ignore */ }
        }
      }

      // v16 GistSync：从 localStorage 读出同步配置，再决定是否实例化
      // —— 同步配置(PAT/gist_id/identity)走 localStorage 不进 data.json，
      //    见 syncConfig 字段注释
      this.loadSyncConfig();
      this.gistSync = new GistSync();
      this.gistSync.on((snap) => { this.syncStatus = snap; });
      if (this.syncConfig.enabled && this.syncConfig.pat && this.syncConfig.gistId) {
        this.syncStatus = { status: 'idle', error: '', lastSyncedAt: null };
      }

      // 准备 storage
      try {
        this.storage = await Storage.create();

        // saver: 本地写盘防抖 + 写完成回调里挂 Gist 推送二级防抖
        this.saver = makeDebouncedSaver(this.storage, () => this.data, () => {
          this.scheduleGistPush();
        });

        // 初始化快照服务（localStorage 单一路径）
        this.snapshotService = new SnapshotService(this.storage);

        const { data } = await this.storage.load();
        if (data) {
          this.data = Schema.migrate(data);
          this.lastRefreshAt = Date.now();

          // ⚠️ 关键：init() 是 async，await 完 storage.load() 后，Alpine 对 holdings/
          // soldOut 这两个数组属性的响应式追踪有坑——如果用 `this.holdings = newArr`
          // 替换引用，模板不会更新（表现为流水正常但持仓 Tab 显示"共 0 只"）。
          // 修复：recompute() 内部改用 splice 原地变更数组（见 recompute 函数）；
          // 这里直接同步调用即可。
          this.recompute();

          // storageReady 必须放在 recompute() 之后，否则模板在 holdings 还没填好时
          // 就提前显示了，会闪一下 "共 0 只"。
          this.storageReady = true;

          // 加载快照数据
          await this.loadTrendData();

          // 启动拉取：远端较新就显示冲突让用户选；否则视情况反推一次保证对端能看到最新
          this.syncStartupPull();
        } else {
          // 没数据 → 看看 Gist 那边有没有；有就直接拉过来作为初始数据
          if (this.syncConfig.enabled && this.syncConfig.pat && this.syncConfig.gistId) {
            try {
              const { data: remote } = await this.gistSync.pull(this.syncConfig.pat, this.syncConfig.gistId);
              if (remote) {
                this.data = Schema.migrate(remote);
                await this.storage.save(this.data);
                this.recompute();
                this.storageReady = true;
                await this.loadTrendData();
                this.toast('已从云端拉取数据');
                return;
              }
            } catch (e) {
              console.warn('[sync] 启动拉取失败，回落到向导:', e);
            }
          }
          // 没数据 + 没远端 → 启动向导（导入 / 从零开始 二选一）
          this.showWizard = true;
          this.wizardStep = 'import';
          await this.probeSeedFile();
        }
      } catch (e) {
        console.error('[app] storage 初始化失败:', e);
        this.wizardError = String(e?.message || e);
        this.showWizard = true;
      }

      this.$nextTick(() => {
        this.renderIcons();
        this.renderCharts();
      });
    },

    // ============================================================
    // 向导：检测同目录下是否存在 data-seed.json
    // ============================================================
    async probeSeedFile() {
      try {
        const r = await fetch('data-seed.json', { cache: 'no-store' });
        if (r.ok) {
          this.importHint = '检测到 data-seed.json（Excel 种子数据），可一键导入';
        } else {
          this.importHint = '';
        }
      } catch (e) {
        this.importHint = '';
      }
    },

    async wizardImportSeed() {
      this.wizardError = '';
      try {
        const r = await fetch('data-seed.json', { cache: 'no-store' });
        if (!r.ok) throw new Error(`未找到 data-seed.json (${r.status})`);
        const raw = await r.json();
        const check = Schema.looksLikePortfolioData(raw);
        if (!check.ok) throw new Error(check.reason);
        const data = Schema.migrate(raw);
        const errs = Schema.validateData(data);
        if (errs.length) {
          console.warn('[wizard] 种子数据校验告警:', errs);
        }
        this.data = data;
        await this.storage.save(data);
        this.recompute();
        this.storageReady = true;
        this.showWizard = false;
        this.toast('种子数据已导入');
      } catch (e) {
        this.wizardError = `导入失败：${e?.message || e}`;
      }
    },

    async wizardStartFresh() {
      this.wizardError = '';
      try {
        const data = Schema.createEmptyData();
        this.data = data;
        await this.storage.save(data);
        this.recompute();
        this.storageReady = true;
        this.showWizard = false;
        // v15：进入分步引导（本金 → 持仓）
        this.openSetupGuide();
      } catch (e) {
        this.wizardError = e?.message || String(e);
      }
    },

    // ============================================================
    // v15 首次启动·分步引导
    //
    // 入口：wizardStartFresh() 创建空账本后自动开启。
    // 流程：
    //   1) welcome    -> 介绍三步流程，"开始引导" / "跳过引导"
    //   2) principal  -> 填本金 ¥ 和换汇率（可跳过；跳过 = 不追加任何本金）
    //   3) holdings   -> 多行：平台 / 代码 / 成本价 / (数量 OR 金额二选一)
    //                  按金额时 qty = amountU / avgCost；按数量时直接用 qty
    //   4) done       -> 完成提示，引导关闭
    //
    // 任何一步都可以点 "跳过此步" / "跳过引导"。
    // ============================================================
    openSetupGuide() {
      this.setupStep    = 'welcome';
      this.setupError   = '';
      this.setupForm    = {
        principal: {
          inputMode: 'cny',                                  // 'cny' / 'u'
          amountCny: '',
          amountU:   '',
          rate: this.data?.settings?.usdt_cny_rate || 7.0,
          note: '初始本金',
        },
        holdings: [
          { platform: 'BN', ticker: '', avgCost: '', qty: '', amountU: '', mode: 'qty' },
        ],
      };
      this.showSetupGuide = true;
      this.$nextTick(() => this.renderIcons());
    },

    closeSetupGuide() {
      this.showSetupGuide = false;
      this.setupError = '';
    },

    // welcome -> principal
    setupStartFlow() {
      this.setupStep = 'principal';
      this.setupError = '';
      this.$nextTick(() => this.renderIcons());
    },

    // 任意一步：跳过引导（直接关）
    setupSkipAll() {
      this.closeSetupGuide();
      this.toast('已跳过引导，可在设置和持仓页随时补录');
    },

    // 跳过当前步骤（不写数据，进入下一步）
    setupSkipStep() {
      this.setupError = '';
      if (this.setupStep === 'principal') {
        this.setupStep = 'holdings';
      } else if (this.setupStep === 'holdings') {
        this.setupStep = 'done';
      }
      this.$nextTick(() => this.renderIcons());
    },

    // 上一步：纯导航，不动数据（principal 已写入的本金不会回滚 — 用户自己删 capital_injections）
    setupGoBack() {
      this.setupError = '';
      if (this.setupStep === 'principal') {
        this.setupStep = 'welcome';
      } else if (this.setupStep === 'holdings') {
        this.setupStep = 'principal';
      } else if (this.setupStep === 'done') {
        this.setupStep = 'holdings';
      }
      this.$nextTick(() => this.renderIcons());
    },

    // principal -> holdings：写入本金（金额>0 才写；否则等同于 skip）
    async setupSubmitPrincipal() {
      this.setupError = '';
      try {
        const p = this.setupForm.principal;
        // 用户两个金额字段都空 → 等同于跳过这一步
        const hasInput = (p.inputMode === 'u')
          ? (Number(p.amountU) > 0)
          : (Number(p.amountCny) > 0);
        if (!hasInput) {
          this.setupStep = 'holdings';
          return;
        }

        const r = this._resolveCapitalAmounts(p);
        if (!r.ok) throw new Error(r.error);
        const amountCny = r.cny;
        const amountU   = r.u;
        const rate      = r.rate;

        // 复用追加本金的逻辑：直接调 submitAddCapital 不行（它依赖 modal form），
        // 这里手写一遍同样的三件套写入。
        const now     = Schema.nowIso();
        const tradeId = Schema.newTradeId();
        const injId   = Schema.newInjectionId();

        if (!Array.isArray(this.data.capital_injections)) this.data.capital_injections = [];
        this.data.capital_injections.push({
          id:   injId,
          date: now,
          amount_cny:   amountCny,
          rate_at_time: rate,
          amount_u:     amountU,
          note:         p.note || '初始本金',
          trade_id:     tradeId,
        });

        this.data.trades.push({
          id:       tradeId,
          datetime: now,
          platform: 'WALLET',
          ticker:   '__CAPITAL__',
          side:     'capital_in',
          qty:      0,
          price:    0,
          amount_u: amountU,
          fee_u:    0,
          note:     `初始本金 ¥${amountCny.toFixed(0)} @ ${rate}`,
          cap_inj_id: injId,
        });

        const walletIdx = this.data.cash.findIndex(c => c.platform === 'WALLET');
        if (walletIdx >= 0) {
          this.data.cash[walletIdx].amount_u = (this.data.cash[walletIdx].amount_u || 0) + amountU;
          this.data.cash[walletIdx].updated_at = now;
        } else {
          this.data.cash.push({
            platform: 'WALLET',
            amount_u: amountU,
            updated_at: now,
            note: '待配置资产',
          });
        }

        this.data.settings.principal_cny = this.data.capital_injections
          .reduce((s, x) => s + (x.amount_cny || 0), 0);
        this.data.settings.usdt_cny_rate = rate;

        await this.storage.save(this.data);
        this.recompute();

        this.setupStep = 'holdings';
        this.$nextTick(() => this.renderIcons());
      } catch (e) {
        this.setupError = e?.message || String(e);
      }
    },

    // 持仓行操作
    setupAddHoldingRow() {
      this.setupForm.holdings.push({
        platform: 'BN', ticker: '', avgCost: '', qty: '', amountU: '', mode: 'qty',
      });
      this.$nextTick(() => this.renderIcons());
    },
    setupRemoveHoldingRow(idx) {
      if (this.setupForm.holdings.length <= 1) {
        // 至少留一行（清空字段即可）
        this.setupForm.holdings[0] = {
          platform: 'BN', ticker: '', avgCost: '', qty: '', amountU: '', mode: 'qty',
        };
      } else {
        this.setupForm.holdings.splice(idx, 1);
      }
      this.$nextTick(() => this.renderIcons());
    },
    // 模板用：根据 mode 计算另一边的值（实时预览）
    setupHoldingDerived(row) {
      const cost = Number(row.avgCost);
      if (!cost || cost <= 0) return { qty: 0, amount: 0 };
      if (row.mode === 'qty') {
        const qty = Number(row.qty);
        return { qty, amount: qty * cost };
      }
      const amount = Number(row.amountU);
      return { qty: amount / cost, amount };
    },

    // holdings -> done：把每行写成一笔 buy 流水
    async setupSubmitHoldings() {
      this.setupError = '';
      try {
        const rows = (this.setupForm.holdings || []).filter(r =>
          (r.ticker || '').trim() && Number(r.avgCost) > 0 &&
          ((r.mode === 'qty' && Number(r.qty) > 0) ||
           (r.mode === 'amount' && Number(r.amountU) > 0))
        );

        // 全部都空/无效 → 等同于跳过
        if (rows.length === 0) {
          this.setupStep = 'done';
          this.$nextTick(() => this.renderIcons());
          return;
        }

        const baseTime = Date.now();
        for (let i = 0; i < rows.length; i++) {
          const r = rows[i];
          const cost = Number(r.avgCost);
          const qty  = r.mode === 'qty' ? Number(r.qty) : Number(r.amountU) / cost;
          if (!(qty > 0)) continue;
          // 同一时刻多笔会撞 trade_id（随机段重复），错开 1s 保险
          const dt = new Date(baseTime - (rows.length - i - 1) * 1000).toISOString();
          this.data.trades.push({
            id:       Schema.newTradeId(),
            datetime: dt,
            platform: r.platform,
            ticker:   r.ticker.trim().toUpperCase(),
            side:     'buy',
            qty,
            price:    cost,
            amount_u: qty * cost,
            fee_u:    0,
            note:     '初始持仓（引导录入）',
          });
        }

        await this.storage.save(this.data);
        this.recompute();
        this.setupStep = 'done';
        this.$nextTick(() => this.renderIcons());
      } catch (e) {
        this.setupError = e?.message || String(e);
      }
    },

    setupFinish() {
      this.closeSetupGuide();
      this.toast('✅ 引导完成，开始记账吧');
    },

    async wizardUploadJson(event) {
      this.wizardError = '';
      const file = event.target?.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        const raw = JSON.parse(text);
        const check = Schema.looksLikePortfolioData(raw);
        if (!check.ok) {
          throw new Error(check.reason);
        }
        const data = Schema.migrate(raw);
        const errs = Schema.validateData(data);
        if (errs.length) console.warn('[wizard] 校验告警:', errs);
        this.data = data;
        await this.storage.save(data);
        this.recompute();
        this.storageReady = true;
        this.showWizard = false;
        this.toast('文件已导入');
      } catch (e) {
        this.wizardError = `解析失败：${e?.message || e}`;
      }
    },

    // ============================================================
    // 数据流：聚合 + 保存
    // ============================================================
    recompute() {
      if (!this.data) return;
      const priceMap = {};
      const prevCloseMap = {};
      for (const [tic, p] of Object.entries(this.data.price_cache || {})) {
        priceMap[tic] = p.price_u;
        if (p.prev_close_u != null) prevCloseMap[tic] = p.prev_close_u;
      }
      const { positions, soldOut } = Holdings.aggregateTrades(this.data.trades);
      const holdings = Holdings.buildHoldings(
        positions,
        priceMap,
        this.data.ticker_meta,
        this.data.manual_prices,
        this.data.cash,
        prevCloseMap,
      );
      Holdings.markNewHoldings(holdings, this.data.trades, 7);
      // ⚠️ 必须用 splice 原地替换，不能 `this.holdings = holdings`。
      // 在 async init() 里对数组属性重赋引用，Alpine 的 reactive proxy 无法
      // 把改动传播到已渲染的 x-for/x-text，会出现"流水有数据但持仓 0 只"的诡异
      // 现象。splice(0, len, ...items) 触发数组本身的 set trap，UI 立刻更新。
      this.holdings.splice(0, this.holdings.length, ...holdings);
      this.soldOut.splice(0, this.soldOut.length, ...soldOut);
      this.$nextTick(() => this.renderCharts());
    },

    recomputeAndSave() {
      this.recompute();
      this.saver();
    },

    renderIcons() {
      if (window.lucide && typeof lucide.createIcons === 'function') {
        lucide.createIcons();
      }
    },

    // ---------- 美股市场状态 ----------
    computeMarketStatus() {
      try {
        const now = new Date();
        const ny = new Date(now.toLocaleString('en-US', { timeZone: 'America/New_York' }));
        const day = ny.getDay();
        const h = ny.getHours() + ny.getMinutes() / 60;
        if (day === 0 || day === 6) return 'closed';
        if (h >= 9.5 && h < 16)  return 'open';
        if (h >= 4   && h < 9.5) return 'premarket';
        if (h >= 16  && h < 20)  return 'aftermarket';
        return 'closed';
      } catch (e) {
        return 'closed';
      }
    },

    // ---------- 价格刷新（Phase 4 真实接入） ----------
    async refreshPrices() {
      if (this.refreshing) return;
      if (!this.data) return;

      this.refreshing = true;

      try {
        // 初始化价格服务
        if (!this.priceService) {
          this.priceService = new PriceService(this.finnhubKey);
        } else {
          this.priceService.apiKey = this.finnhubKey;
        }

        // 收集需要刷新的 ticker
        const tickers = [...new Set(this.holdings.map(h => h.ticker))];

        if (tickers.length === 0) {
          this.toast('暂无持仓需要刷新价格');
          this.refreshing = false;
          return;
        }

        // 批量刷新
        const results = await this.priceService.refreshAll(tickers, this.data.manual_prices || []);

        // 更新 price_cache
        let successCount = 0;
        let failCount = 0;

        for (const result of results) {
          if (result.success) {
            this.data.price_cache[result.ticker] = {
              price_u: result.price_u,
              // v14：缓存上一交易日收盘价，作为持仓页"昨收"列的数据源。
              // Finnhub 的 /quote 一次性返回 c/pc，不增加请求次数。
              prev_close_u: result.prev_close || 0,
              updated_at: result.updated_at,
              source: result.source,
            };
            successCount++;
          } else {
            failCount++;
            console.warn(`[refresh] ${result.ticker} 失败:`, result.error);
          }
        }

        // 刷新汇率（如果开启自动刷新）
        if (this.data.settings.rate_auto_refresh) {
          const rateResult = await this.priceService.fetchExchangeRate();
          if (rateResult.success) {
            this.data.settings.usdt_cny_rate = rateResult.rate;
          }
        }

        // 保存并重新计算
        await this.storage.save(this.data);
        this.recompute();
        this.lastRefreshAt = Date.now();

        // 提示
        if (failCount === 0) {
          this.toast(`✅ 已刷新 ${successCount} 只股票价格`);
        } else {
          this.toast(`⚠️ 成功 ${successCount} 只，失败 ${failCount} 只`);
        }

        // 自动创建快照
        if (this.snapshotService && successCount > 0) {
          await this.createAutoSnapshot('refresh');
        }

      } catch (error) {
        console.error('[refreshPrices] 错误:', error);
        this.toast(`刷新失败：${error.message}`);
      } finally {
        this.refreshing = false;
      }
    },

    // ============================================================
    // Phase 6: 快照与趋势
    // ============================================================

    async loadTrendData() {
      if (!this.snapshotService) return;
      try {
        this.snapshots = await this.snapshotService.loadAllSnapshots();
        this.$nextTick(() => this.renderTrendChart());
      } catch (e) {
        console.error('[loadTrendData] 错误:', e);
      }
    },

    async createAutoSnapshot(trigger = 'auto') {
      if (!this.snapshotService || !this.data) return;
      try {
        await this.snapshotService.createSnapshot(this.data, this.holdings, this.cash, trigger);
        await this.loadTrendData();
      } catch (e) {
        console.error('[createAutoSnapshot] 错误:', e);
      }
    },

    async createManualSnapshot() {
      if (!this.snapshotService || !this.data) {
        this.toast('数据未就绪');
        return;
      }
      try {
        await this.snapshotService.createSnapshot(this.data, this.holdings, this.cash, 'manual');
        await this.loadTrendData();
        this.toast('✅ 快照已创建');
      } catch (e) {
        console.error('[createManualSnapshot] 错误:', e);
        this.toast(`创建失败：${e.message}`);
      }
    },

    renderTrendChart() {
      // data 还没就位 / 趋势 Tab 未激活 → 不画图（容器尺寸 0 时 echarts 报 type undefined）
      if (!this.data || this.activeTab !== 'trend') return;
      const el = document.getElementById('trendChart');
      if (!el || !window.echarts) return;
      if (this.trendChart) this.trendChart.dispose();
      this.trendChart = echarts.init(el);

      if (!this.snapshots || this.snapshots.length === 0) {
        this.trendChart.setOption({
          title: {
            text: '暂无数据',
            left: 'center',
            top: 'center',
            textStyle: { color: '#94A3B8', fontSize: 14 },
          },
        });
        return;
      }

      // 过滤时间范围
      let filtered = [...this.snapshots];
      if (this.trendRange > 0) {
        const threshold = Date.now() - this.trendRange * 24 * 60 * 60 * 1000;
        filtered = filtered.filter(s => new Date(s.snapshot_at).getTime() > threshold);
      }

      if (filtered.length === 0) {
        this.trendChart.setOption({
          title: {
            text: '该时间范围内无数据',
            left: 'center',
            top: 'center',
            textStyle: { color: '#94A3B8', fontSize: 14 },
          },
        });
        return;
      }

      const dates = filtered.map(s => s.snapshot_at.slice(0, 10));
      // 保留为数值（不要 toFixed → 字符串），让 ECharts 正确处理 Y 轴刻度
      const valuesU = filtered.map(s => +(s.total_u || 0).toFixed(2));
      const valuesCny = filtered.map(s => +(s.total_cny || 0).toFixed(0));

      this.trendChart.setOption({
        grid: { left: 60, right: 60, top: 40, bottom: 60 },
        tooltip: {
          trigger: 'axis',
          formatter: (params) => {
            let tip = `<div style="font-weight: 600; margin-bottom: 4px;">${params[0].axisValue}</div>`;
            params.forEach(p => {
              tip += `<div>${p.marker} ${p.seriesName}: <b>${p.value}</b></div>`;
            });
            return tip;
          },
        },
        legend: {
          data: ['总资产 (U)', '总资产 (¥)'],
          bottom: 10,
          textStyle: { fontSize: 11, color: '#64748B' },
        },
        xAxis: {
          type: 'category',
          data: dates,
          axisLine: { lineStyle: { color: '#E2E8F0' } },
          axisLabel: { color: '#64748B', fontSize: 10 },
        },
        yAxis: [
          {
            type: 'value',
            name: '总资产 (U)',
            position: 'left',
            axisLine: { show: false },
            axisTick: { show: false },
            splitLine: { lineStyle: { color: '#F1F5F9' } },
            axisLabel: { color: '#64748B', fontSize: 10 },
          },
          {
            type: 'value',
            name: '总资产 (¥)',
            position: 'right',
            axisLine: { show: false },
            axisTick: { show: false },
            splitLine: { show: false },
            axisLabel: { color: '#64748B', fontSize: 10 },
          },
        ],
        series: [
          {
            name: '总资产 (U)',
            type: 'line',
            data: valuesU,
            yAxisIndex: 0,
            smooth: true,
            symbol: 'circle',
            symbolSize: 6,
            lineStyle: { width: 2, color: '#1F3864' },
            itemStyle: { color: '#1F3864' },
            areaStyle: {
              color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
                { offset: 0, color: 'rgba(31, 56, 100, 0.2)' },
                { offset: 1, color: 'rgba(31, 56, 100, 0.02)' },
              ]),
            },
          },
          {
            name: '总资产 (¥)',
            type: 'line',
            data: valuesCny,
            yAxisIndex: 1,
            smooth: true,
            symbol: 'circle',
            symbolSize: 6,
            lineStyle: { width: 2, color: '#C55A11' },
            itemStyle: { color: '#C55A11' },
          },
        ],
      });
    },

    async forgetData() {
      if (!confirm('确认抹掉本地数据？此操作不可撤销，建议先点"导出 JSON 备份"。')) return;
      try {
        await this.storage.forgetFolder();   // LsStorage 里就是 localStorage.removeItem
        location.reload();
      } catch (e) {
        this.toast(`抹除失败：${e?.message || e}`);
      }
    },

    exportJson() {
      if (!this.data) return;
      const blob = new Blob([JSON.stringify(this.data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `portfolio-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    },

    /* 设置页"导入 JSON"：覆盖现有数据。
       与向导版（首次启动）区别：这里有数据时弹确认。 */
    async importJson(event) {
      const file = event.target?.files?.[0];
      if (!file) return;
      // 清空 input 值，避免选同一文件不触发
      event.target.value = '';

      if (this.data && (this.data.trades?.length || this.data.cash?.length)) {
        if (!confirm('导入会用文件内容覆盖当前所有数据，且不可撤销。确定继续？\n\n建议先点"导出 JSON 备份"。')) {
          return;
        }
      }

      try {
        const text = await file.text();
        const raw = JSON.parse(text);
        // 护栏：拒绝导入不像 portfolio data 的 JSON（防止 excel-dump.json 之类的误导入静默吞掉）
        const probe = Schema.looksLikePortfolioData(raw);
        if (!probe.ok) {
          throw new Error(probe.reason);
        }
        const data = Schema.migrate(raw);
        const errs = Schema.validateData(data);
        if (errs.length) {
          console.warn('[importJson] 校验告警:', errs);
        }
        this.data = data;
        await this.storage.save(data);
        this.recompute();
        await this.loadTrendData();
        this.toast('✅ 数据已导入');
      } catch (e) {
        console.error('[importJson] 失败:', e);
        this.toast(`导入失败：${e?.message || e}`);
      }
    },

    // ============================================================
    // v16 GitHub Gist 同步（Plan A，无加密版）
    //
    // 数据流：
    //   启动：loadSyncConfig() → init() 里 await syncStartupPull() → 比较 updated_at
    //     · 远端新 → 覆盖本地、重算、loadTrendData
    //     · 本地新 → 反向推一次（保 last-write-wins 一致性）
    //     · 一致 / 远端空 → 不动
    //   写入：saver 防抖落盘后 → afterSave 钩子 → scheduleGistPush（3s 二级防抖）
    //     → push（带 identity 注入 meta.last_synced_by）
    //   设置：openSyncSetupModal → 用户填 PAT + 选择/新建 Gist + identity
    //     → testCredentials → 可选 createGist → saveSyncConfig → 立即拉
    //
    // 安全：
    //   PAT 只存 localStorage（key: 'portfolio.sync.config'），不进 data.json
    //   gist 标记为 secret，但 URL 知道的人就能看（gist 的 secret 不是真私有）
    //   GitHub 后台对 secret gist 不索引、不出现在用户公开主页。
    // ============================================================
    SYNC_CONFIG_KEY: 'portfolio.sync.config',

    loadSyncConfig() {
      try {
        const raw = localStorage.getItem(this.SYNC_CONFIG_KEY);
        if (raw) {
          const c = JSON.parse(raw);
          this.syncConfig = {
            enabled:  !!c.enabled,
            pat:      c.pat      || '',
            gistId:   c.gistId   || '',
            identity: c.identity || '',
          };
        }
      } catch (e) {
        console.warn('[sync] 读配置失败，沿用默认值:', e);
      }
    },

    saveSyncConfig() {
      try {
        localStorage.setItem(this.SYNC_CONFIG_KEY, JSON.stringify(this.syncConfig));
      } catch (e) {
        console.error('[sync] 写配置失败:', e);
      }
    },

    // saver 钩子：本地落盘成功后调一次。Gist push 走 3 秒二级防抖
    // 避免：1 分钟内连续改 10 笔 → 真把 GitHub API 锤爆。
    scheduleGistPush() {
      if (!this.syncConfig.enabled || !this.gistSync) return;
      if (this.syncConflict)                          return; // 有冲突挂起时停止推送
      clearTimeout(this.syncPushTimer);
      this.syncPushTimer = setTimeout(() => {
        this.pushToGist().catch(e => {
          // scheduleGistPush 触发的 push 失败不弹 toast，避免反复打扰
          // 状态栏已经红了，用户可以手动重试
          console.error('[sync] 自动推送失败:', e);
        });
      }, 3000);
    },

    /* 启动时主动拉一次远端，比较 updated_at 决定方向。
       这个流程是整套同步里最容易出意外的一环：
         · 远端 gist 不存在 / 文件被删 / 用户清空了 → 当作"远端空"
         · 远端是种子占位（createGist 时填的 _seed=true）→ 当作"远端空"
         · 远端 schema_version 高于本地 → 抛错，让用户先升级前端再继续
       任何错误都只切 syncStatus.error，不触发 wizard 不抢主流程。 */
    async syncStartupPull() {
      if (!this.syncConfig.enabled || !this.gistSync) return;
      if (!this.syncConfig.pat || !this.syncConfig.gistId) return;
      try {
        const { data: remote } = await this.gistSync.pull(this.syncConfig.pat, this.syncConfig.gistId);
        if (!remote) {
          // 远端为空 → 把本地推一次种下
          if (this.data && (this.data.trades?.length || this.data.capital_injections?.length)) {
            await this.pushToGist();
          }
          return;
        }
        // 远端有数据
        if (typeof remote.schema_version === 'number'
            && remote.schema_version > Schema.CURRENT_VERSION) {
          throw new Error(`远端 schema_version=${remote.schema_version} 高于本地 ${Schema.CURRENT_VERSION}，请先升级本地版本`);
        }
        const localTs  = this.data?.meta?.updated_at || '';
        const remoteTs = remote?.meta?.updated_at    || '';
        // 远端更新 → 提示用户决策（避免悄悄覆盖刚做完的本地编辑）
        if (remoteTs && (!localTs || remoteTs > localTs)) {
          // 如果本地是全空（刚装），直接吃远端不弹冲突框
          const localEmpty = !this.data
            || ((this.data.trades?.length || 0) === 0
                && (this.data.capital_injections?.length || 0) === 0);
          if (localEmpty) {
            await this.applyRemoteData(remote);
            this.toast('✅ 已从云端拉取数据');
          } else {
            this.syncConflict = { localTs, remoteTs, remoteData: remote };
          }
        } else if (localTs && (!remoteTs || localTs > remoteTs)) {
          // 本地更新 → 反向推一次
          await this.pushToGist();
        }
        // 时间戳相等 / 都为空 → 不动
      } catch (e) {
        console.error('[sync] 启动拉取失败:', e);
        // 不弹 toast，状态栏会显示错误；用户启动时弹窗太烦
      }
    },

    async applyRemoteData(remote) {
      const migrated = Schema.migrate(remote);
      this.data = migrated;
      await this.storage.save(migrated);
      this.recompute();
      await this.loadTrendData();
      this.$nextTick(() => this.renderCharts());
    },

    /* 设置页 / 状态栏的"立即推送"按钮入口 */
    async pushToGist() {
      if (!this.syncConfig.enabled) return;
      if (!this.syncConfig.pat || !this.syncConfig.gistId) {
        this.toast('请先在「数据同步」里配置 PAT 和 Gist ID');
        return;
      }
      if (!this.data) return;
      try {
        await this.gistSync.push(
          this.syncConfig.pat,
          this.syncConfig.gistId,
          this.data,
          this.syncConfig.identity,
        );
      } catch (e) {
        console.error('[sync] push 失败:', e);
        throw e;
      }
    },

    /* 设置页 / 状态栏的"立即拉取"按钮入口 */
    async pullFromGist() {
      if (!this.syncConfig.enabled) return;
      if (!this.syncConfig.pat || !this.syncConfig.gistId) {
        this.toast('请先在「数据同步」里配置 PAT 和 Gist ID');
        return;
      }
      this.syncBusy = true;
      try {
        const { data: remote } = await this.gistSync.pull(this.syncConfig.pat, this.syncConfig.gistId);
        if (!remote) {
          this.toast('远端为空，没有可拉取的数据');
          return;
        }
        if (typeof remote.schema_version === 'number'
            && remote.schema_version > Schema.CURRENT_VERSION) {
          throw new Error(`远端 schema_version=${remote.schema_version} 高于本地，请先升级`);
        }
        if (!confirm('从云端拉取会覆盖当前本地数据。建议先「导出 JSON 备份」。\n\n确定继续？')) {
          return;
        }
        await this.applyRemoteData(remote);
        this.toast('✅ 已从云端拉取');
      } catch (e) {
        this.toast(`拉取失败：${e?.message || e}`);
      } finally {
        this.syncBusy = false;
      }
    },

    /* 手动推送按钮（带 toast 反馈，区别于 scheduleGistPush 静默版本） */
    async manualPushToGist() {
      this.syncBusy = true;
      try {
        await this.pushToGist();
        this.toast('✅ 已推送到云端');
      } catch (e) {
        this.toast(`推送失败：${e?.message || e}`);
      } finally {
        this.syncBusy = false;
      }
    },

    /* 冲突解决：用远端覆盖本地 */
    async resolveConflictUseRemote() {
      if (!this.syncConflict) return;
      this.syncBusy = true;
      try {
        await this.applyRemoteData(this.syncConflict.remoteData);
        this.syncConflict = null;
        this.toast('✅ 已用云端数据覆盖本地');
      } catch (e) {
        this.toast(`覆盖失败：${e?.message || e}`);
      } finally {
        this.syncBusy = false;
      }
    },

    /* 冲突解决：保留本地，立即把本地推上去 */
    async resolveConflictKeepLocal() {
      if (!this.syncConflict) return;
      this.syncBusy = true;
      try {
        await this.pushToGist();
        this.syncConflict = null;
        this.toast('✅ 已用本地数据覆盖云端');
      } catch (e) {
        this.toast(`推送失败：${e?.message || e}`);
      } finally {
        this.syncBusy = false;
      }
    },

    resolveConflictLater() {
      this.syncConflict = null;
    },

    /* 设置弹窗：打开/关闭、提交 */
    openSyncSetupModal() {
      this.syncSetupForm = {
        pat:      this.syncConfig.pat      || '',
        gistId:   this.syncConfig.gistId   || '',
        identity: this.syncConfig.identity || 'alice',
        // 已经配过 gist_id → 默认走"已有 gist"分支；首次配置 → 默认走"创建新 gist"
        mode:     this.syncConfig.gistId ? 'existing' : 'create',
      };
      this.syncSetupError = '';
      this.showSyncSetupModal = true;
      this.$nextTick(() => this.renderIcons());
    },

    closeSyncSetupModal() {
      this.showSyncSetupModal = false;
      this.syncSetupError = '';
    },

    async submitSyncSetup() {
      this.syncSetupError = '';
      const f = this.syncSetupForm;
      if (!f.pat)      { this.syncSetupError = '请填写 GitHub PAT';      return; }
      if (!f.identity) { this.syncSetupError = '请填写身份标识（如 alice/bob）'; return; }
      if (f.mode === 'existing' && !f.gistId) {
        this.syncSetupError = '请填写已存在的 Gist ID（或切到"创建新 Gist"）';
        return;
      }
      this.syncBusy = true;
      try {
        // 1. 校验 PAT
        const user = await this.gistSync.testCredentials(f.pat);
        let gistId = f.gistId.trim();
        // 2. 如果是创建模式，新建一个 secret gist
        if (f.mode === 'create') {
          gistId = await this.gistSync.createGist(f.pat, this.data || null);
        }
        // 3. 保存配置
        this.syncConfig = {
          enabled:  true,
          pat:      f.pat.trim(),
          gistId,
          identity: f.identity.trim(),
        };
        this.saveSyncConfig();
        this.showSyncSetupModal = false;
        this.toast(`✅ 同步已启用（GitHub: ${user.login}，Gist: ${gistId.slice(0, 8)}…）`);
        // 4. 立即拉一次（建立基线 / 检测冲突）
        await this.syncStartupPull();
      } catch (e) {
        this.syncSetupError = e?.message || String(e);
      } finally {
        this.syncBusy = false;
      }
    },

    /* 设置页"停用同步"按钮：关 enabled，PAT 保留（用户可重启） */
    disableSync() {
      if (!confirm('停用同步后，本地修改将不再推送到云端。PAT 和 Gist ID 会保留以便重启，确定？')) return;
      this.syncConfig.enabled = false;
      this.saveSyncConfig();
      clearTimeout(this.syncPushTimer);
      this.toast('已停用同步');
    },

    /* 设置页"清除同步配置"按钮：彻底删 PAT 等敏感字段 */
    forgetSyncConfig() {
      if (!confirm('确认清除所有同步配置（PAT、Gist ID、身份标识）？此操作不可撤销。')) return;
      this.syncConfig = { enabled: false, pat: '', gistId: '', identity: '' };
      localStorage.removeItem(this.SYNC_CONFIG_KEY);
      clearTimeout(this.syncPushTimer);
      this.toast('已清除同步配置');
    },

    /* 顶部状态徽标用 */
    get syncBadge() {
      if (!this.syncConfig.enabled) return null;
      const s = this.syncStatus.status;
      if (s === 'syncing') return { icon: 'refresh-cw', color: 'text-amber-600 bg-amber-50', text: '同步中', spin: true };
      if (s === 'synced')  return { icon: 'cloud-check', color: 'text-success-dark bg-success-bg', text: '已同步', spin: false };
      if (s === 'error')   return { icon: 'cloud-off', color: 'text-danger-dark bg-danger-bg', text: '同步异常', spin: false };
      return { icon: 'cloud', color: 'text-slate-500 bg-slate-100', text: '待同步', spin: false };
    },
    get syncLastSyncedText() {
      const t = this.syncStatus.lastSyncedAt;
      if (!t) return '尚未同步';
      const sec = Math.floor((Date.now() - t) / 1000);
      if (sec < 60) return `${sec} 秒前同步`;
      if (sec < 3600) return `${Math.floor(sec / 60)} 分钟前同步`;
      return `${Math.floor(sec / 3600)} 小时前同步`;
    },

    // ============================================================
    // Phase 3: 交易弹窗逻辑
    // ============================================================
    openTradeModal(mode = 'simple') {
      this.tradeModalMode = mode;
      this.editingTradeId = null;
      this.resetTradeForm();
      this.showTradeModal = true;
      this.$nextTick(() => this.renderIcons());
    },

    closeTradeModal() {
      this.showTradeModal = false;
      this.resetTradeForm();
    },

    resetTradeForm() {
      const now = new Date();
      this.tradeForm = {
        platform: 'BN',
        ticker: '',
        side: 'buy',
        amountU: '',
        qty: '',
        price: '',
        feeU: '',
        note: '',
        datetime: now.toISOString().slice(0, 16),  // YYYY-MM-DDTHH:MM
        parseText: '',
      };
      this.tradeFormError = '';
      this.currentPrice = 0;
      this.autoCalcQty = 0;
    },

    switchTradeMode(mode) {
      this.tradeModalMode = mode;
      this.$nextTick(() => this.renderIcons());
    },

    // 模式A：自动计算数量（基于当前价）
    async calcQtyFromAmount() {
      if (!this.tradeForm.ticker || !this.tradeForm.amountU) {
        this.autoCalcQty = 0;
        return;
      }
      const price = await this.fetchCurrentPrice(this.tradeForm.ticker);
      if (!price) {
        this.tradeFormError = '无法获取实时价格，请切换到「精确成交」模式';
        this.autoCalcQty = 0;
        return;
      }
      this.currentPrice = price;
      const amount = Number(this.tradeForm.amountU);
      const fee = this.calcDefaultFee(amount, this.tradeForm.side);
      this.tradeForm.feeU = fee.toFixed(2);
      this.autoCalcQty = amount / price;
    },

    // 获取当前价（Phase 4 真实接入 Finnhub，这里先用 cache）
    async fetchCurrentPrice(ticker) {
      if (!this.data) return 0;
      // 优先手动价格
      const manual = this.data.manual_prices?.find(p => p.ticker === ticker);
      if (manual) return manual.price_u;
      // 否则用 cache
      const cached = this.data.price_cache?.[ticker];
      return cached?.price_u || 0;
    },

    // 计算默认手续费
    calcDefaultFee(amount, side) {
      if (!this.data) return 0;
      const platform = this.data.settings.platforms.find(p => p.id === this.tradeForm.platform);
      if (!platform) return 0;
      const rate = side === 'buy' ? platform.fee_buy : platform.fee_sell;
      return amount * rate;
    },

    // 提交交易
    async submitTrade() {
      this.tradeFormError = '';
      try {
        let trade = {};

        if (this.tradeModalMode === 'simple') {
          // 模式A：我花了多少钱
          if (!this.tradeForm.ticker || !this.tradeForm.amountU) {
            throw new Error('股票代码和金额为必填');
          }
          await this.calcQtyFromAmount();
          if (!this.autoCalcQty) {
            throw new Error('无法计算数量，请切换到精确模式');
          }
          trade = {
            platform: this.tradeForm.platform,
            ticker: this.tradeForm.ticker.toUpperCase(),
            side: this.tradeForm.side,
            qty: this.autoCalcQty,
            price: this.currentPrice,
            amount_u: Number(this.tradeForm.amountU),
            fee_u: Number(this.tradeForm.feeU) || 0,
            note: this.tradeForm.note,
            datetime: this.tradeForm.datetime ? new Date(this.tradeForm.datetime).toISOString() : undefined,
          };
        } else if (this.tradeModalMode === 'precise') {
          // 模式B：精确成交
          if (!this.tradeForm.ticker || !this.tradeForm.qty || !this.tradeForm.price) {
            throw new Error('股票代码、数量、均价为必填');
          }
          const qty = Number(this.tradeForm.qty);
          const price = Number(this.tradeForm.price);
          const amount = qty * price;
          const fee = this.tradeForm.feeU ? Number(this.tradeForm.feeU) : this.calcDefaultFee(amount, this.tradeForm.side);
          trade = {
            platform: this.tradeForm.platform,
            ticker: this.tradeForm.ticker.toUpperCase(),
            side: this.tradeForm.side,
            qty,
            price,
            amount_u: amount,
            fee_u: fee,
            note: this.tradeForm.note,
            datetime: this.tradeForm.datetime ? new Date(this.tradeForm.datetime).toISOString() : undefined,
          };
        } else if (this.tradeModalMode === 'parse') {
          // 模式C：解析订单文本
          trade = this.parseOrderText(this.tradeForm.parseText);
          trade.platform = this.tradeForm.platform;
          trade.note = this.tradeForm.note;
        }

        if (this.editingTradeId) {
          this.updateTrade(this.editingTradeId, trade);
          this.toast('交易已更新');
        } else {
          this.addTrade(trade);
          this.toast('交易已添加');
        }
        this.closeTradeModal();
      } catch (e) {
        this.tradeFormError = e?.message || String(e);
      }
    },

    // 模式C：解析订单文本（简化版，支持常见格式）
    parseOrderText(text) {
      // 简化正则，匹配常见格式：
      // BUY GOOG 1.5 @ 350.00
      // SELL MRVL 0.5 @ 280.50
      const patterns = [
        /(?:BUY|买入)\s+([A-Z]+)\s+([\d.]+)\s+@\s+([\d.]+)/i,
        /(?:SELL|卖出)\s+([A-Z]+)\s+([\d.]+)\s+@\s+([\d.]+)/i,
        /([A-Z]+)\s+([\d.]+)\s+([\d.]+)/,  // ticker qty price
      ];

      for (const pattern of patterns) {
        const m = text.match(pattern);
        if (m) {
          const side = /SELL|卖出/i.test(text) ? 'sell' : 'buy';
          const ticker = m[1];
          const qty = Number(m[2]);
          const price = Number(m[3]);
          return {
            ticker: ticker.toUpperCase(),
            side,
            qty,
            price,
            amount_u: qty * price,
            fee_u: 0,
          };
        }
      }
      throw new Error('无法解析订单文本，请使用格式：BUY TICKER 数量 @ 价格');
    },

    // 编辑交易（从流水页调用）
    editTrade(trade) {
      this.editingTradeId = trade.id;
      this.tradeForm = {
        platform: trade.platform,
        ticker: trade.ticker,
        side: trade.side,
        amountU: trade.amount_u,
        qty: trade.qty,
        price: trade.price,
        feeU: trade.fee_u,
        note: trade.note,
        datetime: trade.datetime.slice(0, 16),
        parseText: '',
      };
      this.tradeModalMode = 'precise';
      this.showTradeModal = true;
      this.$nextTick(() => this.renderIcons());
    },

    // 删除交易（带确认）
    async confirmDeleteTrade(id) {
      const trade = this.data.trades.find(t => t.id === id);
      if (!trade) return;
      let msg;
      if (trade.side === 'capital_in') {
        msg = `确认删除这笔追加本金（${trade.amount_u?.toFixed(2)} U）？\n关联的本金记录会一并删除，WALLET 现金会回退对应金额。`;
      } else if (trade.side === 'buy' || trade.side === 'sell') {
        msg = `确认删除交易：${trade.side === 'buy' ? '买入' : '卖出'} ${trade.ticker} ${trade.qty} @ ${trade.price}？`;
      } else {
        msg = `确认删除这笔流水（${trade.side}）？`;
      }
      if (!confirm(msg)) return;
      try {
        this.deleteTrade(id);
        this.toast('已删除');
      } catch (e) {
        this.toast(`删除失败：${e?.message || e}`);
      }
    },

    // ============================================================
    // Phase 3: 现金管理
    // ============================================================
    showCashModal: false,
    cashForm: {
      platform: 'BN',
      amountU: '',
      note: '',
    },
    cashFormError: '',

    // ============================================================
    // Phase 4: 手动价格管理
    // ============================================================
    showManualPriceModal: false,
    manualPriceForm: {
      ticker: '',
      priceU: '',
      note: '',
    },
    manualPriceFormError: '',

    openCashModal(platform = 'BN') {
      this.cashForm.platform = platform;
      const existing = this.cash.find(c => c.platform === platform);
      this.cashForm.amountU = existing ? existing.amountU : '';
      this.cashForm.note = existing ? existing.label : `${platform} 现金`;
      this.showCashModal = true;
      this.cashFormError = '';
      this.$nextTick(() => this.renderIcons());
    },

    closeCashModal() {
      this.showCashModal = false;
      this.cashFormError = '';
    },

    async submitCash() {
      this.cashFormError = '';
      try {
        if (!this.cashForm.amountU || Number(this.cashForm.amountU) < 0) {
          throw new Error('金额必须 ≥ 0');
        }
        this.setCash(this.cashForm.platform, Number(this.cashForm.amountU), this.cashForm.note);
        this.toast('现金已更新');
        this.closeCashModal();
      } catch (e) {
        this.cashFormError = e?.message || String(e);
      }
    },

    // ============================================================
    // v14: 追加本金（capital_injections）
    //
    // - 默认带出当前 usdt_cny_rate 作为入账汇率
    // - 提交后：append 一条 capital_injections，amount_u 同步加到 WALLET 现金
    // - principal_cny 由 getter 派生，无需手动改
    // - settings.principal_cny 在 recompute 里同步一次，给快照 / 旧代码读
    // ============================================================
    openAddCapitalModal() {
      if (!this.data) return;
      this.addCapitalForm = {
        inputMode: 'cny',                       // 'cny' or 'u'
        amountCny: '',
        amountU:   '',
        rate: this.data.settings?.usdt_cny_rate || 7.0,
        note: '',
      };
      this.addCapitalError = '';
      this.showAddCapitalModal = true;
      this.$nextTick(() => this.renderIcons());
    },

    // ---- 本金 modal：根据 inputMode 算出最终 amountCny + amountU ----
    // 永远以 amountCny 入库（本金 stored 单位是人民币），inputMode='u' 时用 rate 反算。
    _resolveCapitalAmounts(form) {
      const rate = Number(form.rate);
      if (!(rate > 0)) return { ok: false, error: '汇率必须 > 0' };
      if (form.inputMode === 'u') {
        const u = Number(form.amountU);
        if (!(u > 0)) return { ok: false, error: '金额必须 > 0' };
        return { ok: true, cny: u * rate, u, rate };
      }
      const cny = Number(form.amountCny);
      if (!(cny > 0)) return { ok: false, error: '金额必须 > 0' };
      return { ok: true, cny, u: cny / rate, rate };
    },

    closeAddCapitalModal() {
      this.showAddCapitalModal = false;
      this.addCapitalError = '';
    },

    // ¥ 模式时显示「≈ X U」，U 模式时显示「≈ ¥Y」
    get addCapitalPreviewU() {
      const rate = Number(this.addCapitalForm.rate);
      if (!(rate > 0)) return 0;
      const cny = Number(this.addCapitalForm.amountCny);
      if (!isFinite(cny) || cny <= 0) return 0;
      return cny / rate;
    },
    get addCapitalPreviewCny() {
      const rate = Number(this.addCapitalForm.rate);
      if (!(rate > 0)) return 0;
      const u = Number(this.addCapitalForm.amountU);
      if (!isFinite(u) || u <= 0) return 0;
      return u * rate;
    },

    async submitAddCapital() {
      this.addCapitalError = '';
      try {
        const r = this._resolveCapitalAmounts(this.addCapitalForm);
        if (!r.ok) throw new Error(r.error);
        const amountCny = r.cny;
        const amountU   = r.u;
        const rate      = r.rate;

        const now = Schema.nowIso();
        const tradeId = Schema.newTradeId();
        const injId   = Schema.newInjectionId();
        const userNote = this.addCapitalForm.note || '';

        // 1) capital_injections 记录
        const entry = {
          id:   injId,
          date: now,
          amount_cny:   amountCny,
          rate_at_time: rate,
          amount_u:     amountU,
          note: userNote,
          trade_id: tradeId,         // 与流水双向关联，删任一侧都级联
        };
        if (!Array.isArray(this.data.capital_injections)) {
          this.data.capital_injections = [];
        }
        this.data.capital_injections.push(entry);

        // 2) 同步落一条 capital_in 流水（ticker 用 __CAPITAL__ 占位，aggregateTrades 不会聚合它）
        this.data.trades.push({
          id:       tradeId,
          datetime: now,
          platform: 'WALLET',
          ticker:   '__CAPITAL__',
          side:     'capital_in',
          qty:      0,
          price:    0,
          amount_u: amountU,
          fee_u:    0,
          note:     `本金追加 ¥${amountCny.toFixed(0)} @ ${rate}` + (userNote ? ` · ${userNote}` : ''),
          cap_inj_id: injId,
        });

        // 3) 同步把 amount_u 加到 WALLET 现金（不存在则建一行）
        const walletIdx = this.data.cash.findIndex(c => c.platform === 'WALLET');
        if (walletIdx >= 0) {
          this.data.cash[walletIdx].amount_u = (this.data.cash[walletIdx].amount_u || 0) + amountU;
          this.data.cash[walletIdx].updated_at = now;
        } else {
          this.data.cash.push({
            platform: 'WALLET',
            amount_u: amountU,
            updated_at: now,
            note: '待配置资产',
          });
        }

        // 4) 同步 settings.principal_cny（快照 / 旧代码读这个字段）
        this.data.settings.principal_cny = this.data.capital_injections
          .reduce((s, x) => s + (x.amount_cny || 0), 0);

        await this.storage.save(this.data);
        this.recompute();
        this.toast(`已追加 ¥${amountCny.toFixed(0)}（${amountU.toFixed(2)} U → WALLET）`);
        this.closeAddCapitalModal();
      } catch (e) {
        this.addCapitalError = e?.message || String(e);
      }
    },

    // ----------------------------------------------------------------
    // 一次性清理一笔本金（inj + trade + WALLET 现金）。
    // 入口可能是「本金历史」modal 的删除按钮，也可能是流水页删除一条 capital_in 流水。
    // 两边都走这个 helper，避免递归 / 状态错位。
    // injId 必传；caller 已经确认过 confirm，这里不再弹框。
    // ----------------------------------------------------------------
    async _purgeCapital(injId) {
      const list = this.data.capital_injections || [];
      const idx = list.findIndex(x => x.id === injId);
      if (idx < 0) throw new Error('本金记录不存在');
      const removed = list[idx];
      list.splice(idx, 1);

      // 删除对应流水（如果还在的话）
      if (removed.trade_id) {
        const tIdx = this.data.trades.findIndex(t => t.id === removed.trade_id);
        if (tIdx >= 0) this.data.trades.splice(tIdx, 1);
      }

      // 同步把 amount_u 从 WALLET 扣掉（不让 WALLET 现金为负 → 钳到 0）
      const walletIdx = this.data.cash.findIndex(c => c.platform === 'WALLET');
      if (walletIdx >= 0) {
        const next = (this.data.cash[walletIdx].amount_u || 0) - (removed.amount_u || 0);
        this.data.cash[walletIdx].amount_u = Math.max(0, next);
        this.data.cash[walletIdx].updated_at = Schema.nowIso();
      }

      this.data.settings.principal_cny = list.reduce(
        (s, x) => s + (x.amount_cny || 0), 0,
      );

      await this.storage.save(this.data);
      this.recompute();
    },

    async deleteCapitalInjection(id) {
      if (!confirm('确认删除这笔本金记录？关联的流水也会一并删除，WALLET 现金会回退。')) return;
      try {
        await this._purgeCapital(id);
        this.toast('已删除本金记录');
      } catch (e) {
        this.toast(`删除失败：${e?.message || e}`);
      }
    },

    // ============================================================
    // Phase 4: 手动价格管理
    // ============================================================
    openManualPriceModal() {
      this.manualPriceForm = { ticker: '', priceU: '', note: '' };
      this.manualPriceFormError = '';
      this.showManualPriceModal = true;
      this.$nextTick(() => this.renderIcons());
    },

    closeManualPriceModal() {
      this.showManualPriceModal = false;
      this.manualPriceFormError = '';
    },

    async submitManualPrice() {
      this.manualPriceFormError = '';
      try {
        if (!this.manualPriceForm.ticker || !this.manualPriceForm.priceU) {
          throw new Error('股票代码和价格为必填');
        }
        const ticker = this.manualPriceForm.ticker.toUpperCase();
        const priceU = Number(this.manualPriceForm.priceU);
        if (priceU <= 0) {
          throw new Error('价格必须 > 0');
        }

        if (!this.data.manual_prices) {
          this.data.manual_prices = [];
        }

        // 检查是否已存在
        const idx = this.data.manual_prices.findIndex(p => p.ticker === ticker);
        const entry = {
          ticker,
          price_u: priceU,
          updated_at: Schema.nowIso(),
          note: this.manualPriceForm.note || '手动维护',
        };

        if (idx >= 0) {
          this.data.manual_prices[idx] = entry;
        } else {
          this.data.manual_prices.push(entry);
        }

        // 同步到 price_cache
        this.data.price_cache[ticker] = {
          price_u: priceU,
          updated_at: entry.updated_at,
          source: 'manual',
        };

        await this.storage.save(this.data);
        this.recompute();
        this.toast('手动价格已保存');
        this.closeManualPriceModal();
      } catch (e) {
        this.manualPriceFormError = e?.message || String(e);
      }
    },

    async deleteManualPrice(ticker) {
      if (!confirm(`确认删除 ${ticker} 的手动价格？`)) return;
      try {
        this.data.manual_prices = this.data.manual_prices.filter(p => p.ticker !== ticker);
        // 同时从 price_cache 移除
        delete this.data.price_cache[ticker];
        await this.storage.save(this.data);
        this.recompute();
        this.toast('手动价格已删除');
      } catch (e) {
        this.toast(`删除失败：${e?.message || e}`);
      }
    },

    // ============================================================
    // v6: 快速调整面板
    //
    // 输入语法（parseAdjustInput）：
    //   +N    → 当前值 + N
    //   -N    → 当前值 - N
    //   N     → 直接覆盖为 N
    //
    // 三类调整：
    //   1) 现金：直接改 cash（不写流水）
    //   2) 跨平台互转：从源平台扣 X，目标平台加 X（不写流水）
    //   3) 持仓数量：生成 fee_adjust 流水（qty=delta, price=0）
    //
    // 现金 + 互转的执行策略：把两者合并成「每平台一个最终目标值」，
    // 然后单次 setCash 写入，避免 transfer 先扣后加的非原子性问题。
    //
    // 校验：所有最终值 ≥ 0，否则整批拒绝（一处错全部不写盘）。
    // ============================================================
    openQuickAdjustModal() {
      this.resetQuickAdjustForm();
      this.showQuickAdjustModal = true;
      this.$nextTick(() => this.renderIcons());
    },

    closeQuickAdjustModal() {
      this.showQuickAdjustModal = false;
      this.resetQuickAdjustForm();
    },

    resetQuickAdjustForm() {
      this.quickAdjustForm = {
        cash:     { BN: '', BIT: '', WALLET: '' },
        holdings: {},
        transfer: { from: 'WALLET', to: 'BN', amount: '' },
      };
      this.quickAdjustError = '';
      this.quickAdjustSubmitting = false;
    },

    // ---- 行数据源（模板用 x-for 渲染） ----
    get quickAdjustCashRows() {
      const platforms = this.data?.settings?.platforms || [
        { id: 'BN', name: 'Binance' }, { id: 'BIT', name: 'Bitget' }, { id: 'WALLET', name: '待配置' },
      ];
      return platforms.map(p => ({
        platform: p.id,
        name:     p.name || p.id,
        current:  this.cash.find(c => c.platform === p.id)?.amountU ?? 0,
      }));
    },

    get quickAdjustHoldingRows() {
      // 直接按当前 holdings 顺序展开（已经是「平台 → 市值降序」）
      return this.holdings.map(h => ({
        key:      `${h.platform}_${h.ticker}`,
        platform: h.platform,
        ticker:   h.ticker,
        nameCn:   h.nameCn || h.ticker,
        current:  h.qty,
      }));
    },

    // ---- 单行预览（纯函数，方便模板里直接调用，不踩响应式坑） ----
    // 注意：互转影响现金行的最终值，所以现金 preview 要把 transfer 也叠进来
    quickAdjustCashPreview(platform) {
      const raw = (this.quickAdjustForm.cash[platform] || '').trim();
      const cur = this.cash.find(c => c.platform === platform)?.amountU ?? 0;

      // 没填 input 时也要看 transfer 是否影响本平台
      const tr = this._quickAdjustTransferParsed();
      let target = cur;
      let parseOK = true;
      let parseErr = '';
      let parsedDelta = 0;

      if (raw) {
        const parsed = parseAdjustInput(raw, cur);
        if (!parsed.ok) {
          return { changed: true, error: parsed.error, target: null, delta: null, deltaText: '' };
        }
        target = parsed.target;
        parsedDelta = parsed.delta;
      }

      // 叠加 transfer 影响
      if (tr.ok && tr.amount > 0 && tr.from !== tr.to) {
        if (tr.from === platform) target -= tr.amount;
        if (tr.to   === platform) target += tr.amount;
      }

      const changed = raw !== '' || (tr.ok && tr.amount > 0 && (tr.from === platform || tr.to === platform));
      if (!changed) return { changed: false, error: '', target: cur, delta: 0, deltaText: '' };

      if (target < 0) {
        return { changed: true, error: `终值 < 0（${target.toFixed(2)} U）`, target, delta: target - cur, deltaText: '' };
      }
      const delta = target - cur;
      const deltaText = `(${delta >= 0 ? '+' : ''}${(+delta.toFixed(2))})`;
      return { changed: true, error: '', target, delta, deltaText };
    },

    quickAdjustHoldingPreview(key) {
      const raw = (this.quickAdjustForm.holdings[key] || '').trim();
      if (!raw) return { changed: false, error: '', target: 0, delta: 0, deltaText: '' };
      const h = this.holdings.find(x => `${x.platform}_${x.ticker}` === key);
      if (!h) return { changed: false, error: '', target: 0, delta: 0, deltaText: '' };
      const cur = h.qty;
      const parsed = parseAdjustInput(raw, cur);
      if (!parsed.ok) return { changed: true, error: parsed.error, target: null, delta: null, deltaText: '' };
      if (parsed.target < 0) {
        return { changed: true, error: `数量 < 0（${parsed.target}）`, target: parsed.target, delta: parsed.delta, deltaText: '' };
      }
      const deltaText = `(${parsed.delta >= 0 ? '+' : ''}${+parsed.delta.toFixed(8)})`;
      return { changed: true, error: '', target: parsed.target, delta: parsed.delta, deltaText };
    },

    // 互转解析（内部用）—— 不和现金叠加余额检查，那个在 transferPreview 里做
    _quickAdjustTransferParsed() {
      const t = this.quickAdjustForm.transfer;
      const raw = (t.amount + '').trim();
      if (!raw) return { ok: false, active: false, amount: 0, from: t.from, to: t.to, error: '' };
      const amount = Number(raw);
      if (!isFinite(amount) || amount <= 0) {
        return { ok: false, active: true, amount: 0, from: t.from, to: t.to, error: '金额必须 > 0' };
      }
      if (t.from === t.to) {
        return { ok: false, active: true, amount, from: t.from, to: t.to, error: '源/目标平台不能相同' };
      }
      return { ok: true, active: true, amount, from: t.from, to: t.to, error: '' };
    },

    get quickAdjustTransferPreview() {
      const tr = this._quickAdjustTransferParsed();
      if (!tr.active) return { active: false, error: '' };
      if (tr.error)   return { active: true, error: tr.error };
      // 余额检查（叠加源平台的 cash input 后再判断）
      const sourceCashPreview = this.quickAdjustCashPreview(tr.from);
      // preview.target 已经把 transfer 自身扣过了；上面校验 < 0 也已发出。这里如果它有 error，统一通过 hasError 体现
      return { active: true, error: '' };
    },

    // 提交时计算出的完整 diff 列表 —— 模板"即将提交的变更"区也用这个
    // 每项：{ kind, tag, text, error?, _exec?: {fn, args} }
    get quickAdjustDiff() {
      const items = [];
      if (!this.data) return items;
      const f = this.quickAdjustForm;

      // 算出每平台的终值（cash input + transfer 合并）
      const cashCur = {};
      const cashFinal = {};
      const platforms = ['BN', 'BIT', 'WALLET'];
      for (const p of platforms) {
        const cur = this.cash.find(c => c.platform === p)?.amountU ?? 0;
        cashCur[p]   = cur;
        cashFinal[p] = cur;
      }

      // 1. 现金 input —— 先应用 cash input 的 target，记录 raw delta
      const cashErrors = {};   // platform → 解析错误
      const cashRawDelta = {}; // platform → 原始用户意图 delta（不含 transfer）
      for (const p of platforms) {
        const raw = (f.cash[p] || '').trim();
        if (!raw) continue;
        const parsed = parseAdjustInput(raw, cashCur[p]);
        if (!parsed.ok) { cashErrors[p] = parsed.error; continue; }
        cashFinal[p] = parsed.target;
        cashRawDelta[p] = parsed.delta;
      }

      // 2. 互转
      const tr = this._quickAdjustTransferParsed();
      let trError = tr.error;
      if (tr.ok) {
        cashFinal[tr.from] -= tr.amount;
        cashFinal[tr.to]   += tr.amount;
      }

      // 3. 终值校验
      const cashOverdraft = {};
      for (const p of platforms) {
        if (cashFinal[p] < -1e-9) cashOverdraft[p] = cashFinal[p];
      }

      // 4. 输出 cash diff（只对实际变了的平台）
      for (const p of platforms) {
        const raw = (f.cash[p] || '').trim();
        if (!raw && !cashErrors[p]) continue;          // 没输入就不显示这行
        if (cashErrors[p]) {
          items.push({
            kind: 'cash', platform: p,
            tag: `${p} 现金`,
            text: `输入 "${raw}" 解析失败：${cashErrors[p]}`,
            error: cashErrors[p],
          });
          continue;
        }
        const userTarget = cashCur[p] + cashRawDelta[p];
        const delta = cashRawDelta[p];
        const sign = delta >= 0 ? '+' : '';
        let err = '';
        if (userTarget < -1e-9) err = `调整后 ${userTarget.toFixed(2)} < 0`;
        items.push({
          kind: 'cash', platform: p,
          target: userTarget, delta,
          tag: `${p} 现金`,
          text: `${cashCur[p].toFixed(2)} → ${userTarget.toFixed(2)} (${sign}${delta.toFixed(2)})`,
          error: err,
        });
      }

      // 5. transfer diff
      if (tr.active) {
        const text = trError
          ? `${tr.from} → ${tr.to} 金额 "${f.transfer.amount}"：${trError}`
          : `${tr.from} → ${tr.to} ${tr.amount.toFixed(2)} U（先扣源、后加目标）`;
        let err = trError;
        if (!err && cashOverdraft[tr.from] !== undefined) {
          err = `${tr.from} 余额不足（互转后 ${cashOverdraft[tr.from].toFixed(2)}）`;
        }
        items.push({
          kind: 'transfer',
          from: tr.from, to: tr.to, amount: tr.amount,
          tag: '互转',
          text,
          error: err,
        });
      }

      // 6. 现金终值若负但没有 transfer 行用来挂错，挂到对应 cash 行
      for (const p of platforms) {
        if (cashOverdraft[p] === undefined) continue;
        const row = items.find(x => x.kind === 'cash' && x.platform === p);
        if (row && !row.error) row.error = `叠加互转后 ${cashOverdraft[p].toFixed(2)} < 0`;
        if (!row) {
          // 用户只填了 transfer 没填 cash，但目标平台余额不足 —— 挂在 transfer 行就够了
        }
      }

      // 7. 持仓 diff
      for (const [key, raw0] of Object.entries(f.holdings)) {
        const raw = (raw0 || '').trim();
        if (!raw) continue;
        const h = this.holdings.find(x => `${x.platform}_${x.ticker}` === key);
        if (!h) continue;
        const parsed = parseAdjustInput(raw, h.qty);
        if (!parsed.ok) {
          items.push({
            kind: 'holding',
            platform: h.platform, ticker: h.ticker,
            tag: `${h.platform} · ${h.ticker}`,
            text: `输入 "${raw}" 解析失败：${parsed.error}`,
            error: parsed.error,
          });
          continue;
        }
        let err = '';
        if (parsed.target < -1e-9) err = `目标 ${parsed.target} < 0`;
        if (Math.abs(parsed.delta) < 1e-9) continue;          // 没变化跳过
        const sign = parsed.delta >= 0 ? '+' : '';
        items.push({
          kind: 'holding',
          platform: h.platform, ticker: h.ticker,
          delta: parsed.delta, target: parsed.target,
          tag: `${h.platform} · ${h.ticker}`,
          text: `${+h.qty.toFixed(8)} → ${+parsed.target.toFixed(8)} (${sign}${+parsed.delta.toFixed(8)}) · 写 fee_adjust 流水`,
          error: err,
        });
      }

      return items;
    },

    get quickAdjustHasError() {
      return this.quickAdjustDiff.some(it => it.error);
    },

    async submitQuickAdjust() {
      if (this.quickAdjustSubmitting) return;
      this.quickAdjustError = '';
      const diff = this.quickAdjustDiff;
      if (diff.length === 0) {
        this.quickAdjustError = '没有任何变更';
        return;
      }
      if (diff.some(it => it.error)) {
        this.quickAdjustError = '存在校验错误，请先修正';
        return;
      }

      this.quickAdjustSubmitting = true;
      try {
        // 合并 cash + transfer 算出每平台终值，单次 setCash（避免先扣后加的非原子性）
        const platforms = ['BN', 'BIT', 'WALLET'];
        const cashFinal = {};
        const cashCur   = {};
        for (const p of platforms) {
          cashCur[p]   = this.cash.find(c => c.platform === p)?.amountU ?? 0;
          cashFinal[p] = cashCur[p];
        }
        for (const it of diff) {
          if (it.kind === 'cash' && typeof it.target === 'number') {
            cashFinal[it.platform] = it.target;
          }
          if (it.kind === 'transfer') {
            cashFinal[it.from] -= it.amount;
            cashFinal[it.to]   += it.amount;
          }
        }

        // 写 cash
        for (const p of platforms) {
          if (Math.abs(cashFinal[p] - cashCur[p]) > 1e-9) {
            const cashRow = diff.find(it => it.kind === 'cash' && it.platform === p);
            const trRow   = diff.find(it => it.kind === 'transfer' && (it.from === p || it.to === p));
            let note = `${p} 现金`;
            if (cashRow && trRow)  note = `批量调整（含互转）`;
            else if (cashRow)      note = `批量调整 ${cashRow.text}`;
            else if (trRow)        note = trRow.from === p
              ? `转出 ${trRow.amount} → ${trRow.to}`
              : `转入 ${trRow.amount} ← ${trRow.from}`;
            this.setCash(p, cashFinal[p], note);
          }
        }

        // 写 fee_adjust 流水
        let feeAdjustCount = 0;
        for (const it of diff) {
          if (it.kind !== 'holding') continue;
          if (Math.abs(it.delta) < 1e-9) continue;
          const sign = it.delta >= 0 ? '+' : '';
          this.addTrade({
            platform: it.platform,
            ticker:   it.ticker,
            side:     'fee_adjust',
            qty:      it.delta,
            price:    0,
            fee_u:    0,
            amount_u: 0,
            note:     `批量调整 ${sign}${it.delta}`,
          });
          feeAdjustCount++;
        }

        this.toast(`✅ 已提交 ${diff.length} 项调整${feeAdjustCount ? `（含 ${feeAdjustCount} 条 fee_adjust 流水）` : ''}`);
        this.closeQuickAdjustModal();
      } catch (e) {
        console.error('[submitQuickAdjust] 错误:', e);
        this.quickAdjustError = `提交失败：${e?.message || e}（可能已部分写入，请检查持仓页）`;
      } finally {
        this.quickAdjustSubmitting = false;
      }
    },

    // ============================================================
    // 交易流水 CRUD（执行方案 §9 Phase 2 任务清单 · 交易流水 CRUD）
    //
    // 任一写入路径：
    //   1) 补齐 id / datetime
    //   2) Schema.validateTrade 校验，出错抛异常（调用方 UI 决定怎么显示）
    //   3) 更新 data.trades 并 recomputeAndSave
    //
    // 注：UI 端的录入表单 / 行内编辑等交互留到 Phase 3 实现。
    // ============================================================
    addTrade(trade) {
      if (!this.data) throw new Error('数据未就绪');
      const t = {
        id:       trade.id       || Schema.newTradeId(),
        datetime: trade.datetime || Schema.nowIso(),
        platform: trade.platform,
        ticker:   trade.ticker,
        side:     trade.side,
        qty:      Number(trade.qty) || 0,
        price:    Number(trade.price) || 0,
        fee_u:    trade.fee_u != null ? Number(trade.fee_u) : 0,
        amount_u: trade.amount_u != null ? Number(trade.amount_u) : (Number(trade.qty) * Number(trade.price)),
        note:     trade.note || '',
      };
      const errs = Schema.validateTrade(t);
      if (errs.length) throw new Error(`流水校验失败：${errs.join('；')}`);
      // 卖出超卖保护（数据完整性 §3.4）
      if (t.side === 'sell') {
        const remaining = this._currentQty(t.platform, t.ticker);
        if (t.qty > remaining + 1e-9) {
          throw new Error(`超卖：${t.platform} ${t.ticker} 当前持仓仅 ${remaining}`);
        }
      }
      this.data.trades.push(t);
      this.recomputeAndSave();
      return t;
    },

    updateTrade(id, patch) {
      if (!this.data) throw new Error('数据未就绪');
      const idx = this.data.trades.findIndex(t => t.id === id);
      if (idx < 0) throw new Error(`未找到流水 ${id}`);
      const merged = { ...this.data.trades[idx], ...patch, id };
      // 数字字段强转
      if (patch.qty      != null) merged.qty      = Number(patch.qty);
      if (patch.price    != null) merged.price    = Number(patch.price);
      if (patch.fee_u    != null) merged.fee_u    = Number(patch.fee_u);
      if (patch.amount_u != null) merged.amount_u = Number(patch.amount_u);
      const errs = Schema.validateTrade(merged);
      if (errs.length) throw new Error(`流水校验失败：${errs.join('；')}`);
      this.data.trades.splice(idx, 1, merged);
      this.recomputeAndSave();
      return merged;
    },

    deleteTrade(id) {
      if (!this.data) throw new Error('数据未就绪');
      const t = this.data.trades.find(x => x.id === id);
      if (!t) throw new Error(`未找到流水 ${id}`);

      // 删 capital_in 流水 → 走级联路径，连带删 inj + WALLET 现金回退
      // _purgeCapital 内部已经会处理 trade 那一边，这里不再自己 splice trades
      if (t.side === 'capital_in' && t.cap_inj_id) {
        // 异步 fire-and-forget；caller (confirmDeleteTrade) 已经确认过 confirm 了
        // recompute + save 会在 _purgeCapital 里跑完
        return this._purgeCapital(t.cap_inj_id).catch(e => {
          console.error('[trades] 级联删除本金失败:', e);
          this.toast(`删除失败：${e?.message || e}`);
        });
      }

      this.data.trades = this.data.trades.filter(x => x.id !== id);
      this.recomputeAndSave();
    },

    // 内部：拿到当前某 platform+ticker 的剩余数量（用于超卖校验）
    _currentQty(platform, ticker) {
      const h = this.holdings.find(x => x.platform === platform && x.ticker === ticker);
      return h ? h.qty : 0;
    },

    // ============================================================
    // 现金 CRUD（执行方案 §9 Phase 2 任务清单 · 现金 CRUD）
    //
    // 按 platform 唯一：同一平台只保留一条，重复写入即更新。
    // ============================================================
    setCash(platform, amountU, note) {
      if (!this.data) throw new Error('数据未就绪');
      const c = {
        platform,
        amount_u:   Number(amountU) || 0,
        updated_at: Schema.nowIso(),
        note:       note || '',
      };
      const errs = Schema.validateCash(c);
      if (errs.length) throw new Error(`现金校验失败：${errs.join('；')}`);
      const idx = this.data.cash.findIndex(x => x.platform === platform);
      if (idx < 0) this.data.cash.push(c);
      else this.data.cash.splice(idx, 1, { ...this.data.cash[idx], ...c });
      this.recomputeAndSave();
      return c;
    },

    // ---------- 格式化 ----------
    fmtU(v, decimals = 2) {
      if (v === null || v === undefined || isNaN(v)) return '—';
      return Number(v).toLocaleString('zh-CN', {
        minimumFractionDigits: decimals,
        maximumFractionDigits: decimals,
      }) + ' U';
    },
    fmtUSigned(v, decimals = 2) {
      if (v === null || v === undefined || isNaN(v)) return '—';
      const sign = v >= 0 ? '+' : '−';
      return sign + Math.abs(v).toLocaleString('zh-CN', {
        minimumFractionDigits: decimals,
        maximumFractionDigits: decimals,
      }) + ' U';
    },
    fmtCNY(v) {
      if (v === null || v === undefined || isNaN(v)) return '—';
      return '¥' + Number(v).toLocaleString('zh-CN', {
        minimumFractionDigits: 0, maximumFractionDigits: 0,
      });
    },
    fmtCNYSigned(v) {
      if (v === null || v === undefined || isNaN(v)) return '—';
      const sign = v >= 0 ? '+' : '−';
      return sign + '¥' + Math.abs(v).toLocaleString('zh-CN', {
        minimumFractionDigits: 0, maximumFractionDigits: 0,
      });
    },
    fmtPrice(v) {
      if (v === null || v === undefined || isNaN(v)) return '—';
      const decimals = Math.abs(v) < 100 ? 4 : 2;
      return Number(v).toLocaleString('zh-CN', {
        minimumFractionDigits: 2,
        maximumFractionDigits: decimals,
      });
    },

    // ---------- 图表 ----------
    pieChart: null,
    pnlChart: null,
    pieChartDimension: 'platform', // 'platform' / 'ticker' / 'industry'

    renderCharts() {
      // data 还没就位（向导未完成 / load 失败）→ 不画图
      // 避免 echarts.init 在不可见容器上跑（容器尺寸=0）/ 空 holdings 喂入触发奇怪报错
      if (!this.data || this.showWizard) return;
      this.renderPieChart();
      this.renderPnlChart();
      if (!this._resizeBound) {
        this._resizeBound = true;
        window.addEventListener('resize', () => {
          if (this.pieChart) this.pieChart.resize();
          if (this.pnlChart) this.pnlChart.resize();
        });
      }
    },

    renderPieChart() {
      const el = document.getElementById('pieChart');
      if (!el || !window.echarts) return;
      if (this.pieChart) this.pieChart.dispose();
      this.pieChart = echarts.init(el);

      let data = [];
      let colorMap = {};

      if (this.pieChartDimension === 'platform') {
        // 按平台聚合
        const platformAgg = {};
        for (const h of this.holdings) {
          platformAgg[h.platform] = (platformAgg[h.platform] || 0) + h.marketU;
        }
        for (const c of this.cash) {
          platformAgg[`${c.platform} 现金`] = c.amountU;
        }
        data = Object.entries(platformAgg).map(([name, value]) => ({
          name, value: +value.toFixed(2),
        }));
        colorMap = {
          'BN': '#1F3864', 'BIT': '#C55A11', 'WALLET': '#5B9BD5',
          'BN 现金': '#93C5FD', 'BIT 现金': '#FCD9B6', 'WALLET 现金': '#BFD7F0',
        };
      } else if (this.pieChartDimension === 'ticker') {
        // 按品种聚合
        const tickerAgg = {};
        for (const h of this.holdings) {
          const key = `${h.ticker} (${h.nameCn})`;
          tickerAgg[key] = (tickerAgg[key] || 0) + h.marketU;
        }
        // 现金合并
        const totalCash = this.cash.reduce((s, c) => s + c.amountU, 0);
        if (totalCash > 0) {
          tickerAgg['现金'] = totalCash;
        }
        data = Object.entries(tickerAgg).map(([name, value]) => ({
          name, value: +value.toFixed(2),
        }));
        // 自动颜色
        const colors = ['#1F3864', '#C55A11', '#10B981', '#F59E0B', '#EF4444', '#8B5CF6', '#06B6D4', '#EC4899'];
        data.forEach((d, i) => {
          colorMap[d.name] = colors[i % colors.length];
        });
      } else if (this.pieChartDimension === 'industry') {
        // 按行业聚合
        const industryAgg = {};
        for (const h of this.holdings) {
          const industry = this.data?.ticker_meta?.[h.ticker]?.industry || '其他';
          industryAgg[industry] = (industryAgg[industry] || 0) + h.marketU;
        }
        // 现金
        const totalCash = this.cash.reduce((s, c) => s + c.amountU, 0);
        if (totalCash > 0) {
          industryAgg['现金'] = totalCash;
        }
        data = Object.entries(industryAgg).map(([name, value]) => ({
          name, value: +value.toFixed(2),
        }));
        colorMap = {
          '科技': '#1F3864',
          'ETF': '#C55A11',
          '现金': '#93C5FD',
          '其他': '#94A3B8',
        };
      }

      this.pieChart.setOption({
        tooltip: {
          trigger: 'item',
          formatter: (p) => `${p.name}<br/><b>${p.value} U</b> (${p.percent}%)`,
        },
        legend: {
          orient: 'horizontal', bottom: 0, icon: 'circle',
          textStyle: { fontSize: 11, color: '#64748B' },
        },
        series: [{
          name: '资产分布', type: 'pie',
          radius: ['52%', '72%'], center: ['50%', '44%'],
          avoidLabelOverlap: true,
          itemStyle: { borderColor: '#fff', borderWidth: 2, borderRadius: 4 },
          label: { show: true, formatter: '{b}\n{d}%', fontSize: 11, color: '#475569' },
          labelLine: { length: 8, length2: 6 },
          data: data.map(d => ({ ...d, itemStyle: { color: colorMap[d.name] || '#94A3B8' } })),
        }],
      });
    },

    renderPnlChart() {
      const el = document.getElementById('pnlChart');
      if (!el || !window.echarts) return;
      if (this.pnlChart) this.pnlChart.dispose();
      this.pnlChart = echarts.init(el);

      const items = this.holdings.map(h => ({
        name: `${h.platform}_${h.ticker}`,
        value: +h.pnlU.toFixed(2),
      })).sort((a, b) => b.value - a.value);

      this.pnlChart.setOption({
        grid: { left: 80, right: 16, top: 12, bottom: 28 },
        tooltip: {
          trigger: 'axis', axisPointer: { type: 'shadow' },
          formatter: (p) => `${p[0].name}<br/><b>${p[0].value >= 0 ? '+' : ''}${p[0].value} U</b>`,
        },
        xAxis: {
          type: 'value',
          axisLine: { show: false }, axisTick: { show: false },
          splitLine: { lineStyle: { color: '#F1F5F9' } },
          axisLabel: { color: '#94A3B8', fontSize: 10 },
        },
        yAxis: {
          type: 'category', inverse: true,
          data: items.map(d => d.name),
          axisLine: { show: false }, axisTick: { show: false },
          axisLabel: { color: '#475569', fontSize: 11 },
        },
        series: [{
          type: 'bar',
          data: items.map(d => ({
            value: d.value,
            itemStyle: { color: d.value >= 0 ? '#10B981' : '#EF4444', borderRadius: [0, 4, 4, 0] },
          })),
          label: {
            show: true, position: 'right',
            formatter: (p) => (p.value >= 0 ? '+' : '') + p.value,
            fontSize: 10, color: '#475569',
          },
          barWidth: 14,
        }],
      });
    },

    // ---------- Toast ----------
    toast(msg) {
      const t = document.createElement('div');
      t.className = 'toast-msg';
      t.style.cssText = [
        'position:fixed', 'bottom:24px', 'right:24px',
        'padding:10px 16px', 'background:#0F172A', 'color:#fff',
        'font-size:13px', 'border-radius:8px',
        'box-shadow:0 8px 24px rgba(15,23,42,.25)',
        'z-index:9999', 'opacity:0',
        'transform:translateY(8px)',
        'transition:opacity .2s, transform .2s',
      ].join(';');
      t.textContent = msg;
      document.body.appendChild(t);
      requestAnimationFrame(() => {
        t.style.opacity = '1';
        t.style.transform = 'translateY(0)';
      });
      setTimeout(() => {
        t.style.opacity = '0';
        t.style.transform = 'translateY(8px)';
        setTimeout(() => t.remove(), 220);
      }, 2400);
    },
  };
}

// 暴露给 Alpine x-data
window.portfolioApp = portfolioApp;
