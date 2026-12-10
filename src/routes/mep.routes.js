// src/routes/mep.routes.js
//
// Mündliche Ergänzungsprüfung (§20 Abs. 3 VfAusbV). Auf Antrag des Prüflings
// kann GENAU EIN schriftlicher Prüfungsbereich mündlich ergänzt werden, wenn
//   1. der Bereich schlechter als "ausreichend" bewertet wurde und
//   2. die MEP für das Bestehen den Ausschlag geben KANN.
// Beide Bedingungen liefert die schriftliche Auswertung bereits als
// `mepBereiche` (siehe schriftlich-scoring.js). Die Bewertung erfolgt – wie
// beim Fachgespräch – über eine Liste von Protokoll-Zeilen; die mündlichen
// Punkte gehen mit dem schriftlichen Ergebnis im Verhältnis 2:1 in einen neuen
// Bereichswert ein.
//
// Sonderfall "MEP auf Veranlassung der IHK": Die IHK kann eine MEP ansetzen,
// obwohl Bedingung 2 nicht erfüllt ist – etwa damit ein Bereich "ausreichend"
// wird und bei der Wiederholung angerechnet werden kann. Diese Option muss am
// Bogen bewusst gewählt werden (mep_bewertung.ihk_veranlasst); dann ist jeder
// schriftliche Bereich < ausreichend wählbar (`mepIhkBereiche`). Gerechnet wird
// unverändert 2:1; das Bestehen in diesem Termin ändert sich dadurch nicht.
//
// Übersicht (Prüflingsliste) + ein Bogen je Prüfling. Pro Prüfling ist nur eine
// MEP möglich (UNIQUE(pruefling_id) in mep_bewertung).
//
// Mehrere Prüfer können gleichzeitig am selben Bogen arbeiten – mit derselben
// Technik wie beim Fachgespräch (src/lib/protokoll-live.js): Zeilen mit eigener
// ID in mep_zeile, Speichern je Feld, Änderungen per Server-Sent Events an alle
// offenen Bögen. Der Datensatz in mep_bewertung (gewählter Bereich, Option
// "IHK") entsteht mit der ersten Eingabe: beim Anlegen der ersten Zeile oder
// bei der Bereichswahl. Bereich, Option und wählbare Bereiche stehen im
// Ergebnis, das nach jeder Änderung an alle geht – so bleiben auch sie auf
// allen Bögen gleich.
const express = require('express');
const { getDb } = require('../db');
const { requireAuth } = require('../middleware');
const { terminBySlug, bereicheFuer } = require('../lib/pruefung');
const { TEILGEBIET_BY_KEY } = require('../lib/schriftlich-struktur');
const { berechneMep, mepStatus } = require('../lib/schriftlich-scoring');
const { FACHGESPRAECH_SKALA } = require('../lib/fachgespraech-struktur');
const { bereichPunkte } = require('../lib/fachgespraech-protokoll');
const { mepZeilen, MEP_KRITERIUM } = require('../lib/protokoll-zeilen');
const { registriereProtokollLive } = require('../lib/protokoll-live');
const broker = require('../lib/live-broker');
const { ladeTerminErgebnisse } = require('../lib/termin-ergebnisse');

const router = express.Router();

const BOGEN_PFAD = '/pruefung/:slug/mep/:prueflingId';
const KEINE_MEP = 'In diesem Bereich ist keine MEP zulässig.';

// Lädt den Prüfungstermin per Slug (req.termin), 404 sonst.
function ladeTermin(req, res, next) {
  const db = getDb();
  const termin = terminBySlug(db, req.params.slug);
  if (!termin) return res.status(404).send('Prüfung nicht gefunden.');
  req.termin = termin;
  next();
}

