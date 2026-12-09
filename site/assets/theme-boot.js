// Tema certo antes da primeira pintura: sem isto a página nascia escura e só clareava quando o módulo carregava.
// Script comum (não módulo) no <head>, porque a CSP das páginas da extensão não aceita script embutido no HTML.
(function () {
  try {
    var q = new URLSearchParams(location.search).get('theme');
    var p = {};
    try { p = JSON.parse(localStorage.getItem('trail.prefs') || '{}') || {}; } catch (e) { /* sem preferência salva */ }
    var t = q || p.theme;
    var r = t === 'light' ? 'light' : t === 'system' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : 'dark';
    document.documentElement.dataset.theme = r;
    document.documentElement.style.colorScheme = r;
  } catch (e) { /* fica o tema do HTML */ }
})();
