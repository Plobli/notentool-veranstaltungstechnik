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
const express = require('express');
const { getDb } = require('../db');
const { requireAuth } = require('../middleware');
const { terminBySlug, bereicheFuer } = require('../lib/pruefung');
const { TEILGEBIET_BY_KEY } = require('../lib/schriftlich-struktur');
const { berechneMep, mepStatus } = require('../lib/schriftlich-scoring');
const { FACHGESPRAECH_SKALA } = require('../lib/fachgespraech-struktur');
const {
  ladeZeilenListe,
  serialisiereZeilen,
  bereichPunkte,
} = require('../lib/fachgespraech-protokoll');
const { ladeTerminErgebnisse } = require('../lib/termin-ergebnisse');

const router = express.Router();

// Lädt den Prüfungstermin per Slug (req.termin), 404 sonst.
function ladeTermin(req, res, next) {
  const db = getDb();
  const termin = terminBySlug(db, req.params.slug);
  if (!termin) return res.status(404).send('Prüfung nicht gefunden.');
  req.termin = termin;
  next();
}

// Die gespeicherte MEP eines Prüflings (Zeile aus mep_bewertung) oder null.
function ladeMepZeile(db, prueflingId) {
  return db
    .prepare('SELECT * FROM mep_bewertung WHERE pruefling_id = ?')
    .get(prueflingId);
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

router.get('/pruefung/:slug/mep/:prueflingId', requireAuth, ladeTermin, (req, res) => {
  const db = getDb();
  const termin = req.termin;
  const pruefling = db
    .prepare('SELECT * FROM pruefling WHERE id = ? AND pruefungstermin_id = ?')
    .get(req.params.prueflingId, termin.id);
  if (!pruefling) return res.status(404).send('Prüfling nicht gefunden.');

  const geschwister = db
    .prepare('SELECT id, name FROM pruefling WHERE pruefungstermin_id = ? ORDER BY name')
    .all(pruefling.pruefungstermin_id);

  // Schriftliche Auswertung dieses Prüflings (für mepBereiche + Bereichspunkte).
  const alle = ladeTerminErgebnisse(db, termin.id);
  const eintrag = alle.find((z) => z.pruefling.id === pruefling.id);

  // Gespeicherte MEP laden; ohne sie bestimmt ?ihk=1 den Modus.
  const mepZeile = ladeMepZeile(db, pruefling.id);
  const zustand = bogenZustand(eintrag, mepZeile, req.query.ihk === '1');
  const auswahl = zustand.auswahl;
  const gewaehltesTeilgebiet = mepZeile ? mepZeile.teilgebiet : (auswahl[0] ? auswahl[0].key : null);
  const zeilen = mepZeile ? ladeZeilenListe(mepZeile.protokoll) : [];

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

// --- Option "MEp auf Veranlassung der IHK" an-/abwählen ---
//
// Klassisches Formular (Checkbox). Mit gespeicherter MEP wird das Kennzeichen
// dort umgestellt; ohne sie trägt die Weiterleitung (?ihk=1) den Modus, bis die
// erste Eingabe gespeichert wird. Abwählen ist nur möglich, wenn der
// gespeicherte Bereich auch regulär zulässig ist – sonst bliebe eine MEP in
// einem Bereich stehen, in dem sie nach §20 Abs. 3 nicht zulässig wäre.
router.post('/pruefung/:slug/mep/:prueflingId/option', requireAuth, ladeTermin, (req, res) => {
  const db = getDb();
  const pruefling = db
    .prepare('SELECT id FROM pruefling WHERE id = ? AND pruefungstermin_id = ?')
    .get(req.params.prueflingId, req.termin.id);
  if (!pruefling) return res.status(404).send('Prüfling nicht gefunden.');

  let ihk = req.body && req.body.ihk_veranlasst === '1';
  const mepZeile = ladeMepZeile(db, pruefling.id);
  if (mepZeile) {
    const alle = ladeTerminErgebnisse(db, req.termin.id);
    const eintrag = alle.find((z) => z.pruefling.id === pruefling.id);
    const regulaerZulaessig = eintrag.schriftlich.mepBereiche.includes(mepZeile.teilgebiet);
    if (!ihk && !regulaerZulaessig) ihk = true;
    db.prepare('UPDATE mep_bewertung SET ihk_veranlasst = ? WHERE pruefling_id = ?')
      .run(ihk ? 1 : 0, pruefling.id);
  }
  res.redirect(`/pruefung/${req.termin.slug}/mep/${pruefling.id}${ihk ? '?ihk=1' : ''}`);
});

// --- MEP löschen ---
//
// Entfernt die gespeicherte MEP eines Prüflings samt Protokoll (z. B. eine
// versehentlich angelegte). Danach gilt wieder der rein schriftliche Stand;
// die Option "auf Veranlassung der IHK" ist damit ebenfalls zurückgesetzt.
// Die Rückfrage stellt das Formular (confirm), wie bei den Admin-Löschungen.
router.post('/pruefung/:slug/mep/:prueflingId/loeschen', requireAuth, ladeTermin, (req, res) => {
  const db = getDb();
  const pruefling = db
    .prepare('SELECT id FROM pruefling WHERE id = ? AND pruefungstermin_id = ?')
    .get(req.params.prueflingId, req.termin.id);
  if (!pruefling) return res.status(404).send('Prüfling nicht gefunden.');
  db.prepare('DELETE FROM mep_bewertung WHERE pruefling_id = ?').run(pruefling.id);
  res.redirect(`/pruefung/${req.termin.slug}/mep/${pruefling.id}`);
});

// --- Auto-Save: Bereichswahl + Protokoll-Zeilen ---

router.post('/pruefung/:slug/mep/:prueflingId/feld', requireAuth, ladeTermin, express.json(), (req, res) => {
  const db = getDb();
  const pruefling = db
    .prepare('SELECT id FROM pruefling WHERE id = ? AND pruefungstermin_id = ?')
    .get(req.params.prueflingId, req.termin.id);
  if (!pruefling) return res.status(404).json({ error: 'Prüfling nicht gefunden.' });

  const { teilgebiet, zeilen, ihkVeranlasst } = req.body || {};
  const ihk = ihkVeranlasst === true;

  // Regulär nur ausschlaggebende Bereiche zulassen (§20 Abs. 3); auf
  // Veranlassung der IHK jeden schriftlichen Bereich < ausreichend.
  const alle = ladeTerminErgebnisse(db, req.termin.id);
  const eintrag = alle.find((z) => z.pruefling.id === pruefling.id);
  const erlaubt = new Set(
    ihk
      ? eintrag.schriftlich.mepIhkBereiche.map((b) => b.key)
      : eintrag.schriftlich.mepBereiche
  );
  if (!erlaubt.has(teilgebiet)) {
    return res.status(400).json({ error: 'In diesem Bereich ist keine MEP zulässig.' });
  }

  const protokoll = serialisiereZeilen(zeilen);
  // Genau eine MEP je Prüfling: Bereichswechsel überschreibt den Datensatz.
  db.prepare(
    `INSERT INTO mep_bewertung (pruefling_id, teilgebiet, protokoll, ihk_veranlasst)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(pruefling_id)
     DO UPDATE SET teilgebiet = excluded.teilgebiet, protokoll = excluded.protokoll,
                   ihk_veranlasst = excluded.ihk_veranlasst`
  ).run(pruefling.id, teilgebiet, protokoll, ihk ? 1 : 0);

  // Ergebnis nach MEP zurückliefern (Stand wie gerade gespeichert).
  const zustand = bogenZustand(eintrag, ladeMepZeile(db, pruefling.id), ihk);
  const ergebnis = mepErgebnis(zustand, teilgebiet, muendlichVon(ladeZeilenListe(protokoll)));
  res.json({ ...ergebnis, ihkErzwungen: zustand.ihkErzwungen });
});

module.exports = router;