// Lädt den Prüfling des Termins (req.pruefling), 404 sonst – als Text für
// Seiten und Formulare, als JSON für die Routen des Bogen-Skripts.
function ladePrueflingAls(json) {
  return (req, res, next) => {
    const pruefling = getDb()
      .prepare('SELECT * FROM pruefling WHERE id = ? AND pruefungstermin_id = ?')
      .get(req.params.prueflingId, req.termin.id);
    if (!pruefling) {
      return json
        ? res.status(404).json({ error: 'Prüfling nicht gefunden.' })
        : res.status(404).send('Prüfling nicht gefunden.');
    }
    req.pruefling = pruefling;
    next();
  };
}
const ladePrueflingSeite = ladePrueflingAls(false);
const ladePrueflingJson = ladePrueflingAls(true);

// Die gespeicherte MEP eines Prüflings (Datensatz aus mep_bewertung) oder
// undefined.
function ladeMepZeile(db, prueflingId) {
  return db
    .prepare('SELECT * FROM mep_bewertung WHERE pruefling_id = ?')
    .get(prueflingId);
}

// Die Protokoll-Zeilen der MEP eines Prüflings.
function ladeZeilen(db, prueflingId) {
  return mepZeilen.ladeFuerPruefling(db, prueflingId)[MEP_KRITERIUM] || [];
}

// Schriftliche Auswertung des Prüflings (Ergebniszeile aus
// ladeTerminErgebnisse). Je Anfrage nur einmal berechnet: Sie hängt nicht von
// der MEP ab und gilt deshalb vor und nach einer Änderung am Bogen.
function eintragVon(req) {
  if (!req.mepEintrag) {
    req.mepEintrag = ladeTerminErgebnisse(getDb(), req.termin.id).find(
      (z) => z.pruefling.id === req.pruefling.id
    );
  }
  return req.mepEintrag;
}

// Bereiche, in denen eine MEP zulässig ist: regulär nur die ausschlaggebenden
// (§20 Abs. 3), auf Veranlassung der IHK jeder schriftliche Bereich unter
// "ausreichend".
function erlaubteBereiche(eintrag, ihk) {
  return new Set(
    ihk ? eintrag.schriftlich.mepIhkBereiche.map((b) => b.key) : eintrag.schriftlich.mepBereiche
  );
}

// Menschlicher Bereichsname eines Teilgebiet-Keys.
function bereichName(key) {
  const tg = TEILGEBIET_BY_KEY.get(key);
  return tg ? tg.name : key;
}

// Zustand des MEP-Bogens eines Prüflings: Modus (regulär / IHK-veranlasst),
// wählbare Bereiche und die Bereichspunkte für die Rechnung.
//
// eintrag:   Ergebniszeile aus ladeTerminErgebnisse()
// mepZeile:  gespeicherte MEP (oder undefined)
// ihkWunsch: gewünschter Modus, solange noch nichts gespeichert ist
// Rückgabe:
//   ihk:          true = MEP auf Veranlassung der IHK
//   ihkMoeglich:  es gibt überhaupt einen Bereich < 50 (Option anbietbar)
//   ihkErzwungen: der gespeicherte Bereich ist NUR über die Option zulässig –
//                 sie lässt sich dann nicht abwählen
//   auswahl:      [{ key, name, schriftlich, hinweis }] der wählbaren Bereiche
//   punkteJeBereich, fachgespraech: Eingaben für berechneMep()
function bogenZustand(eintrag, mepZeile, ihkWunsch) {
  const schriftlich = eintrag.schriftlich;
  const regulaer = schriftlich.mepBereiche;
  const ihkListe = schriftlich.mepIhkBereiche;
  // Gespeichert ist maßgeblich; ohne gespeicherte MEP gilt der Wunsch.
  const ihk = mepZeile ? Boolean(mepZeile.ihk_veranlasst) : Boolean(ihkWunsch);
  const ihkErzwungen = Boolean(mepZeile) && ihk && !regulaer.includes(mepZeile.teilgebiet);

  let auswahl;
  if (ihk) {
    auswahl = ihkListe.map((b) => ({
      key: b.key,
      name: bereichName(b.key),
      schriftlich: b.schriftlich,
      hinweis:
        b.noetigeMuendlich !== null
          ? `mündlich mind. ${b.noetigeMuendlich} für 50 im Bereich`
          : `50 im Bereich nicht erreichbar (höchstens ${b.maxNachMep})`,
    }));
  } else {
    // Nur die Bereiche, in denen die MEP den Ausschlag geben kann.
    auswahl = regulaer.map((key) => {
      const noetig = schriftlich.bereiche[key].noetigeMuendlich;
      return {
        key,
        name: bereichName(key),
        schriftlich: schriftlich.bereiche[key].punkte,
        hinweis: noetig !== null && noetig !== undefined ? `mündlich mind. ${noetig} nötig` : '',
      };
    });
  }

  const punkteJeBereich = {};
  for (const key of Object.keys(schriftlich.bereiche)) {
    punkteJeBereich[key] = schriftlich.bereiche[key].punkte;
  }
  return {
    ihk,
    ihkMoeglich: ihkListe.length > 0,
    ihkErzwungen,
    auswahl,
    punkteJeBereich,
    fachgespraech: eintrag.bereiche.fachgespraech,
  };
}

