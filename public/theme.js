/* 主题预置：在样式加载前定好 data-theme，避免深色用户首屏闪白。
   单独成文件是为了符合服务端 CSP（script-src 'self' 不允许内联脚本）。 */
(function () {
  var theme = 'light';
  try {
    var saved = localStorage.getItem('agentchat-theme');
    theme = saved || (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  } catch (_) {
    theme = 'light';
  }
  document.documentElement.dataset.theme = theme;
  var meta = document.getElementById('themeColor');
  if (meta) meta.setAttribute('content', theme === 'dark' ? '#0e1420' : '#f3f5f9');
})();
