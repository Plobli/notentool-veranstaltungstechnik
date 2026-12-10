// src/routes/fachgespraech.routes.js
//
// Fachgespräch-Bewertung nach IHK-Protokollierbogen. Übersicht (Prüflingsliste)
// und ein Bogen je Prüfling mit einer eigenen Tabelle je Bereich. Die fünf
// Bereiche sind fest im Code (src/lib/fachgespraech-struktur.js); je Bereich
// gibt es eine Liste von Protokoll-Zeilen (Thema, Begründung, Skalenwert). Die
// Bereichspunkte ergeben sich aus den Zeilen; der Server berechnet
// Ergebnisse/Gesamt/Bestehen und liefert sie zurück.
//
// Mehrere Prüfer können gleichzeitig am selben Bogen arbeiten: Gespeichert wird
// feingranular (eine Zeile anlegen, ein Feld ändern, …) und Änderungen gehen
// per Server-Sent Events an alle offenen Bögen. Diese Routen und die
// Konfliktregel stellt src/lib/protokoll-live.js bereit; hier kommt nur der
// Punkte-Override je Bereich dazu.
const express = require('express');
const { getDb } = require('../db');
const { requireAuth } = require('../middleware');
const {
  FACHGESPRAECH_KRITERIEN,
  FACHGESPRAECH_KRITERIUM_BY_KEY,
  FACHGESPRAECH_SKALA,
} = require('../lib/fachgespraech-struktur');
const {
  ladeFachgespraechDatenVon,
  fachgespraechErgebnis,
  setzeOverride,
} = require('../lib/fachgespraech-daten');
const { fachgespraechZeilen } = require('../lib/protokoll-zeilen');
const { registriereProtokollLive, istVersion } = require('../lib/protokoll-live');
const { finaleTeilpunkteVon } = require('../lib/termin-ergebnisse');
const { BESTEHENSGRENZE } = require('../lib/schriftlich-struktur');

const { terminBySlug, bereicheFuer } = require('../lib/pruefung');

const router = express.Router();

const BOGEN_PFAD = '/pruefung/:slug/fachgespraech/:prueflingId';

// Wiederholer: im Vortermin bestandenes Fachgespräch (>= Bestehensgrenze)?
// Rückgabe: übernommene Punkte oder null (kein Wiederholer / nicht bestanden).
function fachgespraechUebernommen(db, pruefling) {
  if (!pruefling.wiederholt_von) return null;
  const vor = finaleTeilpunkteVon(db, pruefling.wiederholt_von);
  if (vor.fachgespraech !== null && vor.fachgespraech >= BESTEHENSGRENZE) {
    return vor.fachgespraech;
  }
  return null;
}

// Lädt den Prüfungstermin per Slug (req.termin), 404 sonst.
function ladeTermin(req, res, next) {
  const db = getDb();
  const termin = terminBySlug(db, req.params.slug);
  if (!termin) return res.status(404).send('Prüfung nicht gefunden.');
  req.termin = termin;
  next();
}

// Lädt den Prüfling des Termins für die JSON-Routen (req.pruefling), 404 sonst.
function ladePruefling(req, res, next) {
  const pruefling = getDb()
    .prepare('SELECT id, name, wiederholt_von FROM pruefling WHERE id = ? AND pruefungstermin_id = ?')
    .get(req.params.prueflingId, req.termin.id);
  if (!pruefling) return res.status(404).json({ error: 'Prüfling nicht gefunden.' });
  req.pruefling = pruefling;
  next();
}

// Ein aus dem Vortermin übernommenes Fachgespräch ist nicht zu bewerten:
// jeder Schreibzugriff wird abgelehnt.
function nichtUebernommen(req, res, next) {
  if (fachgespraechUebernommen(getDb(), req.pruefling) !== null) {
    return res.status(409).json({ error: 'Fachgespräch aus dem Vortermin übernommen – gesperrt.' });
  }
  next();
}

// Serialisiert ein Berechnungsergebnis für Antworten und das Ereignis
// `ergebnis`.
function antwort(ergebnis) {
  return {
    kriterien: Object.fromEntries(
      ergebnis.kriterien.map((k) => [
        k.key,
        { punkte: k.punkte, ergebnis: k.ergebnis, errechnet: k.errechnet, override: k.override },
      ])
    ),
    gesamtpunkte: ergebnis.gesamtpunkte,
    bestanden: ergebnis.bestanden,
    note: ergebnis.note,
  };
}

// --- Übersicht: Prüflingsliste ---