// Ergebnis nach MEP inkl. Statustext – für Erstanzeige und Live-Antwort gleich.
function mepErgebnis(zustand, teilgebiet, muendlich) {
  const info = berechneMep(zustand.punkteJeBereich, teilgebiet, muendlich, zustand.fachgespraech);
  const status = mepStatus({ ...info, ihkVeranlasst: zustand.ihk });
  return {
    muendlich,
    schriftlich: info.schriftlich,
    bereichNachMep: info.bereichNachMep,
    gesamt: info.gewichtet,
    bestanden: info.bestanden,
    offen: info.offen,
    wirksam: info.wirksam,
    ihkVeranlasst: zustand.ihk,
    bereichBestanden: status.bereichBestanden,
    statusText: status.text,
    statusKlasse: status.klasse,
  };
}

// Mündliche Punkte aus den Protokoll-Zeilen (null ohne bewertete Zeile).
function muendlichVon(zeilen) {
  return zeilen.some((z) => z.skala !== '') ? bereichPunkte(zeilen) : null;
}

// Stand des Bogens für Antworten und das Ereignis `ergebnis`: das Ergebnis nach
// MEP und dazu, was alle offenen Bögen gleich zeigen müssen – gewählter
// Bereich, Option "IHK" und die wählbaren Bereiche.
//
// Ohne gespeicherte MEP (`vorhanden: false`) gibt es keinen gemeinsamen Stand:
// Jeder Bogen zeigt dann seine eigene Vorauswahl (Bereich, Option), bis jemand
// die erste Eingabe speichert.
function standDesBogens(req, db) {
  const mepZeile = ladeMepZeile(db, req.pruefling.id);
  if (!mepZeile) {
    return {
      vorhanden: false,
      teilgebiet: null,
      ihkErzwungen: false,
      auswahl: null,
      muendlich: null,
      schriftlich: null,
      bereichNachMep: null,
      gesamt: null,
      bestanden: false,
      offen: false,
      wirksam: false,
      ihkVeranlasst: null,
      bereichBestanden: null,
      statusText: '–',
      statusKlasse: '',
    };
  }
  const zustand = bogenZustand(eintragVon(req), mepZeile, false);
  return {
    vorhanden: true,
    teilgebiet: mepZeile.teilgebiet,
    ihkErzwungen: zustand.ihkErzwungen,
    auswahl: zustand.auswahl,
    ...mepErgebnis(zustand, mepZeile.teilgebiet, muendlichVon(ladeZeilen(db, req.pruefling.id))),
  };
}

