/* ============================================================
 * Service Worker —— 自毁脚本（kill switch）
 *
 * 2026-06-26 起，本项目不再使用 PWA 缓存。
 *
 * 为什么不直接删文件？
 *   浏览器里老用户的 SW 实例可能仍在拦截请求；只有当浏览器抓到一个"新的
 *   service-worker.js 文件且内容跟旧版不同"时，才会触发 update → 装新 SW。
 *   所以本文件必须保留，且必须能 install/activate，借此机会清掉所有 caches
 *   并 unregister 自己。
 *
 * 怎么用？
 *   - 这一版（v∞-kill）部署后，老用户第一次访问就会自动卸载。
 *   - 新用户访问时 app.js 不再 register，永远不会装 SW。
 *   - 1-2 周后所有朋友都更新过一次 → 可以把这个文件彻底删掉。
 *
 * 注意：
 *   - 不能在 fetch 里 respondWith，否则又拦截了请求。
 *   - install 必须 skipWaiting，activate 必须 clients.claim() 才能立刻接管。
 * ========================================================= */

self.addEventListener('install', (event) => {
  // 立即激活，不等老 SW 自然过期
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    try {
      // 1) 清空所有 caches（包括历史 portfolio-v1..v11）
      const names = await caches.keys();
      await Promise.all(names.map((n) => caches.delete(n)));
      console.log('[SW kill] 已清空 caches:', names);

      // 2) 接管所有打开的页面（这样下面 unregister 能立刻生效）
      await self.clients.claim();

      // 3) unregister 自己
      await self.registration.unregister();
      console.log('[SW kill] 已 unregister 自己');

      // 4) 通知所有打开的标签页：刷新一下拿真实网络资源
      const wins = await self.clients.matchAll({ type: 'window' });
      for (const w of wins) {
        try { w.navigate(w.url); } catch (e) { /* ignore */ }
      }
    } catch (e) {
      console.warn('[SW kill] 清理失败:', e);
    }
  })());
});

// 关键：不 respondWith，让所有请求走真实网络
self.addEventListener('fetch', () => { /* no-op */ });