router.get('/pruefung/:slug/fachgespraech', requireAuth, ladeTermin, (req, res) => {
  const db = getDb();
  const termin = req.termin;
  const pruefliche = db
    .prepare('SELECT * FROM pruefling WHERE pruefungstermin_id = ? ORDER BY name')
    .all(termin.id);

  const uebersicht = pruefliche.map((p) => {
    const uebernommen = fachgespraechUebernommen(db, p);
    if (uebernommen !== null) {
      return { pruefling: p, gesamtpunkte: uebernommen, bestanden: true, uebernommen: true };
    }
    const erg = fachgespraechErgebnis(ladeFachgespraechDatenVon(db, p.id));
    return { pruefling: p, gesamtpunkte: erg.gesamtpunkte, bestanden: erg.bestanden, uebernommen: false };
  });

  res.render('fachgespraech/uebersicht', {
    title: 'Fachgespräch',
    user: req.user,
    termin,
    uebersicht,
    bereiche: bereicheFuer(termin.art),
    aktiverBereich: 'fachgespraech',
  });
});

// --- Bogen je Prüfling ---

router.get(BOGEN_PFAD, requireAuth, ladeTermin, (req, res) => {
  const db = getDb();
  const termin = req.termin;
  const pruefling = db
    .prepare('SELECT * FROM pruefling WHERE id = ? AND pruefungstermin_id = ?')
    .get(req.params.prueflingId, termin.id);
  if (!pruefling) return res.status(404).send('Prüfling nicht gefunden.');

  const geschwister = db
    .prepare('SELECT id, name FROM pruefling WHERE pruefungstermin_id = ? ORDER BY name')
    .all(pruefling.pruefungstermin_id);

  const daten = ladeFachgespraechDatenVon(db, pruefling.id);
  const ergebnis = fachgespraechErgebnis(daten);
  const uebernommen = fachgespraechUebernommen(db, pruefling);

  res.render('fachgespraech/bogen', {
    title: `Fachgespräch – ${pruefling.name}`,
    user: req.user,
    termin,
    pruefling,
    geschwister,
    kriterien: FACHGESPRAECH_KRITERIEN,
    skala: FACHGESPRAECH_SKALA,
    zeilen: daten.zeilen,
    overrideVersion: daten.overrideVersion,
    ergebnis,
    uebernommen,
    bereiche: bereicheFuer(termin.art),
    aktiverBereich: 'fachgespraech',
  });
});

// --- Gleichzeitige Bearbeitung: Stand, Ereignis-Strom, Zeilen-Routen ---

const live = registriereProtokollLive(router, {
  pfad: BOGEN_PFAD,
  vorab: [requireAuth, ladeTermin, ladePruefling],
  schreibSperre: nichtUebernommen,
  speicher: fachgespraechZeilen,
  raum: (req) => `fachgespraech:${req.pruefling.id}`,
  kriteriumGueltig: (req, key) => FACHGESPRAECH_KRITERIUM_BY_KEY.has(key),
  // Zusätzlich zum Zeilenstand: Override und dessen Version je Bereich.
  standZusatz(req, db) {
    const daten = ladeFachgespraechDatenVon(db, req.pruefling.id);
    return {
      override: Object.fromEntries(
        FACHGESPRAECH_KRITERIEN.map((k) => [
          k.key,
          { punkte: daten.override[k.key], version: daten.overrideVersion[k.key] },
        ])
      ),
    };
  },
  ergebnis: (req, db) => antwort(fachgespraechErgebnis(ladeFachgespraechDatenVon(db, req.pruefling.id))),
});

// --- Manueller Punkte-Override eines Bereichs (überschreibt die errechneten
//     Bereichspunkte; leerer/ungültiger Wert setzt zurück auf errechnet).
//     { kriterium, punkte, basis } – basis ist die Override-Version, die der
//     Browser kannte; es gilt dieselbe Konfliktregel wie für die Zeilen. ---

router.post(`${BOGEN_PFAD}/punkte`, ...live.schreiben, (req, res) => {
  const db = getDb();
  const { kriterium, punkte, basis } = req.body || {};
  if (!FACHGESPRAECH_KRITERIUM_BY_KEY.has(kriterium)) {
    return res.status(400).json({ error: 'Unbekanntes Kriterium.' });
  }
  if (!istVersion(basis)) {
    return res.status(400).json({ error: 'Bekannte Version (basis) fehlt.' });
  }

  const r = setzeOverride(db, { prueflingId: req.pruefling.id, kriterium, punkte, basis });
  if (r.status === 'unveraendert') {
    return res.json({ kriterium, override: r.override, version: r.version, konflikt: false, ergebnis: live.ergebnisMitStand(req) });
  }
  const feldSchluessel = `override:${kriterium}`;
  const konflikt = r.konflikt
    ? live.meldeKonflikt(req, feldSchluessel, null, {
        art: 'override',
        kriterium,
        feld: 'override',
        verlorenerWert: r.konflikt.verlorenerWert,
      })
    : false;
  live.merkeSchreiber(req, feldSchluessel);
  live.sende(req, 'override', { kriterium, override: r.override, version: r.version });
  res.json({ kriterium, override: r.override, version: r.version, konflikt, ergebnis: live.sendeErgebnis(req) });
});

module.exports = router;
