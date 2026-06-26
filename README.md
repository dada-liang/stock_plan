# 投资账户复核 · 网页版

> 本地优先的投资组合管理工具，支持桌面/iPad/手机多端同步

---

## ✨ 功能特性

- 📊 **实时持仓管理**：自动聚合交易流水，计算加权平均成本
- 💰 **多平台支持**：Binance、Bitget 等，可扩展
- 📈 **价格自动刷新**：接入 Finnhub API，60 秒缓存
- 📸 **历史快照**：每日自动快照，支持净值曲线
- 🎨 **精美图表**：ECharts 驱动的资产分布和盈亏分析
- 🌓 **暗黑模式**：护眼主题，一键切换
- 👁️ **隐私模式**：公共场合一键隐藏数字
- 💾 **本地优先**：数据存在本地文件或浏览器，完全掌控
- 📱 **PWA 支持**：添加到主屏，离线可用
- 🔄 **跨设备同步**：通过加密 Gist 同步（规划中）

---

## 🚀 快速开始

### 本地运行

```bash
# 启动本地服务器
cd 网页版
python -m http.server 8000

# 浏览器访问
http://localhost:8000
```

⚠️ **不要直接双击 `index.html`**，浏览器安全限制需要 HTTP 服务器

### 首次启动

1. 选择数据存放方式：
   - **桌面 Chrome**：选择本地文件夹（推荐）
   - **移动/Safari**：浏览器存储（自动选择）
2. 配置初始本金和汇率
3. 开始记录交易

---

## 📖 使用指南

### 1. 添加交易（三种模式）

- **快速记账**：输入金额自动计算数量（适合刚成交）
- **精确成交**：手动输入均价和数量（适合补录）
- **解析订单**：粘贴订单文本自动解析（Binance/Bitget）

### 2. 刷新价格

1. 设置 → 配置 Finnhub API Key（免费注册：https://finnhub.io/register）
2. 点击顶栏"刷新"按钮
3. 3秒内拉取所有价格并自动创建快照

### 3. 查看趋势

进入"趋势"Tab 查看：
- 总资产曲线（U 和 ¥ 双轴）
- 历史快照列表
- 时间范围：7天/30天/90天/全部

### 4. 导入 Excel 数据

```bash
pip install openpyxl
python excel_to_json.py ../投资账户持仓盈亏复核_中文版.xlsx data.json
```

将生成的 data.json 通过"导入已有数据"导入

---

## 🛠️ 技术栈

- **前端**：Alpine.js v3 + Tailwind CSS v3 + ECharts v5
- **图标**：Lucide Icons
- **存储**：File System API（桌面） + localStorage（移动）
- **PWA**：Service Worker + Manifest
- **API**：Finnhub（价格） + open.er-api（汇率）

---

## 📁 数据模型

**核心理念**：流水即真相

- 持仓由交易流水实时聚合（移动加权平均算法）
- 数据结构：`data.json`（见 `lib/schema.js`）
- 快照存储：`snapshots/` 文件夹（同日覆盖策略）

---

## 🌐 浏览器支持

| 设备 | 浏览器 | 功能 |
|---|---|---|
| Windows/macOS | Chrome 86+ / Edge 86+ | ✅ 完整（FS API） |
| Windows/macOS | Safari 16+ | ⚠️ 仅 localStorage |
| iPad/iPhone | Safari 16+ | ⚠️ 仅 localStorage + PWA |
| Android | Chrome 86+ | ✅ 完整 |

---

## ❓ 常见问题

**Q: 双击 index.html 打不开？**  
A: 需要 HTTP 服务器，运行 `python -m http.server 8000`

**Q: 快速记账提示"无法获取实时价格"？**  
A: 需先刷新价格或切换到"精确成交"模式

**Q: 数据存在哪里？**  
A: 桌面用户在选定的文件夹；移动用户在 localStorage

**Q: 如何备份数据？**  
A: 设置 → 导出 JSON（或直接复制 data.json 文件）

---

## 📊 开发进度

| Phase | 内容 | 状态 |
|---|---|---|
| 1 | UI 骨架 + 响应式 | ✅ |
| 2 | 数据层（FS API + localStorage） | ✅ |
| 3 | 持仓 CRUD + 移动加权平均 | ✅ |
| 4 | 价格接入（Finnhub + 缓存） | ✅ |
| 5 | 已卖出 + 图表完善 | ✅ |
| 6 | 历史快照 + 趋势曲线 | ✅ |
| 7 | PWA 离线支持 | ✅ |
| 8 | Excel 导入 + 文档 | ✅ |

**当前版本**: v0.2.0 (2026-06-24)

---

## 📄 文档

- [执行方案.md](./执行方案.md) - 完整设计文档（1380 行）
- [接手文档.md](./接手文档.md) - 接手指南
- [PROJECT_STATUS.md](./PROJECT_STATUS.md) - 项目状态

---

## 📄 许可证

MIT License

---

**开始记录你的投资旅程吧！** 📈
