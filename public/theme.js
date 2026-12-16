// Paper or night, decided before anything paints: the visitor's choice, else their device's setting.
(function () {
  var t = '';
  try { t = localStorage.getItem('tk.theme') || ''; } catch (e) { /* private mode */ }
  if (t !== 'light' && t !== 'dark') t = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', t);
  var m = document.querySelector('meta[name="theme-color"]');
  if (m) m.setAttribute('content', t === 'dark' ? '#0d0d0c' : '#f3f1ea');
})();
