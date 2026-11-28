/* 主题预置：在样式加载前定好 data-theme，避免深色用户首屏闪白。
   设计稿为「深色优先」，因此首次访问默认深色，用户手动切换后按记忆恢复。
   单独成文件是为了符合服务端 CSP（script-src 'self' 不允许内联脚本）。 */
(function () {
  var theme = 'dark';
  try {
    var saved = localStorage.getItem('agentchat-theme');
    theme = saved === 'light' || saved === 'dark' ? saved : 'dark';
  } catch (_) {
    theme = 'dark';
  }
  document.documentElement.dataset.theme = theme;
  var meta = document.getElementById('themeColor');
  if (meta) meta.setAttribute('content', theme === 'dark' ? '#0A0A0B' : '#f4f4f7');
})();