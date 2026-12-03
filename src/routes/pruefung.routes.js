const express = require('express');
const { getDb } = require('../db');
const { requireAuth } = require('../middleware');
const { ART_LABEL, bereicheFuer, terminBySlug } = require('../lib/pruefung');
const { ladeTerminErgebnisse } = require('../lib/termin-ergebnisse');
const { TEILGEBIETE } = require('../lib/schriftlich-struktur');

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
    teilgebiete: TEILGEBIETE,
  });
});

// Druckansicht der Ergebnisübersicht (A4 quer) – wird im Browser über
// "Als PDF speichern" zum PDF-Export. Eigenständige Seite ohne Layout.
router.get('/pruefung/:slug/export', requireAuth, ladeTermin, (req, res) => {
  const db = getDb();
  const termin = req.termin;
  res.render('pruefung/export', {
    layout: false,
    termin,
    artLabel: ART_LABEL[termin.art] || termin.art,
    zeilen: ladeTerminErgebnisse(db, termin.id),
    stand: new Date().toLocaleString('de-DE', { timeZone: 'Europe/Berlin', dateStyle: 'medium', timeStyle: 'short' }),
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
