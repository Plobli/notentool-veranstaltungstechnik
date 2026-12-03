// Schnellere Tooltips statt der träge verzögerten Browser-Tooltips: erscheinen
// nach kurzer Verweildauer (VERZOEGERUNG); ist schon einer offen, kommt der
// nächste beim Weiterfahren sofort.
// Beim Überfahren eines Elements mit title-Attribut wird der Text in
// data-tip verschoben (damit der native Tooltip nicht zusätzlich erscheint)
// und in einer eigenen Blase angezeigt. Bei Tastaturfokus sofort.
(function () {
  const blase = document.createElement('div');
  blase.className = 'tooltip-blase';
  blase.setAttribute('role', 'tooltip');
  blase.hidden = true;
  document.addEventListener('DOMContentLoaded', () => document.body.appendChild(blase));

  const VERZOEGERUNG = 300; // ms Verweildauer, bevor ein Tooltip erscheint
  const NACHLAUF = 400; // ms nach dem Schließen, in denen der nächste sofort kommt
  let aktiv = null;
  let timer = null;
  let zuletztSichtbar = 0;

  function ziel(el) {
    while (el && el !== document.body) {
      if (el.nodeType === 1 && (el.hasAttribute('title') || el.hasAttribute('data-tip'))) return el;
      el = el.parentNode;
    }
    return null;
  }

  // title -> data-tip, damit der verzögerte Browser-Tooltip nicht zusätzlich kommt.
  function uebernimmTitel(el) {
    if (el.hasAttribute('title')) {
      const t = el.getAttribute('title');
      el.removeAttribute('title');
      if (t) el.setAttribute('data-tip', t);
    }
  }

  function zeige(el) {
    uebernimmTitel(el);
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
    clearTimeout(timer);
    if (!blase.hidden) zuletztSichtbar = Date.now();
    aktiv = null;
    blase.hidden = true;
  }

  // Zeigt den Tooltip nach der Verzögerung – oder sofort, wenn gerade einer
  // offen ist bzw. eben erst geschlossen wurde.
  function planeZeigen(el) {
    clearTimeout(timer);
    uebernimmTitel(el);
    const warm = !blase.hidden || Date.now() - zuletztSichtbar < NACHLAUF;
    if (!blase.hidden) zuletztSichtbar = Date.now();
    blase.hidden = true;
    aktiv = el;
    if (warm) zeige(el);
    else timer = setTimeout(() => { if (aktiv === el) zeige(el); }, VERZOEGERUNG);
  }

  document.addEventListener('mouseover', (e) => {
    const el = ziel(e.target);
    if (el && el !== aktiv) planeZeigen(el);
    else if (!el && aktiv) verstecke();
  });
  document.addEventListener('focusin', (e) => {
    const el = ziel(e.target);
    if (el) zeige(el);
  });
  document.addEventListener('focusout', verstecke);
  window.addEventListener('scroll', verstecke, { passive: true });
})();