// Legt den Datensatz der MEP an (erste Eingabe am Bogen). `ihk` ist der am
// Bogen gewählte Modus. Rückgabe: null oder { status, error }, wenn im Bereich
// keine MEP zulässig ist.
function legeMepAn(req, db, teilgebiet, ihk) {
  if (!erlaubteBereiche(eintragVon(req), ihk).has(teilgebiet)) {
    return { status: 400, error: KEINE_MEP };
  }
  db.prepare('INSERT INTO mep_bewertung (pruefling_id, teilgebiet, ihk_veranlasst) VALUES (?, ?, ?)')
    .run(req.pruefling.id, teilgebiet, ihk ? 1 : 0);
  return null;
}

// Schreibsperre für die Zeilen: Ist der gespeicherte Bereich nicht (mehr)
// zulässig – etwa weil sich die schriftlichen Punkte geändert haben –, wird
// nichts gespeichert, bis ein zulässiger Bereich gewählt oder die MEP gelöscht
// ist.
function bereichZulaessig(req, res, next) {
  const mepZeile = ladeMepZeile(getDb(), req.pruefling.id);
  if (
    mepZeile &&
    !erlaubteBereiche(eintragVon(req), Boolean(mepZeile.ihk_veranlasst)).has(mepZeile.teilgebiet)
  ) {
    return res.status(400).json({ error: KEINE_MEP });
  }
  next();
}

// --- Übersicht: Prüflingsliste mit MEP-Status ---

router.get('/pruefung/:slug/mep', requireAuth, ladeTermin, (req, res) => {
  const db = getDb();
  const termin = req.termin;
  // Schriftliche Auswertung je Prüfling liefert mepBereiche (nur die Bereiche,
  // in denen eine MEP den Ausschlag geben kann) und den Stand nach MEP.
  const zeilen = ladeTerminErgebnisse(db, termin.id);

  const uebersicht = zeilen.map((z) => {
    const mepZeile = ladeMepZeile(db, z.pruefling.id);
    return {
      pruefling: z.pruefling,
      mepMoeglich: z.schriftlich.mepMoeglich,
      mepBereiche: z.schriftlich.mepBereiche.map((k) => ({ key: k, name: bereichName(k) })),
      // Nur auf Veranlassung der IHK wählbar (jeder Bereich < 50).
      ihkBereiche: z.schriftlich.mepIhkBereiche.map((b) => ({ key: b.key, name: bereichName(b.key) })),
      // Bereits bewertete/durchgeführte MEP?
      mep: z.mep,
      hatEingabe: Boolean(mepZeile),
    };
  });

  res.render('mep/uebersicht', {
    title: 'Mündliche Ergänzungsprüfung',
    user: req.user,
    termin,
    uebersicht,
    bereiche: bereicheFuer(termin.art),
    aktiverBereich: 'mep',
  });
});

// --- Bogen je Prüfling ---

