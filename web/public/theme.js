// Sets the saved appearance class on <html> before the page paints (Dark when nothing valid is saved). Kept as a file, not inline, so the strict Content-Security-Policy allows it. Same four names as web/src/lib/appearance.ts.
(function () {
  var all = ['light', 'dark', 'amoled', 'eink'], root = document.documentElement, pick = 'dark';
  try { var t = localStorage.getItem('vibmngr-appearance'); if (all.indexOf(t) !== -1) pick = t; } catch (e) {}
  for (var i = 0; i < all.length; i++) root.classList.remove('t-' + all[i]);
  root.classList.add('t-' + pick);
})();
