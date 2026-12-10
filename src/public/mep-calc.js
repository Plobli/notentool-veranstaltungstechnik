// src/public/mep-calc.js
// Mündliche Ergänzungsprüfung (§20 Abs. 3): Auswahl EINES schriftlichen Bereichs
// (der schlechter als "ausreichend" ist und den Ausschlag geben kann) plus eine
// Liste von Protokoll-Zeilen (Thema, Begründung, Skalenwert) wie beim
// Fachgespräch. Der Server rechnet das Bereichsergebnis 2:1
// (schriftlich:mündlich) und das Bestehen zurück.
// Bei einer MEP auf Veranlassung der IHK (data-ihk="1") ist jeder Bereich < 50
// wählbar; Statustext und -farbe kommen fertig vom Server, damit Bogen und
// Übersicht dasselbe zeigen.
//
// Zeilen, Speichern, Abgleich mit anderen Prüfern und Präsenz übernimmt
// protokoll-live.js. Hier steht nur, was diesen Bogen ausmacht: Bereichswahl,
// Option "IHK" und die Ergebnisanzeige. Das Ergebnis des Servers enthält auch
// den gespeicherten Bereich, die Option und die wählbaren Bereiche – so zeigen
// alle offenen Bögen dasselbe, sobald eine MEp gespeichert ist.
(function () {
  const root = document.getElementById('mep-form');
  if (!root || !window.ProtokollLive) return;
  const optionen = root.querySelector('.mep-bereich-optionen');
  const ihkBox = document.getElementById('mep-ihk');
  const ihkHinweis = document.querySelector('.mep-ihk-hinweis');
  const ihkErzwungen = document.querySelector('.mep-ihk-erzwungen');
  const loeschen = document.querySelector('.mep-loeschen');

  // Letztes Ergebnis des Servers (null, bis das erste eintrifft).
  let letztes = null;
  // Die eigene Bereichswahl, solange der Server sie noch nicht bestätigt hat.
  let bereichAuftrag = null;

  function istIhk() {
    return root.dataset.ihk === '1';
  }

  function gewaehlteOption() {
    return optionen.querySelector('input[name="mep-teilgebiet"]:checked');
  }

  function waehle(teilgebiet) {
    for (const input of optionen.querySelectorAll('input[name="mep-teilgebiet"]')) {
      input.checked = input.value === teilgebiet;
    }
  }

  // Modus des Bogens: regulär oder auf Veranlassung der IHK.
  function setzeModus(ihk) {
    root.dataset.ihk = ihk ? '1' : '0';
    if (ihkBox) ihkBox.checked = ihk;
    if (ihkHinweis) ihkHinweis.hidden = !ihk;
  }

  // Baut die wählbaren Bereiche neu, wenn der Server eine andere Liste meldet
  // als die angezeigte (z. B. hat ein anderer Prüfer die Option "IHK"
  // umgestellt). Entspricht dem Markup in views/mep/bogen.ejs.
  function zeichneAuswahl(auswahl) {
    const kurz = JSON.stringify(auswahl);
    if (kurz === optionen.dataset.auswahl) return;
    const gewaehlt = gewaehlteOption();
    const vorher = gewaehlt ? gewaehlt.value : null;
    const fokus = optionen.contains(document.activeElement) ? document.activeElement.value : null;
    optionen.dataset.auswahl = kurz;
    optionen.textContent = '';
    for (const a of auswahl) {
      const schriftlich = a.schriftlich === null || a.schriftlich === undefined ? '' : a.schriftlich;
      const label = document.createElement('label');
      label.className = 'mep-bereich-option';
      const input = document.createElement('input');
      input.type = 'radio';
      input.name = 'mep-teilgebiet';
      input.value = a.key;
      input.dataset.schriftlich = schriftlich;
      input.checked = a.key === vorher;
      const name = document.createElement('span');
      name.className = 'mep-bereich-name';
      name.textContent = a.name;
      const hinweis = document.createElement('span');
      hinweis.className = 'hinweis';
      hinweis.textContent = `schriftlich ${schriftlich}${a.hinweis ? ' · ' + a.hinweis : ''}`;
      label.append(input, ' ', name, ' ', hinweis);
      optionen.appendChild(label);
      if (a.key === fokus) input.focus();
    }
  }

  // Ergebnis des Servers anwenden: gemeinsamer Stand (nur mit gespeicherter
  // MEp) und Ergebnisanzeige.
  function ergebnisseAnwenden(e) {
    letztes = e;
    if (e.vorhanden) {
      setzeModus(Boolean(e.ihkVeranlasst));
      zeichneAuswahl(e.auswahl);
      // Eine eigene, noch nicht bestätigte Wahl nicht zurückdrehen.
      if (!bereichAuftrag) waehle(e.teilgebiet);
    }
    zeichneErgebnis();
  }

  function zeichneErgebnis() {
    const e = letztes;
    if (!e) return;

    const muendlich = root.querySelector('.mep-muendlich-wert');
    if (muendlich) muendlich.textContent = e.muendlich === null ? '–' : e.muendlich;

    // Solange die eigene Bereichswahl noch unterwegs ist (z. B. ohne
    // Verbindung), gehört das letzte Ergebnis zum vorherigen Bereich: Statt
    // veralteter Zahlen steht "…", bis der Server neu gerechnet hat.
    const wartet = Boolean(bereichAuftrag);

    // Ohne gespeicherte MEp gibt es noch kein Ergebnis: die schriftlichen
    // Punkte des hier vorgewählten Bereichs zeigen.
    const gewaehlt = gewaehlteOption();
    const vorgewaehlt = gewaehlt && gewaehlt.dataset.schriftlich !== '' ? gewaehlt.dataset.schriftlich : null;
    const schriftlich = e.vorhanden && !wartet ? e.schriftlich : vorgewaehlt;
    const schr = root.querySelector('.mep-schriftlich-wert');
    if (schr) schr.textContent = schriftlich === null ? '–' : schriftlich;

    const wirksam = e.wirksam && !wartet;
    const bereich = root.querySelector('.mep-bereich-nach');
    if (bereich) {
      bereich.textContent = wartet && e.wirksam ? '…' : wirksam ? e.bereichNachMep : '–';
      const bestanden = wirksam && e.bereichBestanden;
      bereich.classList.toggle('bestanden', Boolean(bestanden));
      bereich.classList.toggle('durchgefallen', Boolean(wirksam && !bestanden));
    }

    const status = root.querySelector('.mep-status');
    if (status) {
      // Text und Klasse liefert der Server (mepStatus()).
      for (const k of ['bestanden', 'offen', 'durchgefallen']) {
        status.classList.toggle(k, !wartet && e.statusKlasse === k);
      }
      const txt = status.querySelector('.mep-status-text');
      if (txt) txt.textContent = wartet && e.wirksam ? '…' : e.statusText;
    }

    // Option "auf Veranlassung der IHK": abwählbar nur, solange der gewählte
    // Bereich auch regulär zulässig ist.
    if (ihkBox) ihkBox.disabled = Boolean(e.ihkErzwungen);
    if (ihkErzwungen) ihkErzwungen.hidden = !e.ihkErzwungen;

    // Löschen gibt es nur, solange eine MEp gespeichert ist.
    if (loeschen) loeschen.hidden = !e.vorhanden;
  }

  // Kurze Mitteilungen über das, was andere am Bogen umgestellt haben. Je Art
  // bleibt nur die neueste stehen.
  const notizen = {};
  function notiz(art, text) {
    if (notizen[art]) notizen[art].remove();
    notizen[art] = live.zeigeHinweis(text);
  }

  function nameVon(d) {
    return (d.von && d.von.name) || 'Jemand';
  }

  const live = window.ProtokollLive.starte({
    root,
    ergebnisAnwenden: ergebnisseAnwenden,
    // Die erste Zeile legt die MEp an – mit dem hier gewählten Bereich und Modus.
    anlegenDaten() {
      const gewaehlt = gewaehlteOption();
      return { teilgebiet: gewaehlt ? gewaehlt.value : null, ihkVeranlasst: istIhk() };
    },
    ereignisse: {
      bereich(d, eigenes) {
        if (!eigenes) notiz('bereich', `${nameVon(d)} hat als Bereich „${d.name}“ gewählt.`);
      },
      option(d, eigenes) {
        if (eigenes) return;
        notiz(
          'option',
          `${nameVon(d)} hat „MEp auf Veranlassung der IHK“ ${d.ihkVeranlasst ? 'gewählt' : 'abgewählt'}.`
        );
      },
      'mep-geloescht'(d, eigenes) {
        if (!eigenes) notiz('geloescht', `${nameVon(d)} hat die MEp gelöscht (Bereichswahl und Protokoll).`);
      },
    },
  });

  // Die Formulare (Option, Löschen) nennen dem Server diesen Tab, damit er die
  // eigene Umstellung nicht als die eines anderen meldet.
  for (const form of document.querySelectorAll('.mep-ihk-option, .mep-loeschen')) {
    form.action = `${form.getAttribute('action')}?client=${live.clientId}`;
  }

  // Die eigene Bereichswahl ist beim Server angekommen (oder abgelehnt): Jetzt
  // gilt wieder, was der Server zuletzt gemeldet hat.
  function bereichErledigt(auftrag) {
    if (bereichAuftrag !== auftrag) return;
    bereichAuftrag = null;
    if (letztes) ergebnisseAnwenden(letztes);
  }

  // Bereichswahl: sofort speichern. Ohne gespeicherte MEp legt die Wahl sie an.
  root.addEventListener('change', (ev) => {
    if (ev.target.name !== 'mep-teilgebiet') return;
    const teilgebiet = ev.target.value;
    const auftrag = {
      typ: 'frei',
      schluessel: 'bereich',
      baue: () => ({ url: `${live.basisUrl}/bereich`, daten: { teilgebiet, ihkVeranlasst: istIhk() } }),
      fertig() {
        bereichErledigt(auftrag);
      },
      abgelehnt(status, daten) {
        live.zeigeFehler(`Bereich nicht gespeichert: ${(daten && daten.error) || `Fehler ${status}`}`);
        bereichErledigt(auftrag);
      },
    };
    bereichAuftrag = auftrag;
    live.reihe(auftrag);
    zeichneErgebnis();
  });
})();
