// tests/wiederholer-mep.test.js
//
// Wiederholer-Übernahme mit MEP (gegen eine temporäre SQLite-Datei) und die
// Migration der Spalte mep_bewertung.ihk_veranlasst.
//
// Leitbeispiel: P0 (Termin A) besteht WISO 69, Durchführung 55, Fachgespräch 50.
// P1 (Termin B, Wiederholer von P0) schreibt Planung 42 und Energie 12 und
// bekommt von der IHK eine MEP in Planung. P2 (Termin C) wiederholt P1.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'notentool-test-'));
let dbNr = 0;

// Frische Datenbank über den normalen Weg (Schema + Migrationen).
function frischeDb() {
  const { getDb, closeDb } = require('../src/db');
  closeDb();
  process.env.DB_PATH = path.join(tmpDir, `test-${++dbNr}.sqlite`);
  return getDb();
}

test.after(() => {
  require('../src/db').closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const { ladeTerminErgebnisse, finaleTeilpunkteVon } = require('../src/lib/termin-ergebnisse');
const { FACHGESPRAECH_KRITERIEN } = require('../src/lib/fachgespraech-struktur');
const { mepZeilen, MEP_KRITERIUM } = require('../src/lib/protokoll-zeilen');

function termin(db, name) {
  return db.prepare('INSERT INTO pruefungstermin (name, slug) VALUES (?, ?)').run(name, name).lastInsertRowid;
}
function pruefling(db, terminId, name, wiederholtVon = null) {
  return db
    .prepare('INSERT INTO pruefling (pruefungstermin_id, name, wiederholt_von) VALUES (?, ?, ?)')
    .run(terminId, name, wiederholtVon).lastInsertRowid;
}
// Finaler Bogen (pruefer_id NULL): felder = { u1: 5, gebunden: 13, ... }.
function schriftlich(db, prueflingId, teilgebiet, felder) {
  const ins = db.prepare(
    'INSERT INTO schriftlich_punkt (pruefling_id, pruefer_id, teilgebiet, feld, punkte) VALUES (?, NULL, ?, ?, ?)'
  );
  for (const [feld, punkte] of Object.entries(felder)) ins.run(prueflingId, teilgebiet, feld, punkte);
}
// Fachgespräch über den manuellen Bereichs-Override je Kriterium.
function fachgespraech(db, prueflingId, punkte) {
  const ins = db.prepare(
    'INSERT INTO fachgespraech_bewertung (pruefling_id, kriterium_key, punkte) VALUES (?, ?, ?)'
  );
  for (const k of FACHGESPRAECH_KRITERIEN) ins.run(prueflingId, k.key, punkte);
}
// MEP mit Protokoll-Zeilen; skalen = Liste von Skala-Keys. Die Zeilen liegen in
// mep_zeile, mep_bewertung.protokoll ist deren Spiegel.
function mep(db, prueflingId, teilgebiet, skalen, ihk) {
  db.prepare('INSERT INTO mep_bewertung (pruefling_id, teilgebiet, ihk_veranlasst) VALUES (?, ?, ?)')
    .run(prueflingId, teilgebiet, ihk ? 1 : 0);
  mepZeilen.ersetze(db, {
    prueflingId,
    kriterium: MEP_KRITERIUM,
    zeilen: skalen.map((s) => ({ thema: 'Thema', begruendung: '', skala: s })),
  });
  mepZeilen.spiegele(db, prueflingId, MEP_KRITERIUM);
}
// 65 mündlich: (10 + 7,5 + 5 + 5 + 5) × 10 / 5.
const SKALEN_65 = ['pp', 'p', 'null', 'null', 'null'];
// 64 mündlich: 7 × 10 von 11 Zeilen -> 63,6 -> 64.
const SKALEN_64 = [...Array(7).fill('pp'), ...Array(4).fill('mm')];

// Baut das Leitbeispiel; mepSkalen = null -> keine MEP.
function baueBeispiel(mepSkalen, ihk = true) {
  const db = frischeDb();
  const a = termin(db, 'a');
  const b = termin(db, 'b');
  const c = termin(db, 'c');
  const p0 = pruefling(db, a, 'Prüfling');
  schriftlich(db, p0, 'wiso', { gebunden: 13, u1: 6, u2: 6, u3: 6, u4: 5, u5: 5 }); // 35 + 34 = 69
  schriftlich(db, p0, 'planung', { u1: 10, u2: 10, u3: 10 }); // 30
  schriftlich(db, p0, 'durchfuehrung', { u1: 10, u2: 10, u3: 10, u4: 10, u5: 10, u6: 10 }); // 60/1,1 = 55
  schriftlich(db, p0, 'energie', { u1: 5 }); // 10
  fachgespraech(db, p0, 50);

  const p1 = pruefling(db, b, 'Prüfling', p0);
  schriftlich(db, p1, 'planung', { u1: 10, u2: 10, u3: 10, u4: 10, u5: 2 }); // 42
  schriftlich(db, p1, 'energie', { u1: 6 }); // 12
  if (mepSkalen) mep(db, p1, 'planung', mepSkalen, ihk);

  const p2 = pruefling(db, c, 'Prüfling', p1);
  return { db, a, b, c, p0, p1, p2 };
}

test('Beispiel in Termin B: Bereichswerte, keine reguläre MEP, IHK-Bereiche', () => {
  const { db, b } = baueBeispiel(null);
  const [z] = ladeTerminErgebnisse(db, b);
  assert.deepEqual(z.bereiche, { wiso: 69, planung: 42, durchfuehrung: 55, energie: 12, fachgespraech: 50 });
  assert.deepEqual(z.schriftlich.mepBereiche, []);
  assert.deepEqual(z.schriftlich.mepIhkBereiche.map((x) => x.key), ['planung', 'energie']);
  assert.equal(z.mep, null);
  assert.equal(z.gesamt.status, 'nicht_bestanden');
});

test('IHK-MEP mit 65 Punkten: Planung 50, Prüfung bleibt nicht bestanden', () => {
  const { db, b } = baueBeispiel(SKALEN_65);
  const [z] = ladeTerminErgebnisse(db, b);
  assert.equal(z.mep.muendlich, 65);
  assert.equal(z.mep.bereichNachMep, 50);
  assert.equal(z.mep.ihkVeranlasst, true);
  assert.equal(z.mep.bereichBestanden, true);
  assert.equal(z.mep.bestanden, false);
  assert.equal(z.mep.statusText, 'Planung bestanden (MEp) · Prüfung nicht bestanden');
  assert.equal(z.gesamt.status, 'nicht_bestanden');
});

test('Übernahme: Wiederholer bekommt Planung = 50 (und die Kette WISO/Durchführung/Fachgespräch)', () => {
  const { db, c, p1 } = baueBeispiel(SKALEN_65);
  assert.deepEqual(finaleTeilpunkteVon(db, p1), {
    wiso: 69, planung: 50, durchfuehrung: 55, energie: 12, fachgespraech: 50,
  });
  const [z] = ladeTerminErgebnisse(db, c);
  assert.equal(z.bereiche.planung, 50);
  assert.equal(z.bereiche.wiso, 69);
  assert.equal(z.bereiche.durchfuehrung, 55);
  assert.equal(z.bereiche.fachgespraech, 50);
  assert.equal(z.bereiche.energie, null); // ist zu wiederholen
  assert.deepEqual(z.wiederholer.uebernommeneBereiche.sort(), ['durchfuehrung', 'planung', 'wiso']);
  assert.equal(z.wiederholer.fachgespraechUebernommen, true);
  assert.equal(z.gesamt.status, 'offen');
});

test('Übernahme: bei 64 Punkten wird Planung nicht übernommen', () => {
  const { db, c, p1 } = baueBeispiel(SKALEN_64);
  assert.equal(finaleTeilpunkteVon(db, p1).planung, 49);
  const [z] = ladeTerminErgebnisse(db, c);
  assert.equal(z.bereiche.planung, null);
  assert.ok(!z.wiederholer.uebernommeneBereiche.includes('planung'));
});

test('Übernahme: ohne MEP wird Planung nicht übernommen', () => {
  const { db, c, p1 } = baueBeispiel(null);
  assert.equal(finaleTeilpunkteVon(db, p1).planung, 42);
  const [z] = ladeTerminErgebnisse(db, c);
  assert.equal(z.bereiche.planung, null);
  assert.ok(!z.wiederholer.uebernommeneBereiche.includes('planung'));
});

test('Übernahme gilt für jede bewertete MEP, auch eine reguläre', () => {
  const { db, c } = baueBeispiel(SKALEN_65, false);
  const [z] = ladeTerminErgebnisse(db, c);
  assert.equal(z.bereiche.planung, 50);
});

test('MEP ohne bewertete Zeile ändert nichts', () => {
  const { db, b, p1 } = baueBeispiel(['', '']);
  assert.equal(finaleTeilpunkteVon(db, p1).planung, 42);
  assert.equal(ladeTerminErgebnisse(db, b)[0].mep, null);
});

test('Migration: bestehende mep_bewertung bekommt ihk_veranlasst, Daten bleiben', () => {
  const { closeDb, getDb } = require('../src/db');
  closeDb();
  const datei = path.join(tmpDir, 'alt.sqlite');
  // Stand vor der Änderung: Tabelle ohne die neue Spalte, mit einer MEP.
  const alt = new Database(datei);
  alt.exec(`
    CREATE TABLE mep_bewertung (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pruefling_id INTEGER NOT NULL,
      teilgebiet TEXT NOT NULL,
      protokoll TEXT,
      UNIQUE(pruefling_id)
    );
    INSERT INTO mep_bewertung (pruefling_id, teilgebiet, protokoll) VALUES (7, 'wiso', '[{"thema":"x","begruendung":"","skala":"pp"}]');
  `);
  alt.close();

  process.env.DB_PATH = datei;
  const db = getDb();
  const spalten = db.prepare('PRAGMA table_info(mep_bewertung)').all().map((s) => s.name);
  assert.ok(spalten.includes('ihk_veranlasst'));
  const zeile = db.prepare('SELECT * FROM mep_bewertung').get();
  assert.equal(zeile.pruefling_id, 7);
  assert.equal(zeile.teilgebiet, 'wiso');
  assert.equal(zeile.protokoll, '[{"thema":"x","begruendung":"","skala":"pp"}]');
  assert.equal(zeile.ihk_veranlasst, 0);
  // Idempotent: ein zweiter Start ändert nichts und wirft nicht.
  closeDb();
  assert.equal(getDb().prepare('SELECT COUNT(*) AS n FROM mep_bewertung').get().n, 1);
});
