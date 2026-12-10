// tests/mep-ihk.test.js
//
// MEP auf Veranlassung der IHK (reine Rechenlogik, ohne DB) und Regression der
// regulären MEP-Logik nach §20 Abs. 3 VfAusbV.
//
// Leitbeispiel (Wiederholer): WISO 69, Planung 42, Durchführung 55, Energie 12,
// Fachgespräch 50. Bestehen ist in diesem Termin unmöglich (Sperrfach Energie),
// die IHK setzt trotzdem eine MEP in Planung an.

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  berechneSchriftlichGesamt,
  berechneMep,
  mepBereicheIhk,
  mepStatus,
  noetigeMepFuerBereich,
  nachMep,
  pruefeBestehen,
} = require('../src/lib/schriftlich-scoring');

const BEISPIEL = { wiso: 69, planung: 42, durchfuehrung: 55, energie: 12 };
const FG = 50;

test('Beispiel: regulär ist keine MEP möglich', () => {
  const g = berechneSchriftlichGesamt(BEISPIEL, FG);
  assert.equal(g.bestanden, false);
  assert.equal(g.mepMoeglich, false);
  assert.deepEqual(g.mepBereiche, []);
});

test('Beispiel: mit IHK-Option sind Planung und Energie wählbar', () => {
  const liste = mepBereicheIhk(BEISPIEL);
  assert.deepEqual(liste.map((b) => b.key), ['planung', 'energie']);
  const planung = liste.find((b) => b.key === 'planung');
  assert.equal(planung.schriftlich, 42);
  assert.equal(planung.noetigeMuendlich, 65);
  const energie = liste.find((b) => b.key === 'energie');
  assert.equal(energie.noetigeMuendlich, null); // (2·12+100)/3 = 41
  assert.equal(energie.maxNachMep, 41);
});

test('IHK-Option: nicht erfasste Bereiche und Bereiche ab 50 sind nicht wählbar', () => {
  const liste = mepBereicheIhk({ wiso: null, planung: 50, durchfuehrung: 49, energie: undefined });
  assert.deepEqual(liste.map((b) => b.key), ['durchfuehrung']);
});

test('Beispiel: 65 mündlich -> Planung 50 bestanden, Prüfung nicht bestanden', () => {
  const r = berechneMep(BEISPIEL, 'planung', 65, FG);
  assert.equal(r.wirksam, true);
  assert.equal(r.bereichNachMep, 50); // (2·42+65)/3 = 49,67
  assert.equal(r.punkteNachMep.planung, 50);
  assert.equal(r.bestanden, false);
  assert.equal(r.offen, false);
  const s = mepStatus({ ...r, ihkVeranlasst: true });
  assert.equal(s.text, 'Planung bestanden (MEp) · Prüfung nicht bestanden');
  assert.equal(s.klasse, 'durchgefallen');
  assert.equal(s.bereichBestanden, true);
});

test('Beispiel: 64 mündlich -> Planung 49, weiter nicht bestanden', () => {
  const r = berechneMep(BEISPIEL, 'planung', 64, FG);
  assert.equal(r.bereichNachMep, 49); // (2·42+64)/3 = 49,33
  assert.equal(r.bestanden, false);
  const s = mepStatus({ ...r, ihkVeranlasst: true });
  assert.equal(s.text, 'Planung nicht bestanden (MEp) · Prüfung nicht bestanden');
  assert.equal(s.bereichBestanden, false);
});

test('noetigeMepFuerBereich: Grenzen', () => {
  assert.equal(noetigeMepFuerBereich(42), 65);
  assert.equal(noetigeMepFuerBereich(49), 51); // (98+51)/3 = 49,67
  assert.equal(noetigeMepFuerBereich(25), 99); // (50+99)/3 = 49,67
  assert.equal(noetigeMepFuerBereich(24), null); // (48+100)/3 = 49,33
});

test('mepStatus: reguläre MEP bleibt beim bisherigen Wortlaut', () => {
  assert.equal(mepStatus({ bereichNachMep: 55, bestanden: true, offen: false }).text, 'bestanden');
  assert.equal(mepStatus({ bereichNachMep: 45, bestanden: false, offen: false }).text, 'nicht bestanden');
  assert.equal(
    mepStatus({ bereichNachMep: 55, bestanden: false, offen: true }).text,
    'offen – Fachgespräch fehlt'
  );
  assert.equal(mepStatus({ wirksam: false }).text, '–');
});

// --- Regression: reguläre MEP-Logik (§20 Abs. 3) ---

test('Regression: MEP in dem einen mangelhaften Bereich, der den Ausschlag gibt', () => {
  // Zwei Bereiche mangelhaft -> nicht bestanden; MEP in einem davon heilt das.
  const punkte = { wiso: 45, planung: 60, durchfuehrung: 44, energie: 60 };
  const g = berechneSchriftlichGesamt(punkte, 60);
  assert.equal(g.bestanden, false);
  assert.equal(g.mepMoeglich, true);
  assert.deepEqual(g.mepBereiche, ['wiso', 'durchfuehrung']);
  // WISO: kleinstes m mit round((90+m)/3) >= 50 -> 59.
  assert.equal(g.bereiche.wiso.noetigeMuendlich, 59);
  assert.equal(g.bereiche.durchfuehrung.noetigeMuendlich, 61);
  const r = berechneMep(punkte, 'wiso', 59, 60);
  assert.equal(r.bereichNachMep, 50);
  assert.equal(r.bestanden, true);
  assert.equal(berechneMep(punkte, 'wiso', 58, 60).bestanden, false);
});

test('Regression: Sperrfach Energie knapp unter 50 -> MEP nur dort', () => {
  const punkte = { wiso: 60, planung: 60, durchfuehrung: 60, energie: 40 };
  const g = berechneSchriftlichGesamt(punkte, 60);
  assert.deepEqual(g.mepBereiche, ['energie']);
  assert.equal(g.bereiche.energie.noetigeMuendlich, 69); // (80+69)/3 = 49,67
});

test('Regression: bestanden -> keine MEP; ohne MEP-Angaben unverändert', () => {
  const punkte = { wiso: 60, planung: 60, durchfuehrung: 60, energie: 60 };
  const g = berechneSchriftlichGesamt(punkte, 60);
  assert.equal(g.bestanden, true);
  assert.equal(g.mepMoeglich, false);
  const r = berechneMep(punkte, null, null, 60);
  assert.equal(r.wirksam, false);
  assert.deepEqual(r.punkteNachMep, punkte);
  assert.equal(r.bestanden, true);
});

test('Regression: nachMep rechnet 2:1 und rundet kaufmännisch', () => {
  assert.equal(nachMep(42, 65), 50);
  assert.equal(nachMep(42, 64), 49);
  assert.equal(nachMep(12, 100), 41);
});

test('Gesamtergebnis zählt über alle fünf Bereiche (§20 Abs. 2 Nr. 1)', () => {
  const punkte = { wiso: 50, planung: 50, durchfuehrung: 38, energie: 50 }; // schriftlich 46
  assert.equal(pruefeBestehen(punkte, 58).gesamtAlles, 52);
  assert.equal(pruefeBestehen(punkte, 58).bestanden, true);
  assert.equal(pruefeBestehen(punkte, 50).bestanden, false);
  // Ohne Fachgespräch: weder bestanden noch gescheitert.
  assert.equal(pruefeBestehen(punkte).bestanden, false);
  assert.equal(pruefeBestehen(punkte).offen, true);
});
