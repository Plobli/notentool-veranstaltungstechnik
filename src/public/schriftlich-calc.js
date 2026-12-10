// src/public/schriftlich-calc.js
// Auto-Save des Auswertungsbogens (Matrix): Punkte werden beim Verlassen eines
// Feldes bzw. bei Enter gespeichert, Streichungen beim Anklicken. Der Server
// berechnet die Teilgebiet- und Gesamtpunkte und liefert sie zurück; damit
// werden die Ergebniszeilen verbindlich aktualisiert. Die Fragenanzahl je
// Bereich wird separat über ihr eigenes kleines Formular gespeichert.
(function () {
  // Deckt sowohl den Erfassungs-Bogen (#bogen-form) als auch die
  // Finalisierung (#final-form) ab. Die Ziel-URL kommt aus data-feld-url,
  // sonst wird sie aus dem Termin-Slug gebildet.
  const root = document.getElementById('bogen-form') || document.getElementById('final-form');
  if (!root) return;
  const statusEl = document.getElementById('autosave-status');
  if (statusEl) statusEl.textContent = 'Eingaben werden automatisch gespeichert.';
  const terminSlug = root.dataset.terminSlug;
  const feldUrl = root.dataset.feldUrl || `/pruefung/${terminSlug}/schriftlich/feld`;

  let statusTimer = null;
  function zeigeStatus(text, fehler) {
    if (!statusEl) return;
    statusEl.textContent = text;
    statusEl.classList.toggle('autosave-fehler', Boolean(fehler));
    if (statusTimer) clearTimeout(statusTimer);
    if (!fehler) {
      statusTimer = setTimeout(() => {
        statusEl.textContent = 'Eingaben werden automatisch gespeichert.';
      }, 2000);
    }
  }

  // Setzt die Bestanden-/Durchgefallen-Klassen einer Ergebniszelle.
  function statusKlassen(el, bestanden) {
    if (!el) return;
    el.classList.toggle('bestanden', Boolean(bestanden));
    el.classList.toggle('durchgefallen', !bestanden);
  }

  // Aktualisiert die Ergebniszeilen eines Prüflings aus der Server-Antwort.
  function ergebnisseAnwenden(prueflingId, data) {
    for (const [tgKey, erg] of Object.entries(data.teilgebiete)) {
      const cell = root.querySelector(
        `.tg-ergebnis[data-tg="${tgKey}"][data-pruefling="${prueflingId}"]`
      );
      // Aus dem Vortermin übernommene Bereiche bleiben unangetastet – ihre
      // Punktzahl stammt nicht aus dem aktuellen Bogen.
      if (cell && !cell.classList.contains('uebernommen')) {
        cell.textContent = erg.punkte;
        statusKlassen(cell, erg.bestanden);
      }
      // Rohpunkte (ohne Divisor/Faktor) – übernommene Bereiche ausgenommen.
      const roh = root.querySelector(
        `.tg-roh[data-tg="${tgKey}"][data-pruefling="${prueflingId}"]`
      );
      if (roh && !roh.classList.contains('zelle-uebernommen') && erg.summe !== undefined) {
        roh.textContent = erg.summe;
      }
      // WISO-Durchstreichung an die Server-Wahrheit angleichen.
      if (erg.gestrichenesFeld !== undefined && erg.gestrichenesFeld !== null) {
        aktualisiereStreichungAnzeige(prueflingId, tgKey, erg.gestrichenesFeld);
      }
    }
    const g = root.querySelector(`.gesamt-ergebnis[data-pruefling="${prueflingId}"]`);
    if (g) {
      g.textContent = data.gesamt;
      statusKlassen(g, data.bestanden);
      // Offen (Fachgespräch entscheidet): neutral statt rot.
      g.classList.toggle('offen', Boolean(data.offen));
      if (data.offen) g.classList.remove('durchgefallen');
    }
    const statusZelle = root.querySelector(
      `.gesamt-status[data-pruefling="${prueflingId}"]`
    );
    if (statusZelle) {
      statusZelle.classList.remove('bestanden', 'durchgefallen', 'mep', 'offen');
      const textEl = statusZelle.querySelector('.gesamt-status-text');
      const mepEl = statusZelle.querySelector('.mep-hinweis');
      let statusText;
      if (data.bestanden) {
        statusText = 'bestanden';
        statusZelle.classList.add('bestanden');
      } else if (data.offen) {
        statusText = 'offen';
        statusZelle.classList.add('offen');
      } else if (data.mepMoeglich) {
        statusText = 'nicht bestanden · MEp möglich';
        statusZelle.classList.add('mep');
      } else {
        statusText = 'nicht bestanden';
        statusZelle.classList.add('durchgefallen');
      }
      if (textEl) textEl.textContent = statusText;
      else statusZelle.textContent = statusText;
      if (mepEl) {
        mepEl.textContent = data.offen
          ? 'Gesamtergebnis hängt vom Fachgespräch ab'
          : data.mepMoeglich ? (data.mepText || '') : '';
      }
    }
  }

  // Setzt die Durchstreich-Optik der Zellen eines Teilgebiets/Prüflings.
  function aktualisiereStreichungAnzeige(prueflingId, tgKey, gestrichenesFeld) {
    const inputs = root.querySelectorAll(
      `.feld-input[data-tg="${tgKey}"][data-pruefling="${prueflingId}"]`
    );
    inputs.forEach((inp) => {
      if (inp.dataset.feld === 'gebunden') return;
      const td = inp.closest('td');
      if (!td) return;
      td.classList.toggle('zelle-gestrichen', inp.dataset.feld === gestrichenesFeld);
      const radio = td.querySelector('.strich-input');
      const label = td.querySelector('.strich-btn');
      const aktiv = inp.dataset.feld === gestrichenesFeld;
      if (radio) radio.checked = aktiv;
      if (label) label.classList.toggle('aktiv', aktiv);
    });
  }

  async function speichere(payload) {
    zeigeStatus('Speichern …');
    try {
      const res = await fetch(feldUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      ergebnisseAnwenden(payload.prueflingId, data);
      zeigeStatus('Gespeichert.');
    } catch (err) {
      zeigeStatus('Nicht gespeichert – bitte erneut versuchen.', true);
    }
  }

  // Klick irgendwo in die Punkt-Zelle fokussiert das Eingabefeld – außer der
  // Klick galt dem Streich-Button (✗).
  root.addEventListener('click', (ev) => {
    if (ev.target.closest('.strich-btn')) return;
    const zelle = ev.target.closest('td.feld-zelle');
    if (!zelle) return;
    const inp = zelle.querySelector('.feld-input');
    if (inp && ev.target !== inp) inp.focus();
  });

  // Harte Wertbegrenzung beim Tippen: nie über max (10 bzw. gebundenMax) und
  // nie unter min (0). Werte außerhalb werden sofort auf die Grenze gesetzt.
  root.addEventListener('input', (ev) => {
    const inp = ev.target;
    if (!inp.classList || !inp.classList.contains('feld-input')) return;
    if (inp.value === '') return;
    const n = parseFloat(inp.value);
    if (!Number.isFinite(n)) return;
    const max = inp.max !== '' ? Number(inp.max) : Infinity;
    const min = inp.min !== '' ? Number(inp.min) : -Infinity;
    if (n > max) inp.value = String(max);
    else if (n < min) inp.value = String(min);
  });

  // Punktefeld: speichern beim Verlassen (change deckt blur+Enter-Wertänderung ab).
  root.addEventListener('change', (ev) => {
    const inp = ev.target;
    if (!inp.classList || !inp.classList.contains('feld-input')) return;
    speichere({
      prueflingId: Number(inp.dataset.pruefling),
      teilgebiet: inp.dataset.tg,
      feld: inp.dataset.feld,
      punkte: inp.value,
    });
  });

  // Enter im Punktefeld: in dieselbe Spalte der nächsten Zeile springen (der
  // Fokuswechsel speichert per "change"). In der letzten Zeile: verlassen.
  root.addEventListener('keydown', (ev) => {
    const inp = ev.target;
    if (ev.key !== 'Enter') return;
    if (!inp.classList || !inp.classList.contains('feld-input')) return;
    ev.preventDefault();
    const naechstes = window.TabellenNav && window.TabellenNav.nachbar(inp, 1);
    if (naechstes) naechstes.focus();
    else inp.blur();
  });

  // Streichung: Radio-Klick speichert sofort.
  root.addEventListener('change', (ev) => {
    const radio = ev.target;
    if (!radio.classList || !radio.classList.contains('strich-input')) return;
    speichere({
      prueflingId: Number(radio.dataset.pruefling),
      teilgebiet: 'wiso',
      feld: radio.value,
      streichung: true,
    });
  });
})();