router.get(BOGEN_PFAD, requireAuth, ladeTermin, ladePrueflingSeite, (req, res) => {
  const db = getDb();
  const termin = req.termin;
  const pruefling = req.pruefling;

  const geschwister = db
    .prepare('SELECT id, name FROM pruefling WHERE pruefungstermin_id = ? ORDER BY name')
    .all(pruefling.pruefungstermin_id);

  // Schriftliche Auswertung dieses Prüflings (für mepBereiche + Bereichspunkte).
  const eintrag = eintragVon(req);

  // Gespeicherte MEP laden; ohne sie bestimmt ?ihk=1 den Modus.
  const mepZeile = ladeMepZeile(db, pruefling.id);
  const zustand = bogenZustand(eintrag, mepZeile, req.query.ihk === '1');
  const auswahl = zustand.auswahl;
  const gewaehltesTeilgebiet = mepZeile ? mepZeile.teilgebiet : (auswahl[0] ? auswahl[0].key : null);
  const zeilen = mepZeile ? ladeZeilen(db, pruefling.id) : [];

  // Ergebnis nach MEP (live berechenbar, hier für die Erstanzeige).
  const muendlich = muendlichVon(zeilen);
  const mepInfo = mepErgebnis(zustand, gewaehltesTeilgebiet, muendlich);

  // Für die Rückfrage beim Löschen: Gibt es bereits einen Wiederholer, der
  // Ergebnisse dieses Prüflings übernimmt?
  const hatWiederholer = Boolean(
    db.prepare('SELECT 1 FROM pruefling WHERE wiederholt_von = ? LIMIT 1').get(pruefling.id)
  );

  res.render('mep/bogen', {
    title: `Mündliche Ergänzungsprüfung – ${pruefling.name}`,
    user: req.user,
    termin,
    pruefling,
    geschwister,
    auswahl,
    ihk: zustand.ihk,
    ihkMoeglich: zustand.ihkMoeglich,
    ihkErzwungen: zustand.ihkErzwungen,
    hatEingabe: Boolean(mepZeile),
    hatWiederholer,
    gewaehltesTeilgebiet,
    zeilen,
    muendlich,
    mepInfo,
    skala: FACHGESPRAECH_SKALA,
    bereiche: bereicheFuer(termin.art),
    aktiverBereich: 'mep',
  });
});

// --- Gleichzeitige Bearbeitung: Stand, Ereignis-Strom, Zeilen-Routen ---

const live = registriereProtokollLive(router, {
  pfad: BOGEN_PFAD,
  vorab: [requireAuth, ladeTermin, ladePrueflingJson],
  schreibSperre: bereichZulaessig,
  speicher: mepZeilen,
  raum: (req) => `mep:${req.pruefling.id}`,
  kriteriumGueltig: (req, key) => key === MEP_KRITERIUM,
  // Die erste Zeile legt auch die MEP an – mit dem Bereich und der Option, die
  // am Bogen gewählt sind. Besteht die MEP schon, gilt, was gespeichert ist.
  vorAnlegen(req, db) {
    if (ladeMepZeile(db, req.pruefling.id)) return null;
    const { teilgebiet, ihkVeranlasst } = req.body || {};
    return legeMepAn(req, db, teilgebiet, ihkVeranlasst === true);
  },
  ergebnis: standDesBogens,
});

// --- Bereichswahl ---
//
// { teilgebiet, ihkVeranlasst }. Genau eine MEP je Prüfling: Ein Wechsel stellt
// den Bereich um, das Protokoll bleibt. Ohne gespeicherte MEP legt die Wahl sie
// an; `ihkVeranlasst` (der am Bogen gewählte Modus) zählt nur dann. Besteht die
// MEP, entscheidet die gespeicherte Option, welche Bereiche zulässig sind – sie
// wird nur über das Formular "Option" umgestellt.
//
// Wählen zwei Prüfer gleichzeitig, gilt die spätere Wahl; die anderen Bögen
// bekommen das Ereignis `bereich` (wer hat was gewählt) und stellen sich um.
router.post(`${BOGEN_PFAD}/bereich`, requireAuth, ladeTermin, ladePrueflingJson, express.json(), (req, res) => {
  const db = getDb();
  const { teilgebiet, ihkVeranlasst } = req.body || {};
  const mepZeile = ladeMepZeile(db, req.pruefling.id);
  if (!mepZeile) {
    const fehler = legeMepAn(req, db, teilgebiet, ihkVeranlasst === true);
    if (fehler) return res.status(fehler.status).json({ error: fehler.error });
  } else {
    if (!erlaubteBereiche(eintragVon(req), Boolean(mepZeile.ihk_veranlasst)).has(teilgebiet)) {
      return res.status(400).json({ error: KEINE_MEP });
    }
    if (mepZeile.teilgebiet === teilgebiet) {
      return res.json({ teilgebiet, ergebnis: live.ergebnisMitStand(req) });
    }
    db.prepare('UPDATE mep_bewertung SET teilgebiet = ? WHERE pruefling_id = ?')
      .run(teilgebiet, req.pruefling.id);
  }
  live.sende(req, 'bereich', { teilgebiet, name: bereichName(teilgebiet) });
  res.json({ teilgebiet, ergebnis: live.sendeErgebnis(req) });
});

