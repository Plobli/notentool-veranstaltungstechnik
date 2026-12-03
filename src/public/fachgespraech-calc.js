// src/public/fachgespraech-calc.js
// Fachgespräch-Bogen nach IHK-Protokollierbogen: je Bereich eine Tabelle mit
// Bewertungszeilen (Thema, Begründung, Skalenwert). Auto-Save der Zeilenliste je
// Bereich; der Server berechnet Bereichspunkte, Gesamt, Status und Note zurück.
(function () {
  const root = document.getElementById('fg-form');
  if (!root) return;
  const prueflingId = root.dataset.pruefling;
  const terminSlug = root.dataset.terminSlug;
  const feldUrl = `/pruefung/${terminSlug}/fachgespraech/${prueflingId}/feld`;
  const punkteUrl = `/pruefung/${terminSlug}/fachgespraech/${prueflingId}/punkte`;
  const statusEl = document.getElementById('autosave-status');
  if (statusEl) statusEl.textContent = 'Eingaben werden automatisch gespeichert.';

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

  // Textarea an Inhalt anpassen (Auto-Grow).
  function autoGrow(ta) {
    ta.style.height = 'auto';
    ta.style.height = ta.scrollHeight + 'px';
  }

  // Ergebnisse aus der Server-Antwort anwenden.
  function ergebnisseAnwenden(data) {
    for (const [key, k] of Object.entries(data.kriterien)) {
      const zelle = root.querySelector(`.fg-bereich-punkte[data-kriterium="${key}"]`);
      if (!zelle) continue;
      const wert = zelle.querySelector('.fg-ergebnis-wert');
      // Nicht überschreiben, solange das Feld gerade editiert wird.
      if (wert && !wert.isContentEditable) wert.textContent = k.punkte;
      zelle.dataset.errechnet = k.errechnet;
      zelle.classList.toggle('fg-override', k.override !== null);
    }
    const gesamt = root.querySelector('.fg-gesamt');
    if (gesamt) {
      gesamt.textContent = data.gesamtpunkte;
      gesamt.classList.toggle('bestanden', data.bestanden);
      gesamt.classList.toggle('durchgefallen', !data.bestanden);
    }
    const status = root.querySelector('.fg-status');
    if (status) {
      status.classList.toggle('bestanden', data.bestanden);
      status.classList.toggle('durchgefallen', !data.bestanden);
      const txt = status.querySelector('.fg-status-text');
      if (txt) txt.textContent = data.bestanden ? 'bestanden' : 'nicht bestanden';
      const note = status.querySelector('.fg-note');
      if (note) note.textContent = 'Note: ' + data.note;
    }
  }

  // Liest die Zeilenliste eines Bereichs.
  function leseZeilen(bereich) {
    const zeilen = [];
    bereich.querySelectorAll('.fg-zeile').forEach((row) => {
      const thema = row.querySelector('.fg-thema');
      const begr = row.querySelector('.fg-begruendung');
      zeilen.push({
        thema: thema ? thema.value : '',
        begruendung: begr ? begr.value : '',
        skala: row.dataset.skala || '',
      });
    });
    return zeilen;
  }

  // Zeilennummern nach Änderungen neu setzen (nur die Nr, nicht den Löschen-Button).
  function nummeriere(bereich) {
    bereich.querySelectorAll('.fg-zeile .fg-zeile-nr .fg-nr').forEach((el, i) => {
      el.textContent = i + 1;
    });
  }

  async function speichere(bereich) {
    zeigeStatus('Speichern …');
    try {
      const res = await fetch(feldUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kriterium: bereich.dataset.kriterium, zeilen: leseZeilen(bereich) }),
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      ergebnisseAnwenden(await res.json());
      zeigeStatus('Gespeichert.');
    } catch (err) {
      zeigeStatus('Nicht gespeichert – bitte erneut versuchen.', true);
    }
  }

  // Speichert den manuellen Punkte-Override eines Bereichs. punkte === '' setzt
  // zurück auf den errechneten Wert.
  async function speichereOverride(kriterium, punkte) {
    zeigeStatus('Speichern …');
    try {
      const res = await fetch(punkteUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kriterium, punkte }),
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      ergebnisseAnwenden(await res.json());
      zeigeStatus('Gespeichert.');
    } catch (err) {
      zeigeStatus('Nicht gespeichert – bitte erneut versuchen.', true);
    }
  }

  // Beendet das Inline-Editieren der Ergebnis-Zahl und speichert den Override.
  function beendeOverrideEdit(wert, speichern) {
    const zelle = wert.closest('.fg-bereich-punkte');
    wert.contentEditable = 'false';
    wert.classList.remove('fg-ergebnis-edit');
    const roh = wert.textContent.replace(/[^0-9]/g, '');
    if (speichern) {
      speichereOverride(zelle.dataset.kriterium, roh === '' ? '' : Number(roh));
    } else {
      // Abbruch: sichtbaren Wert aus dem letzten Serverstand wiederherstellen.
      wert.textContent = zelle.classList.contains('fg-override')
        ? wert.textContent
        : zelle.dataset.errechnet;
    }
  }

  // Klick/Enter auf die Ergebnis-Zahl: inline editierbar machen.
  function starteOverrideEdit(wert) {
    if (wert.isContentEditable) return;
    wert.contentEditable = 'true';
    wert.classList.add('fg-ergebnis-edit');
    wert.focus();
    // Gesamten Inhalt selektieren, damit direktes Tippen ersetzt.
    const range = document.createRange();
    range.selectNodeContents(wert);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }

  // Neues Zeilen-Element (entspricht dem Server-Markup).
  function neueZeile(bereich) {
    const tr = document.createElement('tr');
    tr.className = 'fg-zeile';
    tr.dataset.skala = '';
    const skalaButtons = Array.from(bereich.querySelectorAll('.fg-zeile:first-child .fg-skala-btn'))
      .map((b) => `<button type="button" class="fg-skala-btn" data-skala="${b.dataset.skala}" title="${b.title || b.dataset.tip || ''}">${b.textContent}</button>`)
      .join('');
    tr.innerHTML =
      '<td class="fg-zeile-nr"><span class="fg-nr"></span>' +
        '<button type="button" class="fg-zeile-del" title="Zeile löschen" aria-label="Zeile löschen">✕</button></td>' +
      '<td class="fg-zelle"><textarea class="fg-thema" rows="1"></textarea></td>' +
      '<td class="fg-zelle"><textarea class="fg-begruendung" rows="1"></textarea></td>' +
      '<td class="fg-skala-zelle"><div class="fg-skala-wahl" role="group" aria-label="Bewertung">' + skalaButtons + '</div></td>';
    return tr;
  }

  function fuegeZeileHinzu(bereich, fokus) {
    const koerper = bereich.querySelector('.fg-zeilen');
    const tr = neueZeile(bereich);
    koerper.appendChild(tr);
    nummeriere(bereich);
    const ta = tr.querySelector('.fg-thema');
    autoGrow(ta);
    if (fokus && ta) ta.focus();
    return tr;
  }

  // Initiales Auto-Grow.
  root.querySelectorAll('.fg-thema, .fg-begruendung').forEach(autoGrow);

  // Tippen: Textarea mitwachsen.
  root.addEventListener('input', (ev) => {
    const el = ev.target;
    if (el.classList && (el.classList.contains('fg-thema') || el.classList.contains('fg-begruendung'))) {
      autoGrow(el);
    }
  });

  // Verlassen eines Textfeldes: Bereich speichern.
  root.addEventListener('change', (ev) => {
    const el = ev.target;
    if (el.classList && (el.classList.contains('fg-thema') || el.classList.contains('fg-begruendung'))) {
      const bereich = el.closest('.fg-bereich');
      if (bereich) speichere(bereich);
    }
  });

  // Enter im Thema/Begründung: neue Zeile (kein Zeilenumbruch); Shift+Enter = Umbruch.
  // Enter/Escape in der editierbaren Ergebnis-Zahl: übernehmen bzw. abbrechen.
  root.addEventListener('keydown', (ev) => {
    const el = ev.target;
    if (el.classList && el.classList.contains('fg-ergebnis-wert') && el.isContentEditable) {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        beendeOverrideEdit(el, true);
        el.blur();
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        beendeOverrideEdit(el, false);
        el.blur();
      }
      return;
    }
    if (ev.key !== 'Enter' || ev.shiftKey) return;
    if (!el.classList || !(el.classList.contains('fg-thema') || el.classList.contains('fg-begruendung'))) return;
    ev.preventDefault();
    const bereich = el.closest('.fg-bereich');
    speichere(bereich);
    fuegeZeileHinzu(bereich, true);
  });

  // Verlassen der editierbaren Ergebnis-Zahl: übernehmen.
  root.addEventListener('blur', (ev) => {
    const el = ev.target;
    if (el.classList && el.classList.contains('fg-ergebnis-wert') && el.isContentEditable) {
      beendeOverrideEdit(el, true);
    }
  }, true);

  // Klicks: Ergebnis-Zahl (Override), Info-Button, +Zeile und Skala-Buttons.
  root.addEventListener('click', (ev) => {
    const ergWert = ev.target.closest('.fg-ergebnis-wert');
    if (ergWert) {
      starteOverrideEdit(ergWert);
      return;
    }
    const info = ev.target.closest('.fg-info');
    if (info) {
      const header = info.closest('.fg-bereich-header');
      const beschreibung = header && header.querySelector('.fg-beschreibung');
      if (beschreibung) {
        const sichtbar = !beschreibung.hasAttribute('hidden');
        if (sichtbar) beschreibung.setAttribute('hidden', '');
        else beschreibung.removeAttribute('hidden');
        info.setAttribute('aria-expanded', String(!sichtbar));
      }
      return;
    }
    const add = ev.target.closest('.fg-zeile-add');
    if (add) {
      fuegeZeileHinzu(add.closest('.fg-bereich'), true);
      return;
    }
    const del = ev.target.closest('.fg-zeile-del');
    if (del) {
      const row = del.closest('.fg-zeile');
      const bereich = row.closest('.fg-bereich');
      const koerper = row.closest('.fg-zeilen');
      // Letzte verbleibende Zeile nicht entfernen, sondern leeren.
      if (koerper.querySelectorAll('.fg-zeile').length <= 1) {
        row.querySelectorAll('textarea').forEach((t) => { t.value = ''; autoGrow(t); });
        row.dataset.skala = '';
      } else {
        row.remove();
      }
      nummeriere(bereich);
      speichere(bereich);
      return;
    }
    const skalaBtn = ev.target.closest('.fg-skala-btn');
    if (skalaBtn) {
      const row = skalaBtn.closest('.fg-zeile');
      const wert = skalaBtn.dataset.skala;
      // Toggle: erneuter Klick auf denselben Wert setzt zurück.
      row.dataset.skala = row.dataset.skala === wert ? '' : wert;
      const bereich = row.closest('.fg-bereich');
      if (bereich) speichere(bereich);
    }
  });
})();
