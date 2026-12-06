// src/public/tabellen-nav.js
// Tastatur-Navigation in den Punkte-Tabellen (Matrix, Finalisierung):
//  - Pfeil hoch/runter springt in dieselbe Spalte der vorigen/nächsten Zeile,
//    statt den Zahlenwert zu verändern. Am Tabellenende geht es in der nächsten
//    Tabelle (nächster Bereich) weiter. Gesperrte Felder werden übersprungen.
//  - Beim Betreten eines Feldes wird der Inhalt markiert, damit Tippen ihn
//    direkt überschreibt.
// Der Fokuswechsel löst wie gewohnt "change" aus, d. h. der Wert wird gespeichert.
(function () {
  const SELEKTOR = 'table.bogen .feld-input';

  // Alle bedienbaren Felder einer Spalte, in Dokumentreihenfolge über alle Tabellen.
  function felderDerSpalte(spalte) {
    const out = [];
    document.querySelectorAll('table.bogen tbody tr').forEach((tr) => {
      const td = tr.cells[spalte];
      const inp = td && td.querySelector('.feld-input');
      if (inp && !inp.disabled) out.push(inp);
    });
    return out;
  }

  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'ArrowUp' && ev.key !== 'ArrowDown') return;
    if (ev.altKey || ev.ctrlKey || ev.metaKey || ev.shiftKey) return;
    const inp = ev.target;
    if (!inp.matches || !inp.matches(SELEKTOR)) return;
    const td = inp.closest('td');
    if (!td) return;
    ev.preventDefault(); // kein Hoch-/Runterzählen
    const ziel = nachbar(inp, ev.key === 'ArrowDown' ? 1 : -1);
    if (ziel) ziel.focus();
  });

  // Nächstes (richtung 1) bzw. voriges (-1) bedienbares Feld derselben Spalte.
  function nachbar(inp, richtung) {
    const td = inp.closest('td');
    if (!td) return null;
    const felder = felderDerSpalte(td.cellIndex);
    return felder[felder.indexOf(inp) + richtung] || null;
  }
  // Auch für Enter in der Matrix (schriftlich-calc.js).
  window.TabellenNav = { nachbar };

  document.addEventListener('focusin', (ev) => {
    const inp = ev.target;
    if (!inp.matches || !inp.matches(SELEKTOR)) return;
    // Nach dem Fokus markieren (sonst hebt der Klick die Markierung wieder auf).
    setTimeout(() => { if (document.activeElement === inp) inp.select(); }, 0);
  });
})();
