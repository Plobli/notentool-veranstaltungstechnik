// src/public/fachgespraech-calc.js
// Fachgespräch-Bogen nach IHK-Protokollierbogen: je Bereich eine Tabelle mit
// Bewertungszeilen (Thema, Begründung, Skalenwert). Der Server berechnet
// Bereichspunkte, Gesamt, Status und Note.
//
// Zeilen, Speichern, Live-Aktualisierung und Präsenz erledigt die gemeinsame
// Logik in protokoll-live.js. Hier steht nur, was der Fachgespräch-Bogen
// zusätzlich hat: die Ergebnisanzeige, den manuellen Punkte-Override je Bereich
// und den Info-Knopf mit den Bewertungskriterien.
(function () {
  const root = document.getElementById('fg-form');
  if (!root || !window.ProtokollLive) return;

  function punkteZelle(kriterium) {
    return root.querySelector(`.fg-bereich-punkte[data-kriterium="${kriterium}"]`);
  }

  function bereichName(kriterium) {
    const el = root.querySelector(`.fg-bereich[data-kriterium="${kriterium}"] .fg-bereich-name`);
    return el ? el.textContent.trim() : kriterium;
  }

  // Ergebnisse des Servers anzeigen (aus einer Antwort oder dem Ereignis
  // `ergebnis`).
  function ergebnisseAnwenden(data) {
    for (const [key, k] of Object.entries(data.kriterien)) {
      const zelle = punkteZelle(key);
      if (!zelle) continue;
      const wert = zelle.querySelector('.fg-ergebnis-wert');
      // Nicht überschreiben, solange das Feld gerade editiert wird.
      if (wert && !wert.isContentEditable) wert.textContent = k.punkte;
      zelle.dataset.punkte = k.punkte;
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

  // Wird der Override dieses Bereichs gerade hier bearbeitet?
  function wirdBearbeitet(zelle) {
    const wert = zelle.querySelector('.fg-ergebnis-wert');
    return Boolean(wert && wert.isContentEditable);
  }

  // Merkt sich die Override-Version eines Bereichs. Während der eigenen
  // Bearbeitung nicht: dann bleibt die alte Version die Basis des Speicherns,
  // der Server erkennt den Konflikt und der andere bekommt seinen Wert gemeldet.
  // Stattdessen wird das Feld markiert.
  function uebernimmOverrideVersion(kriterium, version, name) {
    const zelle = punkteZelle(kriterium);
    if (!zelle || !(version > Number(zelle.dataset.overrideVersion))) return;
    if (wirdBearbeitet(zelle)) {
      zelle.classList.add('fg-fremd');
      zelle.dataset.fremd = name ? `von ${name} geändert` : 'inzwischen geändert';
      return;
    }
    zelle.dataset.overrideVersion = version;
  }

  const live = window.ProtokollLive.starte({
    root,
    ergebnisAnwenden: ergebnisseAnwenden,
    standAnwenden(stand) {
      for (const [key, o] of Object.entries(stand.override || {})) {
        uebernimmOverrideVersion(key, o.version, null);
      }
    },
    ereignisse: {
      override(d, eigenes) {
        if (!eigenes) uebernimmOverrideVersion(d.kriterium, d.version, d.von && d.von.name);
      },
    },
    // Präsenz: jemand bearbeitet die Bereichspunkte.
    fokusVon(el) {
      const wert = el.closest('.fg-ergebnis-wert');
      if (!wert || !wert.isContentEditable) return null;
      return { zeile: null, kriterium: wert.closest('.fg-bereich-punkte').dataset.kriterium, feld: 'override' };
    },
    zelleVon(fokus) {
      return fokus.feld === 'override' && fokus.kriterium ? punkteZelle(fokus.kriterium) : null;
    },
    konfliktText(d) {
      if (d.art !== 'override') return null;
      const name = (d.von && d.von.name) || 'Jemand';
      return {
        text:
          `${name} hat die Punkte für „${bereichName(d.kriterium)}“ gleichzeitig geändert – der spätere Eintrag gilt. ` +
          'Dein überschriebener Wert:',
        wert: d.verlorenerWert === null ? 'errechneter Wert (kein manueller Eintrag)' : String(d.verlorenerWert),
      };
    },
  });

  // Speichert den manuellen Punkte-Override eines Bereichs. punkte === '' setzt
  // zurück auf den errechneten Wert. Läuft über die Warteschlange der Live-
  // Logik, wird also bei fehlender Verbindung nachgereicht.
  function speichereOverride(kriterium, punkte) {
    const zelle = punkteZelle(kriterium);
    live.reihe({
      typ: 'frei',
      schluessel: `override:${kriterium}`,
      baue: () => ({
        url: `${live.basisUrl}/punkte`,
        daten: { kriterium, punkte, basis: Number(zelle.dataset.overrideVersion) || 0 },
      }),
      fertig(daten) {
        zelle.dataset.overrideVersion = daten.version;
        zelle.classList.remove('fg-fremd');
        delete zelle.dataset.fremd;
      },
    });
  }

  // Beendet das Inline-Editieren der Ergebnis-Zahl. Gespeichert wird nur, wenn
  // der Wert geändert wurde – oder ausdrücklich mit Enter bestätigt.
  function beendeOverrideEdit(wert, speichern, bestaetigt) {
    const zelle = wert.closest('.fg-bereich-punkte');
    wert.contentEditable = 'false';
    wert.classList.remove('fg-ergebnis-edit');
    const roh = wert.textContent.replace(/[^0-9]/g, '');
    const geaendert = wert.textContent.trim() !== zelle.dataset.editStart;
    delete zelle.dataset.editStart;
    if (speichern && (geaendert || bestaetigt)) {
      speichereOverride(zelle.dataset.kriterium, roh === '' ? '' : Number(roh));
    } else {
      // Unverändert oder abgebrochen: letzten Serverstand wieder anzeigen.
      wert.textContent = zelle.dataset.punkte;
      zelle.classList.remove('fg-fremd');
      delete zelle.dataset.fremd;
    }
    live.meldeFokus();
  }

  // Klick/Enter auf die Ergebnis-Zahl: inline editierbar machen.
  function starteOverrideEdit(wert) {
    if (wert.isContentEditable) return;
    const zelle = wert.closest('.fg-bereich-punkte');
    zelle.dataset.editStart = wert.textContent.trim();
    wert.contentEditable = 'true';
    wert.classList.add('fg-ergebnis-edit');
    wert.focus();
    // Gesamten Inhalt selektieren, damit direktes Tippen ersetzt.
    const range = document.createRange();
    range.selectNodeContents(wert);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    live.meldeFokus();
  }

  // Angezeigte Punkte je Bereich merken (für das Zurücksetzen nach Abbruch).
  root.querySelectorAll('.fg-bereich-punkte').forEach((zelle) => {
    const wert = zelle.querySelector('.fg-ergebnis-wert');
    if (wert) zelle.dataset.punkte = wert.textContent.trim();
  });

  // Enter/Escape in der editierbaren Ergebnis-Zahl: übernehmen bzw. abbrechen.
  // Enter/Leertaste auf der (noch nicht editierbaren) Zahl: Bearbeiten starten.
  root.addEventListener('keydown', (ev) => {
    const el = ev.target;
    if (!el.classList || !el.classList.contains('fg-ergebnis-wert')) return;
    if (!el.isContentEditable) {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        starteOverrideEdit(el);
      }
      return;
    }
    if (ev.key === 'Enter') {
      ev.preventDefault();
      beendeOverrideEdit(el, true, true);
      el.blur();
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      beendeOverrideEdit(el, false, false);
      el.blur();
    }
  });

  // Verlassen der editierbaren Ergebnis-Zahl: übernehmen.
  root.addEventListener('blur', (ev) => {
    const el = ev.target;
    if (el.classList && el.classList.contains('fg-ergebnis-wert') && el.isContentEditable) {
      beendeOverrideEdit(el, true, false);
    }
  }, true);

  // Klicks: Ergebnis-Zahl (Override) und Info-Knopf. Zeilen-Klicks behandelt
  // protokoll-live.js.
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
    }
  });
})();
