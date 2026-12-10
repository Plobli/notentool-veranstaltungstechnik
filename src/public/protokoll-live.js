// src/public/protokoll-live.js
// Gemeinsame Browser-Logik der Bögen mit Protokoll-Zeilen (Fachgespräch, MEp),
// an denen mehrere Prüfer gleichzeitig arbeiten. Gegenstück zu
// src/lib/protokoll-live.js auf dem Server.
//
// Was hier passiert:
//  - Speichern feingranular: Zeile anlegen, ein Feld ändern, Zeile löschen,
//    Reihenfolge. Text wird gebündelt gespeichert (kurz nach dem Tippen und
//    beim Verlassen des Feldes), Skalenwerte sofort.
//  - Warteschlange: Aufträge gehen nacheinander an den Server. Schlägt einer
//    fehl (keine Verbindung), bleibt er stehen und wird erneut gesendet.
//  - Live: Änderungen anderer kommen über einen Ereignis-Strom (Server-Sent
//    Events) und werden in die Seite eingearbeitet. Nach jedem (Wieder-)
//    Verbinden schickt der Server den vollständigen Stand zum Abgleich.
//  - Ein Feld mit eigenen, noch nicht gespeicherten Eingaben wird nie
//    überschrieben; es wird nur markiert. Beim Speichern gewinnt der letzte
//    Schreibvorgang, und wer dabei seinen Text verliert, bekommt ihn in einem
//    Hinweis zum Kopieren.
//  - Präsenz: wer den Bogen offen hat und in welchem Feld jemand steht.
//
// Der Bogen selbst (fachgespraech-calc.js, mep-calc.js) ruft
// ProtokollLive.starte({ … }) auf und ergänzt, was nur ihn betrifft
// (Ergebnisanzeige, Punkte-Override, Bereichswahl).
(function () {
  const FELDER = ['thema', 'begruendung', 'skala'];
  const TEXTFELDER = ['thema', 'begruendung'];
  const FELD_NAME = { thema: 'Thema', begruendung: 'Begründung', skala: 'Bewertung' };
  // Bündelung der Texteingaben: so lange nach dem letzten Tastendruck warten.
  const ENTPRELLEN_MS = 500;
  // Erneutes Senden nach einem Fehler: 1 s, 2 s, 4 s … höchstens so lange.
  const WIEDERHOLEN_MAX_MS = 15000;
  // Bleibt das Lebenszeichen des Servers so lange aus, gilt die Verbindung als
  // hängend und wird neu aufgebaut (der Server sendet etwa alle 25 s).
  const PULS_MAX_MS = 70000;
  // Farben der Präsenz-Marken, je Nutzer fest.
  const FARBEN = ['#0070f3', '#12805c', '#b8620a', '#c2255c', '#0b7285', '#5f3dc4'];

  function zufallsId() {
    const bytes = new Uint8Array(12);
    if (window.crypto && window.crypto.getRandomValues) window.crypto.getRandomValues(bytes);
    else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  // Textarea an Inhalt anpassen (Auto-Grow).
  function autoGrow(ta) {
    ta.style.height = 'auto';
    ta.style.height = ta.scrollHeight + 'px';
  }

  // Startet die Live-Logik für einen Bogen.
  //
  // opt.root               Element, das die .fg-bereich-Abschnitte enthält; trägt
  //                        data-live-url (Basispfad) und data-user-id
  // opt.ergebnisAnwenden   (ergebnis) => void – Ergebnis des Servers anzeigen
  // opt.anlegenDaten       optional () => Objekt – Zusatzfelder für "Zeile
  //                        anlegen" (MEp: gewählter Bereich)
  // opt.ereignisse         optional { name: (daten, eigenes) => void } –
  //                        bogen-spezifische Ereignisse aus dem Strom
  // opt.standAnwenden      optional (stand) => void – Zusatzfelder des Stands
  // opt.fokusVon           optional (element) => fokus|null – Präsenz für
  //                        Felder außerhalb der Zeilen
  // opt.zelleVon           optional (fokus) => Element|null – dazu passende Zelle
  // opt.konfliktText       optional (konflikt) => { text, wert }|null – Hinweis
  //                        für bogen-spezifische Konflikte
  //
  // Rückgabe: { clientId, basisUrl, reihe(auftrag), zeigeHinweis(text, wert),
  //             zeigeFehler(text), meldeFokus() }
  function starte(opt) {
    const root = opt.root;
    const basisUrl = root.dataset.liveUrl;
    const meineUserId = Number(root.dataset.userId);
    const clientId = zufallsId();
    const vorlage = document.getElementById('fg-zeile-vorlage');

    // Zustand je Zeile (tr -> Objekt), siehe zustandVon().
    const zustaende = new WeakMap();
    // Server-ID -> tr.
    const zeileNachId = new Map();
    // IDs, die hier gelöscht wurden, solange der Auftrag noch läuft – sie
    // dürfen durch einen eintreffenden Stand nicht wieder auftauchen.
    const lokalGeloescht = new Set();

    // ------------------------------------------------------------------
    // Zeilen-Zustand
    // ------------------------------------------------------------------

    // id:          Server-ID oder null (noch nicht angelegt)
    // anlageId:    eigener Schlüssel der Anlage, solange sie läuft
    // angefordert: "Zeile anlegen" ist eingereiht oder unterwegs
    // geloescht:   Zeile ist entfernt (Aufträge dafür entfallen)
    // bekanntSeit: Stand-Nummer der Antwort, mit der die eigene neue Zeile ihre
    //              ID bekam – ein älterer Stand kann sie noch nicht enthalten
    // v:           bekannte Feldversionen
    // server:      letzter vom Server bestätigter Wert je Feld
    // fremd:       zurückgestellte Änderung anderer je Feld { wert, version, name }
    // timer:       laufende Bündelungs-Timer je Textfeld
    function zustandVon(tr) {
      let z = zustaende.get(tr);
      if (!z) {
        const id = tr.dataset.id ? Number(tr.dataset.id) : null;
        z = {
          id,
          anlageId: null,
          angefordert: false,
          geloescht: false,
          bekanntSeit: 0,
          v: {
            thema: Number(tr.dataset.vThema) || 0,
            begruendung: Number(tr.dataset.vBegruendung) || 0,
            skala: Number(tr.dataset.vSkala) || 0,
          },
          server: { thema: lokal(tr, 'thema'), begruendung: lokal(tr, 'begruendung'), skala: lokal(tr, 'skala') },
          fremd: {},
          timer: {},
        };
        zustaende.set(tr, z);
        if (id !== null) zeileNachId.set(id, tr);
      }
      return z;
    }

    function textfeld(tr, feld) {
      return tr.querySelector(feld === 'thema' ? '.fg-thema' : '.fg-begruendung');
    }

    // Aktueller Wert eines Feldes in der Seite.
    function lokal(tr, feld) {
      if (feld === 'skala') return tr.dataset.skala || '';
      const ta = textfeld(tr, feld);
      return ta ? ta.value : '';
    }

    // Setzt einen Wert in die Seite. Hat das Feld gerade den Fokus, bleibt die
    // Schreibmarke an ihrer Stelle.
    function setzeLokal(tr, feld, wert) {
      if (feld === 'skala') {
        tr.dataset.skala = wert;
        return;
      }
      const ta = textfeld(tr, feld);
      if (!ta || ta.value === wert) return;
      if (document.activeElement === ta) {
        const start = Math.min(ta.selectionStart, wert.length);
        const ende = Math.min(ta.selectionEnd, wert.length);
        ta.value = wert;
        ta.setSelectionRange(start, ende);
      } else {
        ta.value = wert;
      }
      autoGrow(ta);
    }

    // Hat das Feld eigene Eingaben, die der Server noch nicht bestätigt hat?
    function lokalGeaendert(tr, feld) {
      return lokal(tr, feld) !== zustandVon(tr).server[feld];
    }

    function zelleVonFeld(tr, feld) {
      if (feld === 'skala') return tr.querySelector('.fg-skala-zelle');
      const ta = textfeld(tr, feld);
      return ta ? ta.closest('td') : null;
    }

    // Markiert ein Feld, das jemand anderes geändert hat, während hier noch
    // eigene Eingaben darin stehen.
    function markiereFremd(tr, feld, name) {
      const zelle = zelleVonFeld(tr, feld);
      if (!zelle) return;
      zelle.classList.add('fg-fremd');
      zelle.dataset.fremd = name ? `von ${name} geändert` : 'inzwischen geändert';
    }

    function entferneFremdMarke(tr, feld) {
      const zelle = zelleVonFeld(tr, feld);
      if (!zelle) return;
      zelle.classList.remove('fg-fremd');
      delete zelle.dataset.fremd;
    }

    // ------------------------------------------------------------------
    // Aufbau der Seite: Bereiche, Zeilen, Nummern
    // ------------------------------------------------------------------

    function bereichVon(kriterium) {
      return root.querySelector(`.fg-bereich[data-kriterium="${kriterium}"]`);
    }

    function zeilenVon(bereich) {
      return Array.from(bereich.querySelectorAll('.fg-zeilen > .fg-zeile'));
    }

    function nummeriere(bereich) {
      zeilenVon(bereich).forEach((tr, i) => {
        const nr = tr.querySelector('.fg-nr');
        if (nr) nr.textContent = i + 1;
      });
    }

    function bereichName(bereich) {
      const el = bereich && bereich.querySelector('.fg-bereich-name');
      return el ? el.textContent.trim() : '';
    }

    // Anzeigeform eines Skalenwerts ('pp' -> '++').
    function skalaSymbol(key) {
      if (!key) return 'keine';
      const btn = vorlage && vorlage.content.querySelector(`.fg-skala-btn[data-skala="${key}"]`);
      return btn ? btn.textContent : key;
    }

    // Neues Zeilen-Element aus der Vorlage (noch ohne Server-ID).
    function neuesZeilenElement() {
      const tr = vorlage.content.querySelector('.fg-zeile').cloneNode(true);
      zustandVon(tr);
      return tr;
    }

    // Noch nicht gespeicherte, unberührte Zeile (Platzhalter eines leeren
    // Bereichs)?
    function istPlatzhalter(tr) {
      const z = zustandVon(tr);
      return z.id === null && !z.angefordert;
    }

    function istLeer(tr) {
      return lokal(tr, 'thema').trim() === '' && lokal(tr, 'begruendung').trim() === '' && lokal(tr, 'skala') === '';
    }

    // Ein Bereich zeigt immer mindestens eine Zeile.
    function sichertPlatzhalter(bereich) {
      if (zeilenVon(bereich).length) return;
      const tr = neuesZeilenElement();
      bereich.querySelector('.fg-zeilen').appendChild(tr);
      autoGrow(textfeld(tr, 'thema'));
      autoGrow(textfeld(tr, 'begruendung'));
      nummeriere(bereich);
    }

    // Fügt die Zeile eines anderen ein: hinter den gespeicherten Zeilen, vor
    // den eigenen, die noch auf ihre Anlage warten.
    function fuegeFremdeZeileEin(bereich, zeile) {
      const koerper = bereich.querySelector('.fg-zeilen');
      for (const tr of zeilenVon(bereich)) {
        if (istPlatzhalter(tr) && istLeer(tr) && !tr.contains(document.activeElement)) tr.remove();
      }
      const tr = neuesZeilenElement();
      const z = zustandVon(tr);
      z.id = zeile.id;
      tr.dataset.id = zeile.id;
      zeileNachId.set(zeile.id, tr);
      const ersteOffene = zeilenVon(bereich).find((t) => zustandVon(t).id === null);
      koerper.insertBefore(tr, ersteOffene || null);
      uebernimmZeile(tr, zeile, null);
      return tr;
    }

    // Arbeitet den Serverstand einer Zeile in die Seite ein – Feld für Feld und
    // nur, wo der Server Neueres hat. Ein Feld mit eigenen ungespeicherten
    // Eingaben bleibt unangetastet und wird markiert; die fremde Änderung
    // wird zurückgestellt (siehe nachEigenemSpeichern).
    function uebernimmZeile(tr, zeile, name) {
      const z = zustandVon(tr);
      for (const feld of FELDER) {
        const version = zeile.v[feld];
        if (version <= z.v[feld]) continue;
        if (lokalGeaendert(tr, feld) && lokal(tr, feld) !== zeile[feld]) {
          z.fremd[feld] = { wert: zeile[feld], version, name };
          markiereFremd(tr, feld, name);
          continue;
        }
        setzeLokal(tr, feld, zeile[feld]);
        z.server[feld] = zeile[feld];
        z.v[feld] = version;
        delete z.fremd[feld];
        entferneFremdMarke(tr, feld);
      }
    }

    // Bringt die Zeilen eines Bereichs in die Reihenfolge `ids`. Zeilen ohne
    // Server-ID bleiben am Ende. Die Zeile mit dem Fokus wird nie selbst
    // bewegt (sie verlöre ihn) – die anderen werden um sie herum sortiert.
    function ordne(bereich, ids) {
      const koerper = bereich.querySelector('.fg-zeilen');
      const alle = zeilenVon(bereich);
      const gewuenscht = ids.map((id) => zeileNachId.get(id)).filter((tr) => tr && tr.parentNode === koerper);
      const folge = [...gewuenscht, ...alle.filter((tr) => !gewuenscht.includes(tr))];
      if (folge.every((tr, i) => tr === alle[i])) return;
      const mitFokus = folge.find((tr) => tr.contains(document.activeElement));
      if (mitFokus) {
        const i = folge.indexOf(mitFokus);
        folge.slice(0, i).forEach((tr) => koerper.insertBefore(tr, mitFokus));
        folge.slice(i + 1).forEach((tr) => koerper.appendChild(tr));
      } else {
        folge.forEach((tr) => koerper.appendChild(tr));
      }
      nummeriere(bereich);
    }

    // Entfernt eine Zeile aus der Seite und verwirft, was für sie noch wartet.
    function entferneZeile(tr) {
      const z = zustandVon(tr);
      const bereich = tr.closest('.fg-bereich');
      z.geloescht = true;
      for (const feld of TEXTFELDER) clearTimeout(z.timer[feld]);
      if (z.id !== null) zeileNachId.delete(z.id);
      for (let i = schlange.length - 1; i >= 0; i--) {
        const a = schlange[i];
        if (a.tr === tr && a.typ === 'feld' && !a.unterwegs) schlange.splice(i, 1);
      }
      tr.remove();
      if (bereich) {
        sichertPlatzhalter(bereich);
        nummeriere(bereich);
      }
    }

    // Jemand anderes hat die Zeile gelöscht. Eigener, noch nicht gespeicherter
    // Text darin wird als Hinweis gerettet.
    function fremdGeloescht(tr, name) {
      const z = zustandVon(tr);
      if (z.geloescht) return;
      const bereich = tr.closest('.fg-bereich');
      const nr = zeilenVon(bereich).indexOf(tr) + 1;
      for (const feld of TEXTFELDER) {
        const wert = lokal(tr, feld);
        if (lokalGeaendert(tr, feld) && wert.trim() !== '') {
          zeigeHinweis(
            `${name || 'Jemand'} hat Zeile ${nr} (${bereichName(bereich)}) gelöscht. ` +
              `Dein noch nicht gespeicherter Text (${FELD_NAME[feld]}):`,
            wert,
            `geloescht:${z.id}:${feld}`
          );
        }
      }
      entferneZeile(tr);
    }

    // ------------------------------------------------------------------
    // Statusanzeige (#autosave-status) und Hinweise
    // ------------------------------------------------------------------

    // #autosave-status steht im Footer und damit im Dokument HINTER diesem
    // Skript: Die Anzeige wird erst eingerichtet, wenn das Dokument fertig
    // geladen ist (siehe richteStatusEin am Ende).
    let statusEl = null;
    let liveEl = null;
    let textEl = null;
    function richteStatusEin() {
      statusEl = document.getElementById('autosave-status');
      if (!statusEl) return;
      statusEl.textContent = '';
      liveEl = document.createElement('span');
      liveEl.className = 'live-zustand';
      textEl = document.createElement('span');
      textEl.className = 'autosave-text';
      statusEl.append(liveEl, textEl);
      zeichneStatus();
    }

    // 'verbinde' (erster Aufbau) | 'an' | 'aus'
    let liveZustand = 'verbinde';
    // Letzter Sendeversuch fehlgeschlagen (wird wiederholt).
    let sendefehler = false;
    // Kurzzeitige Meldung ("Gespeichert.") bzw. Fehlermeldung.
    let meldung = '';
    let meldungFehler = false;
    let meldungTimer = null;

    function zeichneStatus() {
      if (!statusEl) return;
      const offline = liveZustand === 'aus' || sendefehler;
      if (liveZustand === 'verbinde' && !sendefehler) {
        liveEl.textContent = 'Verbinde …';
        liveEl.className = 'live-zustand';
      } else if (offline) {
        liveEl.textContent = 'Offline – Änderungen werden nachgereicht';
        liveEl.className = 'live-zustand live-aus';
      } else {
        liveEl.textContent = 'Live';
        liveEl.className = 'live-zustand live-an';
      }
      let text = meldung;
      if (!text) {
        const offen = schlange.length;
        if (offen && offline) text = offen === 1 ? '1 Änderung wartet.' : `${offen} Änderungen warten.`;
        else if (offen) text = 'Speichern …';
        else text = 'Eingaben werden automatisch gespeichert.';
      }
      textEl.textContent = text;
      statusEl.classList.toggle('autosave-fehler', meldungFehler);
    }

    function zeigeMeldung(text, fehler) {
      clearTimeout(meldungTimer);
      meldung = text;
      meldungFehler = Boolean(fehler);
      // Erfolgsmeldungen verschwinden von selbst, Fehler bleiben stehen, bis
      // wieder etwas gespeichert wurde.
      if (!fehler) {
        meldungTimer = setTimeout(() => {
          meldung = '';
          zeichneStatus();
        }, 2000);
      }
      zeichneStatus();
    }

    function zeigeFehler(text) {
      zeigeMeldung(text, true);
    }

    // Hinweis, auf Wunsch mit einem verlorenen Wert zum Kopieren. Bleibt
    // stehen, bis er geschlossen wird – der Text darin existiert sonst nirgends
    // mehr. Mit `schluessel` erscheint derselbe Hinweis nur einmal. Rückgabe:
    // die Karte (oder null, wenn der Hinweis schon gezeigt wurde).
    const gezeigteHinweise = new Set();
    let hinweisBox = null;
    function zeigeHinweis(text, wert, schluessel) {
      if (schluessel) {
        const key = `${schluessel}|${wert}`;
        if (gezeigteHinweise.has(key)) return null;
        gezeigteHinweise.add(key);
      }
      if (!hinweisBox) {
        hinweisBox = document.createElement('div');
        hinweisBox.className = 'live-hinweise';
        hinweisBox.setAttribute('role', 'status');
        hinweisBox.setAttribute('aria-live', 'polite');
        document.body.appendChild(hinweisBox);
      }
      const karte = document.createElement('div');
      karte.className = 'live-hinweis';
      const p = document.createElement('p');
      p.className = 'live-hinweis-text';
      p.textContent = text;
      karte.appendChild(p);
      const aktionen = document.createElement('div');
      aktionen.className = 'live-hinweis-aktionen';
      if (wert !== undefined && wert !== null && wert !== '') {
        const pre = document.createElement('pre');
        pre.className = 'live-hinweis-wert';
        pre.textContent = wert;
        karte.appendChild(pre);
        const kopieren = document.createElement('button');
        kopieren.type = 'button';
        kopieren.className = 'btn btn-klein';
        kopieren.textContent = 'Kopieren';
        kopieren.addEventListener('click', () => {
          kopiere(String(wert), pre).then((ok) => {
            kopieren.textContent = ok ? 'Kopiert' : 'Bitte von Hand kopieren';
          });
        });
        aktionen.appendChild(kopieren);
      }
      const schliessen = document.createElement('button');
      schliessen.type = 'button';
      schliessen.className = 'btn btn-klein';
      schliessen.textContent = 'Schließen';
      schliessen.addEventListener('click', () => karte.remove());
      aktionen.appendChild(schliessen);
      karte.appendChild(aktionen);
      hinweisBox.appendChild(karte);
      return karte;
    }

    // Kopiert Text in die Zwischenablage; ohne Zugriff (kein HTTPS) wird der
    // Text markiert, damit Strg+C genügt.
    function kopiere(text, element) {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        return navigator.clipboard.writeText(text).then(() => true, () => markiere(element));
      }
      return Promise.resolve(markiere(element));
    }

    function markiere(element) {
      const bereich = document.createRange();
      bereich.selectNodeContents(element);
      const auswahl = window.getSelection();
      auswahl.removeAllRanges();
      auswahl.addRange(bereich);
      try {
        return document.execCommand('copy');
      } catch {
        return false;
      }
    }

    // ------------------------------------------------------------------
    // Warteschlange: Aufträge nacheinander senden, bei Fehlern wiederholen
    // ------------------------------------------------------------------

    // Aufträge:
    //   { typ: 'anlegen', tr }
    //   { typ: 'feld', tr, feld }           Wert und Version erst beim Senden
    //   { typ: 'loeschen', tr }
    //   { typ: 'reihenfolge', bereich }
    //   { typ: 'frei', schluessel, baue(), fertig(daten), abgelehnt(status, daten) }
    const schlange = [];
    let unterwegs = false;
    let fehlversuche = 0;
    let wiederholTimer = null;

    function reihe(auftrag) {
      // Wartet derselbe Auftrag schon (noch nicht unterwegs)? Feld- und
      // Reihenfolge-Aufträge lesen ihren Wert erst beim Senden – ein zweiter
      // wäre überflüssig. Ein freier Auftrag trägt seinen Wert selbst: der
      // neue ersetzt den wartenden.
      const i = schlange.findIndex(
        (a) =>
          !a.unterwegs &&
          a.typ === auftrag.typ &&
          ((a.typ === 'feld' && a.tr === auftrag.tr && a.feld === auftrag.feld) ||
            (a.typ === 'reihenfolge' && a.bereich === auftrag.bereich) ||
            (a.typ === 'frei' && a.schluessel && a.schluessel === auftrag.schluessel))
      );
      if (i === -1) schlange.push(auftrag);
      else if (auftrag.typ === 'frei') schlange[i] = auftrag;
      zeichneStatus();
      pumpe();
    }

    function wartetReihenfolge(bereich) {
      return schlange.some((a) => a.typ === 'reihenfolge' && a.bereich === bereich);
    }

    // Baut die Anfrage zu einem Auftrag: { url, daten } oder null, wenn nichts
    // (mehr) zu senden ist.
    function baue(a) {
      if (a.typ === 'frei') return a.baue();
      if (a.typ === 'reihenfolge') {
        const ids = zeilenVon(a.bereich).map((tr) => zustandVon(tr).id).filter((id) => id !== null);
        if (!ids.length) return null;
        return { url: `${basisUrl}/reihenfolge`, daten: { kriterium: a.bereich.dataset.kriterium, ids } };
      }
      const z = zustandVon(a.tr);
      if (a.typ === 'anlegen') {
        if (z.geloescht || z.id !== null) return null;
        return {
          url: `${basisUrl}/zeile`,
          daten: { kriterium: a.kriterium, anlageId: z.anlageId, ...(opt.anlegenDaten ? opt.anlegenDaten() : {}) },
        };
      }
      if (a.typ === 'feld') {
        if (z.geloescht || z.id === null) return null;
        const wert = lokal(a.tr, a.feld);
        if (wert === z.server[a.feld]) return null;
        a.wert = wert;
        return { url: `${basisUrl}/zeile/${z.id}/feld`, daten: { feld: a.feld, wert, basis: z.v[a.feld] } };
      }
      if (a.typ === 'loeschen') {
        if (z.id === null) return null;
        return { url: `${basisUrl}/zeile/${z.id}/loeschen`, daten: { basis: { ...z.v } } };
      }
      return null;
    }

    // Sendet eine Anfrage. Rückgabe { ok, status, daten }; wirft, wenn sie
    // später wiederholt werden soll (keine Verbindung, Serverfehler, Sitzung
    // abgelaufen).
    async function sendeAnfrage(anfrage) {
      const res = await fetch(anfrage.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Client-Id': clientId },
        body: JSON.stringify(anfrage.daten),
        keepalive: true,
      });
      if (res.status >= 500) throw new Error('server');
      const istJson = (res.headers.get('content-type') || '').includes('application/json');
      // Statt JSON kam eine Seite – in aller Regel die Anmeldung.
      if (res.redirected || (res.ok && !istJson)) throw new Error('sitzung');
      const daten = istJson ? await res.json() : { error: (await res.text()).slice(0, 200) };
      return { ok: res.ok, status: res.status, daten };
    }

    async function pumpe() {
      if (unterwegs) return;
      clearTimeout(wiederholTimer);
      let gesendet = false;
      // Eine alte Fehlermeldung gilt bis zum nächsten Speichern.
      if (schlange.length && meldungFehler && !sendefehler) {
        meldung = '';
        meldungFehler = false;
      }
      while (schlange.length) {
        const a = schlange[0];
        const anfrage = baue(a);
        if (!anfrage) {
          schlange.shift();
          continue;
        }
        unterwegs = true;
        a.unterwegs = true;
        zeichneStatus();
        let antwort;
        try {
          antwort = await sendeAnfrage(anfrage);
        } catch (err) {
          // Auftrag bleibt vorn in der Schlange und wird wiederholt.
          unterwegs = false;
          a.unterwegs = false;
          sendefehler = true;
          fehlversuche += 1;
          if (err.message === 'sitzung') {
            zeigeFehler('Sitzung abgelaufen – bitte in einem neuen Tab anmelden. Änderungen werden danach nachgereicht.');
          }
          zeichneStatus();
          const warte = Math.min(WIEDERHOLEN_MAX_MS, 1000 * 2 ** (fehlversuche - 1));
          wiederholTimer = setTimeout(pumpe, warte);
          return;
        }
        unterwegs = false;
        schlange.shift();
        gesendet = true;
        fehlversuche = 0;
        if (sendefehler) {
          // Der Server ist wieder erreichbar.
          sendefehler = false;
          meldung = '';
          meldungFehler = false;
        }
        if (antwort.ok) verarbeiteErfolg(a, antwort.daten);
        else verarbeiteAblehnung(a, antwort.status, antwort.daten);
      }
      if (gesendet && !meldungFehler) zeigeMeldung('Gespeichert.');
      zeichneStatus();
    }

    function verarbeiteErfolg(a, daten) {
      if (daten && daten.ergebnis) wendeErgebnisAn(daten.ergebnis);
      if (a.typ === 'frei') {
        if (a.fertig) a.fertig(daten);
        return;
      }
      if (a.typ === 'anlegen') {
        nimmAnlageAn(a.tr, daten.zeile, daten.ergebnis ? daten.ergebnis.stand : 0);
        return;
      }
      if (a.typ === 'feld') {
        nachEigenemSpeichern(a.tr, a.feld, a.wert, daten.zeile);
        return;
      }
      if (a.typ === 'loeschen') nachEigenemLoeschen(zustandVon(a.tr).id);
    }

    // Die eigene Löschung ist beim Server angekommen. Hat ein veralteter Stand
    // die Zeile zwischenzeitlich wieder eingefügt, verschwindet sie jetzt.
    function nachEigenemLoeschen(id) {
      lokalGeloescht.delete(id);
      const geist = zeileNachId.get(id);
      if (geist) entferneZeile(geist);
    }

    // Der Server hat einen Auftrag endgültig abgelehnt (4xx) – Wiederholen
    // hilft nicht. Betroffenen Text als Hinweis retten.
    function verarbeiteAblehnung(a, status, daten) {
      const grund = (daten && daten.error) || `Fehler ${status}`;
      if (a.typ === 'frei') {
        if (a.abgelehnt) a.abgelehnt(status, daten);
        else zeigeFehler(`Nicht gespeichert: ${grund}`);
        return;
      }
      if (a.typ === 'loeschen') {
        lokalGeloescht.delete(zustandVon(a.tr).id);
        zeigeFehler(`Nicht gelöscht: ${grund}`);
        return;
      }
      if (a.typ === 'anlegen') {
        // Die Zeile bleibt mit ihrem Text in der Seite stehen; die nächste
        // Eingabe darin versucht das Anlegen erneut.
        const z = zustandVon(a.tr);
        z.angefordert = false;
        z.anlageId = null;
        zeigeFehler(`Nicht gespeichert: ${grund}`);
        return;
      }
      if (a.typ === 'feld' && status === 410) {
        // Die Zeile wurde inzwischen von jemand anderem gelöscht.
        const z = zustandVon(a.tr);
        if (!z.geloescht) {
          if (TEXTFELDER.includes(a.feld) && a.wert.trim() !== '') {
            zeigeHinweis(
              `Die Zeile wurde inzwischen gelöscht. Dein nicht gespeicherter Text (${FELD_NAME[a.feld]}):`,
              a.wert,
              `geloescht:${z.id}:${a.feld}`
            );
          }
          entferneZeile(a.tr);
        }
        return;
      }
      zeigeFehler(`Nicht gespeichert: ${grund}`);
      if (a.typ === 'feld' && TEXTFELDER.includes(a.feld) && a.wert.trim() !== '') {
        zeigeHinweis(`Dieser Text (${FELD_NAME[a.feld]}) konnte nicht gespeichert werden:`, a.wert);
      }
    }

    // Die eigene neue Zeile hat ihre Server-ID bekommen. `standNr` ist die
    // Stand-Nummer der Antwort (0, wenn die ID über den Strom kam).
    function nimmAnlageAn(tr, zeile, standNr) {
      const z = zustandVon(tr);
      if (z.id !== null) return;
      z.bekanntSeit = standNr || 0;
      // Dieselbe Zeile kam schon über den Strom herein (Antwort ging beim
      // ersten Versuch verloren): das Duplikat entfernen, diese Zeile gilt.
      const doppelt = zeileNachId.get(zeile.id);
      if (doppelt && doppelt !== tr) {
        zustandVon(doppelt).geloescht = true;
        const bereich = doppelt.closest('.fg-bereich');
        doppelt.remove();
        if (bereich) nummeriere(bereich);
      }
      z.id = zeile.id;
      tr.dataset.id = zeile.id;
      z.v = { ...zeile.v };
      z.server = { thema: zeile.thema, begruendung: zeile.begruendung, skala: zeile.skala };
      if (z.geloescht) {
        // Inzwischen hier wieder gelöscht; der Löschauftrag folgt.
        lokalGeloescht.add(zeile.id);
        return;
      }
      zeileNachId.set(zeile.id, tr);
      zeichnePraesenz();
      meldeFokus();
    }

    // Die eigene Änderung eines Feldes ist gespeichert.
    function nachEigenemSpeichern(tr, feld, gesendet, zeile) {
      const z = zustandVon(tr);
      z.server[feld] = gesendet;
      z.v[feld] = zeile.v[feld];
      const fremd = z.fremd[feld];
      delete z.fremd[feld];
      entferneFremdMarke(tr, feld);
      // Die übrigen Felder der Zeile gleich mit abgleichen.
      uebernimmZeile(tr, zeile, null);
      // Eine zurückgestellte fremde Änderung, die NACH der eigenen gespeichert
      // wurde, gilt jetzt (der letzte Schreibvorgang gewinnt).
      if (fremd && fremd.version > z.v[feld]) {
        uebernimmZeile(tr, { ...zeile, [feld]: fremd.wert, v: { ...zeile.v, [feld]: fremd.version } }, fremd.name);
      }
    }

    // ------------------------------------------------------------------
    // Eigene Eingaben
    // ------------------------------------------------------------------

    // Sorgt dafür, dass die Zeile auf dem Server existiert (einmalig).
    function stelleAnlageSicher(tr) {
      const z = zustandVon(tr);
      if (z.id !== null || z.angefordert) return;
      z.angefordert = true;
      z.anlageId = zufallsId();
      reihe({ typ: 'anlegen', tr, kriterium: tr.closest('.fg-bereich').dataset.kriterium });
    }

    function planeFeld(tr, feld) {
      stelleAnlageSicher(tr);
      reihe({ typ: 'feld', tr, feld });
    }

    // Text gebündelt speichern: kurz nach dem letzten Tastendruck.
    function planeText(tr, feld) {
      const z = zustandVon(tr);
      stelleAnlageSicher(tr);
      clearTimeout(z.timer[feld]);
      z.timer[feld] = setTimeout(() => {
        z.timer[feld] = null;
        planeFeld(tr, feld);
      }, ENTPRELLEN_MS);
    }

    // Sofort speichern, was in diesem Textfeld noch aussteht.
    function schliesseTextAb(tr, feld) {
      const z = zustandVon(tr);
      if (z.geloescht) return;
      clearTimeout(z.timer[feld]);
      z.timer[feld] = null;
      if (lokalGeaendert(tr, feld)) planeFeld(tr, feld);
    }

    function feldVon(el) {
      if (!el.classList) return null;
      if (el.classList.contains('fg-thema')) return 'thema';
      if (el.classList.contains('fg-begruendung')) return 'begruendung';
      return null;
    }

    // Steht gerade jemand anderes in dieser Zeile?
    function andereIn(tr) {
      const id = zustandVon(tr).id;
      return id !== null && praesenzListe.some((c) => c.clientId !== clientId && c.fokus && c.fokus.zeile === id);
    }

    // Neue Zeile am Ende des Bereichs. Ist die letzte Zeile noch leer, wird
    // sie benutzt – so sammeln sich keine leeren Zeilen an. Nicht aber, wenn
    // dort gerade jemand anderes steht: dann bekäme man dieselbe Zeile.
    // Die neue Zeile entsteht zunächst nur hier; auf dem Server wird sie mit
    // der ersten Eingabe angelegt (planeText/planeFeld).
    function neueZeile(bereich, ausgehendVon) {
      const zeilen = zeilenVon(bereich);
      const letzte = zeilen[zeilen.length - 1];
      let tr = letzte && istLeer(letzte) && letzte !== ausgehendVon && !andereIn(letzte) ? letzte : null;
      if (!tr) {
        if (letzte && letzte === ausgehendVon && istLeer(letzte)) return letzte;
        tr = neuesZeilenElement();
        bereich.querySelector('.fg-zeilen').appendChild(tr);
        nummeriere(bereich);
      }
      const ta = textfeld(tr, 'thema');
      autoGrow(ta);
      ta.focus();
      return tr;
    }

    function loescheZeile(tr) {
      const bereich = tr.closest('.fg-bereich');
      const z = zustandVon(tr);
      if (istPlatzhalter(tr)) {
        // Nichts gespeichert: einfach entfernen (ein Bereich behält immer
        // eine Zeile zum Lostippen).
        entferneZeile(tr);
        return;
      }
      if (z.id !== null) lokalGeloescht.add(z.id);
      entferneZeile(tr);
      reihe({ typ: 'loeschen', tr });
      nummeriere(bereich);
    }

    // Verschiebt eine Zeile um eine Position. Bewegt wird der Nachbar, damit
    // die Zeile ihren Fokus behält.
    function verschiebe(tr, richtung) {
      const bereich = tr.closest('.fg-bereich');
      const koerper = tr.parentNode;
      const zeilen = zeilenVon(bereich);
      const nachbar = zeilen[zeilen.indexOf(tr) + richtung];
      if (!nachbar) return;
      if (richtung < 0) koerper.insertBefore(nachbar, tr.nextSibling);
      else koerper.insertBefore(nachbar, tr);
      nummeriere(bereich);
      reihe({ typ: 'reihenfolge', bereich });
    }

    root.addEventListener('input', (ev) => {
      const feld = feldVon(ev.target);
      if (!feld) return;
      autoGrow(ev.target);
      planeText(ev.target.closest('.fg-zeile'), feld);
    });

    // Verlassen eines Textfeldes: sofort speichern.
    root.addEventListener('focusout', (ev) => {
      const feld = feldVon(ev.target);
      if (feld) schliesseTextAb(ev.target.closest('.fg-zeile'), feld);
      meldeFokus();
    });

    root.addEventListener('focusin', () => meldeFokus());

    root.addEventListener('keydown', (ev) => {
      const feld = feldVon(ev.target);
      if (!feld) return;
      const tr = ev.target.closest('.fg-zeile');
      // Alt+Pfeil: Zeile verschieben.
      if (ev.altKey && (ev.key === 'ArrowUp' || ev.key === 'ArrowDown')) {
        ev.preventDefault();
        verschiebe(tr, ev.key === 'ArrowUp' ? -1 : 1);
        return;
      }
      // Enter: neue Zeile (kein Zeilenumbruch); Shift+Enter = Umbruch.
      if (ev.key !== 'Enter' || ev.shiftKey || ev.isComposing) return;
      ev.preventDefault();
      schliesseTextAb(tr, feld);
      neueZeile(tr.closest('.fg-bereich'), tr);
    });

    root.addEventListener('click', (ev) => {
      const add = ev.target.closest('.fg-zeile-add');
      if (add) {
        neueZeile(add.closest('.fg-bereich'), null);
        return;
      }
      const tr = ev.target.closest('.fg-zeile');
      if (!tr) return;
      if (ev.target.closest('.fg-zeile-del')) {
        loescheZeile(tr);
        return;
      }
      if (ev.target.closest('.fg-zeile-hoch')) {
        verschiebe(tr, -1);
        return;
      }
      if (ev.target.closest('.fg-zeile-runter')) {
        verschiebe(tr, 1);
        return;
      }
      const skalaBtn = ev.target.closest('.fg-skala-btn');
      if (skalaBtn) {
        const wert = skalaBtn.dataset.skala;
        // Toggle: erneuter Klick auf denselben Wert setzt zurück.
        tr.dataset.skala = tr.dataset.skala === wert ? '' : wert;
        planeFeld(tr, 'skala');
      }
    });

    // ------------------------------------------------------------------
    // Ereignisse vom Server
    // ------------------------------------------------------------------

    function eigenes(daten) {
      return Boolean(daten.von) && daten.von.clientId === clientId;
    }

    // Ergebnisse können sich überholen (Antwort und Strom sind zwei
    // Verbindungen): nur ein neuerer Stand wird angezeigt.
    let ergebnisStand = 0;
    function wendeErgebnisAn(ergebnis) {
      if (!ergebnis || !(ergebnis.stand > ergebnisStand)) return;
      ergebnisStand = ergebnis.stand;
      opt.ergebnisAnwenden(ergebnis);
    }

    // Vollständiger Stand nach dem (Wieder-)Verbinden: abgleichen.
    function gleicheAb(stand) {
      root.querySelectorAll('.fg-bereich').forEach((bereich) => {
        const liste = (stand.zeilen && stand.zeilen[bereich.dataset.kriterium]) || [];
        const gesehen = new Set();
        for (const zeile of liste) {
          if (lokalGeloescht.has(zeile.id)) continue;
          gesehen.add(zeile.id);
          const tr = zeileNachId.get(zeile.id);
          if (tr) uebernimmZeile(tr, zeile, null);
          else fuegeFremdeZeileEin(bereich, zeile);
        }
        // Was der Stand nicht (mehr) enthält, wurde gelöscht – außer der Stand
        // ist älter als die Zeile selbst.
        const standNr = stand.ergebnis ? stand.ergebnis.stand : 0;
        for (const tr of zeilenVon(bereich)) {
          const z = zustandVon(tr);
          if (z.id !== null && !gesehen.has(z.id) && z.bekanntSeit < standNr) fremdGeloescht(tr, null);
        }
        if (!wartetReihenfolge(bereich)) ordne(bereich, liste.map((zeile) => zeile.id));
        sichertPlatzhalter(bereich);
        nummeriere(bereich);
      });
      if (opt.standAnwenden) opt.standAnwenden(stand);
      wendeErgebnisAn(stand.ergebnis);
      zeichnePraesenz(stand.praesenz);
      // Der Server kennt die Cursor-Position dieser neuen Verbindung noch nicht.
      gemeldeterFokus = null;
      meldeFokus();
    }

    const ereignisse = {
      stand: gleicheAb,
      'zeile-neu'(d) {
        if (eigenes(d)) {
          // Die eigene Anlage – falls die Antwort noch aussteht, hier zuordnen.
          for (const bereich of root.querySelectorAll('.fg-bereich')) {
            const tr = zeilenVon(bereich).find((t) => zustandVon(t).anlageId === d.anlageId);
            if (tr) nimmAnlageAn(tr, d.zeile);
          }
          return;
        }
        if (zeileNachId.has(d.zeile.id) || lokalGeloescht.has(d.zeile.id)) return;
        const bereich = bereichVon(d.zeile.kriterium);
        if (!bereich) return;
        fuegeFremdeZeileEin(bereich, d.zeile);
        nummeriere(bereich);
        zeichnePraesenz();
      },
      'zeile-geaendert'(d) {
        if (eigenes(d) || lokalGeloescht.has(d.zeile.id)) return;
        const tr = zeileNachId.get(d.zeile.id);
        if (tr) {
          uebernimmZeile(tr, d.zeile, d.von && d.von.name);
          return;
        }
        // Zeile hier noch unbekannt (Ereignis zur Anlage verpasst): einfügen.
        const bereich = bereichVon(d.zeile.kriterium);
        if (bereich) {
          fuegeFremdeZeileEin(bereich, d.zeile);
          nummeriere(bereich);
        }
      },
      'zeile-geloescht'(d) {
        if (eigenes(d)) {
          nachEigenemLoeschen(d.id);
          return;
        }
        const tr = zeileNachId.get(d.id);
        if (tr) fremdGeloescht(tr, d.von && d.von.name);
        zeichnePraesenz();
      },
      reihenfolge(d) {
        const bereich = bereichVon(d.kriterium);
        // Solange hier selbst noch eine Umsortierung wartet, gilt die eigene.
        if (bereich && !wartetReihenfolge(bereich)) ordne(bereich, d.ids);
      },
      ergebnis: wendeErgebnisAn,
      praesenz(d) {
        zeichnePraesenz(d.clients);
      },
      // Der eigene Wert wurde von jemand anderem überschrieben.
      konflikt(d) {
        const name = (d.von && d.von.name) || 'Jemand';
        const eigen = opt.konfliktText ? opt.konfliktText(d) : null;
        if (eigen) {
          zeigeHinweis(eigen.text, eigen.wert);
          return;
        }
        const tr = zeileNachId.get(d.zeileId);
        const bereich = tr ? tr.closest('.fg-bereich') : bereichVon(d.kriterium);
        const nr = tr && bereich ? zeilenVon(bereich).indexOf(tr) + 1 : '?';
        const wo = `Zeile ${nr} (${bereichName(bereich)})`;
        const wert = d.feld === 'skala' ? skalaSymbol(d.verlorenerWert) : d.verlorenerWert;
        if (d.art === 'geloescht') {
          zeigeHinweis(
            `${name} hat ${wo} gelöscht, ohne deine letzte Änderung zu kennen. Dein Eintrag (${FELD_NAME[d.feld]}):`,
            wert,
            `geloescht:${d.zeileId}:${d.feld}`
          );
        } else {
          zeigeHinweis(
            `${name} hat „${FELD_NAME[d.feld]}“ in ${wo} gleichzeitig geändert – der spätere Eintrag gilt. ` +
              'Dein überschriebener Eintrag:',
            wert
          );
        }
      },
      puls() {},
    };

    // ------------------------------------------------------------------
    // Ereignis-Strom
    // ------------------------------------------------------------------

    let quelle = null;
    let neuVerbindenTimer = null;
    let letztesLebenszeichen = Date.now();

    function verbinde() {
      clearTimeout(neuVerbindenTimer);
      if (quelle) quelle.close();
      letztesLebenszeichen = Date.now();
      quelle = new EventSource(`${basisUrl}/events?client=${clientId}`);
      quelle.addEventListener('open', () => {
        liveZustand = 'an';
        letztesLebenszeichen = Date.now();
        zeichneStatus();
        // Verbindung steht wieder: Wartendes sofort nachreichen.
        pumpe();
      });
      quelle.addEventListener('error', () => {
        liveZustand = 'aus';
        zeichneStatus();
        // CLOSED: Der Browser versucht es nicht mehr von selbst (z. B. weil
        // statt des Stroms die Anmeldeseite kam) – selbst neu aufbauen.
        if (quelle.readyState === EventSource.CLOSED) {
          clearTimeout(neuVerbindenTimer);
          neuVerbindenTimer = setTimeout(verbinde, 5000);
        }
      });
      const alle = { ...ereignisse };
      for (const [name, fn] of Object.entries(opt.ereignisse || {})) {
        alle[name] = (d) => fn(d, eigenes(d));
      }
      for (const [name, fn] of Object.entries(alle)) {
        quelle.addEventListener(name, (ev) => {
          letztesLebenszeichen = Date.now();
          // Ein Fehler in einem Ereignis darf die folgenden nicht aufhalten.
          try {
            fn(JSON.parse(ev.data));
          } catch (err) {
            console.error(`Live-Ereignis "${name}" nicht verarbeitet:`, err);
          }
        });
      }
    }

    // Hängende Verbindung erkennen (z. B. nach dem Aufwachen des Rechners).
    setInterval(() => {
      if (Date.now() - letztesLebenszeichen > PULS_MAX_MS) {
        liveZustand = 'aus';
        zeichneStatus();
        verbinde();
      }
    }, 10000);

    window.addEventListener('online', () => {
      pumpe();
      if (!quelle || quelle.readyState === EventSource.CLOSED) verbinde();
    });

    // Seite kam aus dem Verlauf zurück (bfcache): Strom neu aufbauen.
    window.addEventListener('pageshow', (ev) => {
      if (ev.persisted) verbinde();
    });

    // Beim Verlassen der Seite: ausstehende Texte sofort einreihen und alles
    // Wartende direkt abschicken (keepalive überlebt den Seitenwechsel).
    window.addEventListener('pagehide', () => {
      root.querySelectorAll('.fg-zeile').forEach((tr) => {
        for (const feld of TEXTFELDER) {
          if (zustandVon(tr).timer[feld]) schliesseTextAb(tr, feld);
        }
      });
      for (const a of schlange) {
        if (a.unterwegs || a.typ === 'anlegen') continue;
        const anfrage = baue(a);
        if (!anfrage) continue;
        fetch(anfrage.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Client-Id': clientId },
          body: JSON.stringify(anfrage.daten),
          keepalive: true,
        }).catch(() => {});
      }
    });

    // Warnen, wenn beim Verlassen etwas verloren ginge: keine Verbindung oder
    // eine neue Zeile, die der Server noch nicht kennt.
    window.addEventListener('beforeunload', (ev) => {
      const kritisch = schlange.length > 0 && (sendefehler || schlange.some((a) => a.typ === 'anlegen'));
      if (kritisch) {
        ev.preventDefault();
        ev.returnValue = '';
      }
    });

    // ------------------------------------------------------------------
    // Präsenz
    // ------------------------------------------------------------------

    const leiste = document.getElementById('live-leiste');
    const praesenzEl = document.getElementById('live-praesenz');
    let praesenzListe = [];
    let gemeldeterFokus = null;
    let fokusTimer = null;

    function farbeVon(userId) {
      return FARBEN[Math.abs(Number(userId) || 0) % FARBEN.length];
    }

    // Wo steht der eigene Cursor? { zeile, kriterium, feld } oder null.
    function aktuellerFokus() {
      const el = document.activeElement;
      if (!el || !root.contains(el)) return null;
      const tr = el.closest('.fg-zeile');
      if (tr) {
        const z = zustandVon(tr);
        const feld = feldVon(el) || (el.closest('.fg-skala-wahl') ? 'skala' : null);
        if (z.id === null || !feld) return null;
        return { zeile: z.id, kriterium: null, feld };
      }
      return opt.fokusVon ? opt.fokusVon(el) : null;
    }

    // Meldet dem Server die eigene Cursor-Position (kurz verzögert, damit ein
    // Wechsel zwischen zwei Feldern nur eine Meldung ergibt). Reine Anzeige –
    // geht eine Meldung verloren, korrigiert es die nächste.
    function meldeFokus() {
      clearTimeout(fokusTimer);
      fokusTimer = setTimeout(() => {
        if (liveZustand !== 'an') return;
        const fokus = aktuellerFokus();
        const kurz = JSON.stringify(fokus);
        if (kurz === gemeldeterFokus) return;
        gemeldeterFokus = kurz;
        fetch(`${basisUrl}/praesenz`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Client-Id': clientId },
          body: JSON.stringify({ fokus }),
        }).catch(() => {
          gemeldeterFokus = null;
        });
      }, 120);
    }

    function zelleVonFokus(fokus) {
      if (fokus.zeile !== null && fokus.zeile !== undefined) {
        const tr = zeileNachId.get(fokus.zeile);
        return tr ? zelleVonFeld(tr, fokus.feld) : null;
      }
      return opt.zelleVon ? opt.zelleVon(fokus) : null;
    }

    // Zeichnet die Liste der Anwesenden und die Marken an den Feldern, in denen
    // andere gerade stehen. Ohne Argument: mit der letzten Liste neu zeichnen
    // (z. B. nachdem Zeilen hinzugekommen sind).
    function zeichnePraesenz(clients) {
      if (clients) praesenzListe = clients;
      root.querySelectorAll('.fg-praesenz').forEach((el) => {
        el.classList.remove('fg-praesenz');
        delete el.dataset.praesenz;
        el.style.removeProperty('--praesenz-farbe');
      });
      const andere = praesenzListe.filter((c) => c.clientId !== clientId);
      for (const c of andere) {
        if (!c.fokus) continue;
        const zelle = zelleVonFokus(c.fokus);
        if (!zelle) continue;
        const namen = zelle.dataset.praesenz ? zelle.dataset.praesenz.split(', ') : [];
        if (!namen.includes(c.name)) namen.push(c.name);
        zelle.dataset.praesenz = namen.join(', ');
        zelle.classList.add('fg-praesenz');
        zelle.style.setProperty('--praesenz-farbe', farbeVon(c.userId));
      }
      if (!leiste || !praesenzEl) return;
      // Je Nutzer ein Eintrag (auch bei mehreren offenen Tabs), man selbst zuerst.
      const nutzer = new Map();
      for (const c of praesenzListe) {
        if (!nutzer.has(c.userId)) nutzer.set(c.userId, c.name);
      }
      praesenzEl.textContent = '';
      const reihenfolge = [...nutzer.entries()].sort((a, b) => (a[0] === meineUserId ? -1 : b[0] === meineUserId ? 1 : 0));
      for (const [userId, name] of reihenfolge) {
        const chip = document.createElement('span');
        chip.className = 'live-person';
        chip.style.setProperty('--praesenz-farbe', farbeVon(userId));
        chip.textContent = userId === meineUserId ? `${name} (du)` : name;
        praesenzEl.appendChild(chip);
      }
      leiste.hidden = nutzer.size === 0;
    }

    // ------------------------------------------------------------------
    // Start
    // ------------------------------------------------------------------

    root.querySelectorAll('.fg-zeile').forEach((tr) => {
      zustandVon(tr);
      autoGrow(textfeld(tr, 'thema'));
      autoGrow(textfeld(tr, 'begruendung'));
    });
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', richteStatusEin);
    else richteStatusEin();
    verbinde();

    return { clientId, reihe, zeigeHinweis, zeigeFehler, meldeFokus, basisUrl };
  }

  window.ProtokollLive = { starte };
})();
