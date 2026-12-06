const express = require('express');
const { getDb } = require('../db');
const { requireAuth } = require('../middleware');
const { ART_LABEL, bereicheFuer, terminBySlug } = require('../lib/pruefung');
const { ladeTerminErgebnisse, ladeEinzelbewertungen } = require('../lib/termin-ergebnisse');
const { TEILGEBIETE } = require('../lib/schriftlich-struktur');
const { baueNiederschrift } = require('../lib/niederschrift');

const router = express.Router();

// Lädt den Prüfungstermin per Slug und hängt ihn an req.termin. 404 sonst.
function ladeTermin(req, res, next) {
  const db = getDb();
  const termin = terminBySlug(db, req.params.slug);
  if (!termin) return res.status(404).send('Prüfung nicht gefunden.');
  req.termin = termin;
  next();
}

// Übersicht einer Prüfung: Ergebnistabelle + Bereichs-Links je nach Art.
router.get('/pruefung/:slug', requireAuth, ladeTermin, (req, res) => {
  const db = getDb();
  const termin = req.termin;
  res.render('pruefung/uebersicht', {
    title: termin.name,
    user: req.user,
    termin,
    artLabel: ART_LABEL[termin.art] || termin.art,
    bereiche: bereicheFuer(termin.art),
    zeilen: ladeTerminErgebnisse(db, termin.id),
    einzel: ladeEinzelbewertungen(db, termin, req.user.id),
    teilgebiete: TEILGEBIETE,
  });
});

// Druckansicht der Ergebnisübersicht (A4 quer) – wird im Browser über
// "Als PDF speichern" zum PDF-Export. Eigenständige Seite ohne Layout.
// Je Prüfung (/pruefung/:slug/export) oder alle Prüfungen (/export), dann
// jede Prüfung auf einer eigenen Seite.
function exportStand() {
  return new Date().toLocaleString('de-DE', { timeZone: 'Europe/Berlin', dateStyle: 'medium', timeStyle: 'short' });
}

function exportAbschnitt(db, termin) {
  return { termin, artLabel: ART_LABEL[termin.art] || termin.art, zeilen: ladeTerminErgebnisse(db, termin.id) };
}

router.get('/pruefung/:slug/export', requireAuth, ladeTermin, (req, res) => {
  res.render('pruefung/export', {
    layout: false,
    titel: `Ergebnisse ${req.termin.name}`,
    zurueck: `/pruefung/${req.termin.slug}`,
    abschnitte: [exportAbschnitt(getDb(), req.termin)],
    stand: exportStand(),
  });
});

router.get('/export', requireAuth, (req, res) => {
  const db = getDb();
  // Reihenfolge wie im Dashboard: aktive vor vergangenen, jeweils neueste zuerst.
  const termine = db.prepare('SELECT * FROM pruefungstermin ORDER BY ist_aktiv DESC, id DESC').all();
  res.render('pruefung/export', {
    layout: false,
    titel: 'Ergebnisse aller Prüfungen',
    zurueck: '/',
    abschnitte: termine.map((t) => exportAbschnitt(db, t)),
    stand: exportStand(),
  });
});

// Berechnung für die IHK-Niederschrift der Abschlussprüfung (Punkte, MEp,
// Erg.1–3, Gesamt, Note) je Prüfling, zum Übertragen von Hand in den
// Papierbogen. ?p=<id> wählt den Prüfling, sonst der erste.
router.get('/pruefung/:slug/niederschrift', requireAuth, ladeTermin, (req, res) => {
  const db = getDb();
  const termin = req.termin;
  if (termin.art !== 'abschluss') return res.status(404).send('Nur für Abschlussprüfungen.');
  const zeilen = ladeTerminErgebnisse(db, termin.id);
  const gewaehltId = Number(req.query.p) || (zeilen[0] && zeilen[0].pruefling.id);
  const z = zeilen.find((x) => x.pruefling.id === gewaehltId) || null;
  res.render('pruefung/niederschrift', {
    title: 'Niederschrift-Berechnung',
    user: req.user,
    termin,
    bereiche: bereicheFuer(termin.art),
    aktiverBereich: 'niederschrift',
    pruefliche: zeilen.map((x) => x.pruefling),
    seite: z ? { pruefling: z.pruefling, ...baueNiederschrift(z) } : null,
  });
});

// Platzhalter für strukturell vorbereitete, aber noch nicht umgesetzte Bereiche
// (MEP; Zwischenprüfung Schriftlich/Mündlich).
function platzhalter(bereichName, aktiverBereich) {
  return (req, res) => {
    res.render('pruefung/platzhalter', {
      title: bereichName,
      user: req.user,
      termin: req.termin,
      bereichName,
      bereiche: bereicheFuer(req.termin.art),
      aktiverBereich,
    });
  };
}

// MEP hat eine eigene Route (mep.routes.js).
router.get('/pruefung/:slug/muendlich', requireAuth, ladeTermin, platzhalter('Mündliche Prüfung', 'muendlich'));

// Einstellung: dürfen Prüfer fremde Einzelbewertungen (schriftlich) sehen?
// Der Toggle sitzt in der Matrix – zurück dorthin (bzw. zur aufrufenden Seite).
router.post('/pruefung/:slug/einstellungen/einsicht', requireAuth, ladeTermin, (req, res) => {
  const db = getDb();
  const wert = req.body.einsicht_fremd === '1' ? 1 : 0;
  db.prepare('UPDATE pruefungstermin SET einsicht_fremd = ? WHERE id = ?').run(wert, req.termin.id);
  const zurueck = req.get('referer') || `/pruefung/${req.termin.slug}/schriftlich`;
  res.redirect(zurueck);
});

module.exports = router;
module.exports.ladeTermin = ladeTermin;
