// Sofort sichtbare Tooltips statt der verzögerten Browser-Tooltips.
// Beim Überfahren eines Elements mit title-Attribut wird der Text in
// data-tip verschoben (damit der native Tooltip nicht zusätzlich erscheint)
// und sofort in einer eigenen Blase angezeigt. Bei Tastaturfokus ebenso.
(function () {
  const blase = document.createElement('div');
  blase.className = 'tooltip-blase';
  blase.setAttribute('role', 'tooltip');
  blase.hidden = true;
  document.addEventListener('DOMContentLoaded', () => document.body.appendChild(blase));

  let aktiv = null;

  function ziel(el) {
    while (el && el !== document.body) {
      if (el.nodeType === 1 && (el.hasAttribute('title') || el.hasAttribute('data-tip'))) return el;
      el = el.parentNode;
    }
    return null;
  }

  function zeige(el) {
    if (el.hasAttribute('title')) {
      const t = el.getAttribute('title');
      el.removeAttribute('title');
      if (t) el.setAttribute('data-tip', t);
    }
    const text = el.getAttribute('data-tip');
    if (!text) return;
    aktiv = el;
    blase.textContent = text;
    blase.hidden = false;
    const r = el.getBoundingClientRect();
    const b = blase.getBoundingClientRect();
    let left = r.left + r.width / 2 - b.width / 2;
    left = Math.max(8, Math.min(left, window.innerWidth - b.width - 8));
    let top = r.bottom + 6;
    if (top + b.height > window.innerHeight - 8) top = r.top - b.height - 6;
    blase.style.left = `${left + window.scrollX}px`;
    blase.style.top = `${top + window.scrollY}px`;
  }

  function verstecke() {
    aktiv = null;
    blase.hidden = true;
  }

  document.addEventListener('mouseover', (e) => {
    const el = ziel(e.target);
    if (el && el !== aktiv) zeige(el);
    else if (!el && aktiv) verstecke();
  });
  document.addEventListener('focusin', (e) => {
    const el = ziel(e.target);
    if (el) zeige(el);
  });
  document.addEventListener('focusout', verstecke);
  window.addEventListener('scroll', verstecke, { passive: true });
})();