// --- Option "MEp auf Veranlassung der IHK" an-/abwählen ---
//
// Klassisches Formular (Checkbox). Mit gespeicherter MEP wird das Kennzeichen
// dort umgestellt; ohne sie trägt die Weiterleitung (?ihk=1) den Modus, bis die
// erste Eingabe gespeichert wird. Abwählen ist nur möglich, wenn der
// gespeicherte Bereich auch regulär zulässig ist – sonst bliebe eine MEP in
// einem Bereich stehen, in dem sie nach §20 Abs. 3 nicht zulässig wäre.
// Andere offene Bögen erfahren die Umstellung über `option` und `ergebnis`.
router.post(`${BOGEN_PFAD}/option`, requireAuth, ladeTermin, ladePrueflingSeite, (req, res) => {
  const db = getDb();
  const pruefling = req.pruefling;

  let ihk = req.body && req.body.ihk_veranlasst === '1';
  const mepZeile = ladeMepZeile(db, pruefling.id);
  if (mepZeile) {
    const regulaerZulaessig = eintragVon(req).schriftlich.mepBereiche.includes(mepZeile.teilgebiet);
    if (!ihk && !regulaerZulaessig) ihk = true;
    if (Boolean(mepZeile.ihk_veranlasst) !== ihk) {
      db.prepare('UPDATE mep_bewertung SET ihk_veranlasst = ? WHERE pruefling_id = ?')
        .run(ihk ? 1 : 0, pruefling.id);
      live.sende(req, 'option', { ihkVeranlasst: ihk });
      live.sendeErgebnis(req);
    }
  }
  res.redirect(`/pruefung/${req.termin.slug}/mep/${pruefling.id}${ihk ? '?ihk=1' : ''}`);
});

// --- MEP löschen ---
//
// Entfernt die gespeicherte MEP eines Prüflings samt Protokoll (z. B. eine
// versehentlich angelegte). Danach gilt wieder der rein schriftliche Stand;
// die Option "auf Veranlassung der IHK" ist damit ebenfalls zurückgesetzt.
// Die Rückfrage stellt das Formular (confirm), wie bei den Admin-Löschungen.
// Andere offene Bögen bekommen je Zeile `zeile-geloescht` (ungespeicherter Text
// darin wird dort als Hinweis gerettet), dann `mep-geloescht` und `ergebnis`.
router.post(`${BOGEN_PFAD}/loeschen`, requireAuth, ladeTermin, ladePrueflingSeite, (req, res) => {
  const db = getDb();
  const pruefling = req.pruefling;
  const { zeilen, geloescht } = db.transaction(() => {
    const vorher = ladeZeilen(db, pruefling.id);
    mepZeilen.loescheAlle(db, pruefling.id);
    const { changes } = db.prepare('DELETE FROM mep_bewertung WHERE pruefling_id = ?').run(pruefling.id);
    return { zeilen: vorher, geloescht: changes > 0 };
  })();
  if (geloescht || zeilen.length) {
    broker.vergissSchreiber(`mep:${pruefling.id}`, 'zeile:');
    // Von unten nach oben: So nennt ein Hinweis auf geretteten Text auf den
    // anderen Bögen noch die Zeilennummer, die dort bis eben zu sehen war.
    for (const z of [...zeilen].reverse()) {
      live.sende(req, 'zeile-geloescht', { id: z.id, kriterium: MEP_KRITERIUM });
    }
    live.sende(req, 'mep-geloescht', {});
    live.sendeErgebnis(req);
  }
  res.redirect(`/pruefung/${req.termin.slug}/mep/${pruefling.id}`);
});

module.exports = router;
