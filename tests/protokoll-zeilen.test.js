// tests/protokoll-zeilen.test.js
//
// Zeilen-Speicher (src/lib/protokoll-zeilen.js), Punkte-Override
// (src/lib/fachgespraech-daten.js) und Berechnung des Fachgesprächs.
//
// Konfliktregel: Jede Änderung nennt die Feldversion, die der Schreibende
// kannte. Verschiedene Felder und verschiedene Zeilen kollidieren nie. Beim
// selben Feld gewinnt der letzte Schreibvorgang; der Speicher meldet dann den
// überschriebenen Wert, damit der Verlierer ihn zurückbekommt.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'notentool-zeilen-'));
process.env.DB_PATH = path.join(tmpDir, 'zeilen.sqlite');

const { getDb, closeDb } = require('../src/db');
const { fachgespraechZeilen: speicher, pruefeFeldwert } = require('../src/lib/protokoll-zeilen');
const { ladeFachgespraechDatenVon, fachgespraechErgebnis, setzeOverride } = require('../src/lib/fachgespraech-daten');
const { berechneFachgespraech } = require('../src/lib/fachgespraech-scoring');
const { bereichPunkte } = require('../src/lib/fachgespraech-protokoll');

let db;
let petra;
let paul;
let terminId;
let laufendeNr = 0;

// Jeder Test bekommt einen eigenen Prüfling.
function neuerPruefling() {
  laufendeNr += 1;
  return db
    .prepare('INSERT INTO pruefling (pruefungstermin_id, name) VALUES (?, ?)')
    .run(terminId, `Prüfling ${laufendeNr}`).lastInsertRowid;
}

// Legt eine Zeile mit Inhalt an; Rückgabe: die Zeile im Stand danach.
function zeileMit(prueflingId, kriterium, felder) {
  let z = speicher.anlegen(db, { prueflingId, kriterium, userId: petra });
  for (const [feld, wert] of Object.entries(felder)) {
    z = speicher.aendereFeld(db, { prueflingId, zeileId: z.id, feld, wert, basis: z.v[feld], userId: petra }).zeile;
  }
  return z;
}

test.before(() => {
  db = getDb();
  const user = db.prepare("INSERT INTO user (name, email, password_hash, role) VALUES (?, ?, 'x', 'pruefer')");
  petra = user.run('Petra', 'petra@example.test').lastInsertRowid;
  paul = user.run('Paul', 'paul@example.test').lastInsertRowid;
  terminId = db.prepare("INSERT INTO pruefungstermin (name, slug) VALUES ('Test', 'test')").run().lastInsertRowid;
});

test.after(() => {
  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// --- Zeilen anlegen ---

test('neue Zeile: leer, am Ende des Bereichs, mit eigener ID und Version 1', () => {
  const p = neuerPruefling();
  const a = speicher.anlegen(db, { prueflingId: p, kriterium: 'planung', userId: petra });
  const b = speicher.anlegen(db, { prueflingId: p, kriterium: 'planung', userId: paul });
  const c = speicher.anlegen(db, { prueflingId: p, kriterium: 'energie', userId: paul });
  assert.notEqual(a.id, b.id);
  assert.deepEqual([a.position, b.position, c.position], [1, 2, 1]);
  assert.deepEqual(
    { thema: a.thema, begruendung: a.begruendung, skala: a.skala, version: a.version, v: a.v },
    { thema: '', begruendung: '', skala: '', version: 1, v: { thema: 1, begruendung: 1, skala: 1 } }
  );
  assert.equal(b.geaendertVon, paul);
  assert.deepEqual(speicher.ladeFuerPruefling(db, p).planung.map((z) => z.id), [a.id, b.id]);
});

// --- Konfliktregel ---

test('verschiedene Felder derselben Zeile kollidieren nie', () => {
  const p = neuerPruefling();
  const z = speicher.anlegen(db, { prueflingId: p, kriterium: 'planung' });
  // Beide kennen die Zeile im Stand 1 und ändern je ein anderes Feld.
  const a = speicher.aendereFeld(db, { prueflingId: p, zeileId: z.id, feld: 'thema', wert: 'Sichtlinien', basis: 1, userId: petra });
  const b = speicher.aendereFeld(db, { prueflingId: p, zeileId: z.id, feld: 'begruendung', wert: 'gut erklärt', basis: 1, userId: paul });
  const c = speicher.aendereFeld(db, { prueflingId: p, zeileId: z.id, feld: 'skala', wert: 'p', basis: 1, userId: petra });
  assert.equal(a.konflikt, null);
  assert.equal(b.konflikt, null);
  assert.equal(c.konflikt, null);
  const stand = speicher.finde(db, p, z.id);
  assert.deepEqual(
    { thema: stand.thema, begruendung: stand.begruendung, skala: stand.skala },
    { thema: 'Sichtlinien', begruendung: 'gut erklärt', skala: 'p' }
  );
  // Die Zeilenversion zählt jede Änderung, die Feldversion nur die des Feldes.
  assert.equal(stand.version, 4);
  assert.deepEqual(stand.v, { thema: 2, begruendung: 3, skala: 4 });
});

test('verschiedene Zeilen im selben Bereich kollidieren nie', () => {
  const p = neuerPruefling();
  const a = speicher.anlegen(db, { prueflingId: p, kriterium: 'planung' });
  const b = speicher.anlegen(db, { prueflingId: p, kriterium: 'planung' });
  const ra = speicher.aendereFeld(db, { prueflingId: p, zeileId: a.id, feld: 'thema', wert: 'von Petra', basis: 1, userId: petra });
  const rb = speicher.aendereFeld(db, { prueflingId: p, zeileId: b.id, feld: 'thema', wert: 'von Paul', basis: 1, userId: paul });
  assert.equal(ra.konflikt, null);
  assert.equal(rb.konflikt, null);
  assert.deepEqual(speicher.ladeFuerPruefling(db, p).planung.map((z) => z.thema), ['von Petra', 'von Paul']);
});

test('dasselbe Feld: der letzte Schreibvorgang gewinnt, der überschriebene Wert wird gemeldet', () => {
  const p = neuerPruefling();
  const z = speicher.anlegen(db, { prueflingId: p, kriterium: 'planung' });
  const a = speicher.aendereFeld(db, { prueflingId: p, zeileId: z.id, feld: 'thema', wert: 'Text von Petra', basis: 1, userId: petra });
  assert.equal(a.status, 'geaendert');
  assert.equal(a.konflikt, null);
  // Paul kennt noch Version 1 – Petras Text hat er nie gesehen.
  const b = speicher.aendereFeld(db, { prueflingId: p, zeileId: z.id, feld: 'thema', wert: 'Text von Paul', basis: 1, userId: paul });
  assert.equal(b.status, 'geaendert');
  assert.deepEqual(b.konflikt, { feld: 'thema', verlorenerWert: 'Text von Petra', vorherVon: petra });
  assert.equal(speicher.finde(db, p, z.id).thema, 'Text von Paul');
});

test('wer den aktuellen Stand kennt, überschreibt ohne Konflikt', () => {
  const p = neuerPruefling();
  const z = speicher.anlegen(db, { prueflingId: p, kriterium: 'planung' });
  const a = speicher.aendereFeld(db, { prueflingId: p, zeileId: z.id, feld: 'thema', wert: 'erst', basis: 1, userId: petra });
  const b = speicher.aendereFeld(db, {
    prueflingId: p, zeileId: z.id, feld: 'thema', wert: 'dann', basis: a.zeile.v.thema, userId: paul,
  });
  assert.equal(b.konflikt, null);
  // Eine Änderung an einem ANDEREN Feld macht die Basis nicht veraltet.
  speicher.aendereFeld(db, { prueflingId: p, zeileId: z.id, feld: 'skala', wert: 'pp', basis: 1, userId: petra });
  const c = speicher.aendereFeld(db, {
    prueflingId: p, zeileId: z.id, feld: 'thema', wert: 'zuletzt', basis: b.zeile.v.thema, userId: paul,
  });
  assert.equal(c.konflikt, null);
});

test('derselbe Wert noch einmal: nichts ändert sich (wiederholtes Senden ist gefahrlos)', () => {
  const p = neuerPruefling();
  const z = speicher.anlegen(db, { prueflingId: p, kriterium: 'planung' });
  const a = speicher.aendereFeld(db, { prueflingId: p, zeileId: z.id, feld: 'thema', wert: 'Text', basis: 1, userId: petra });
  const nochmal = speicher.aendereFeld(db, { prueflingId: p, zeileId: z.id, feld: 'thema', wert: 'Text', basis: 1, userId: paul });
  assert.equal(nochmal.status, 'unveraendert');
  assert.equal(nochmal.konflikt, null);
  assert.equal(nochmal.zeile.version, a.zeile.version);
  assert.equal(nochmal.zeile.geaendertVon, petra);
});

test('Zeilen anderer Prüflinge und gelöschte Zeilen sind nicht änderbar', () => {
  const p = neuerPruefling();
  const fremd = neuerPruefling();
  const z = speicher.anlegen(db, { prueflingId: p, kriterium: 'planung' });
  assert.equal(
    speicher.aendereFeld(db, { prueflingId: fremd, zeileId: z.id, feld: 'thema', wert: 'x', basis: 1 }).status,
    'fehlt'
  );
  assert.equal(speicher.finde(db, p, z.id).thema, '');
  speicher.loesche(db, { prueflingId: p, zeileId: z.id, basis: 1 });
  assert.equal(
    speicher.aendereFeld(db, { prueflingId: p, zeileId: z.id, feld: 'thema', wert: 'x', basis: 1 }).status,
    'fehlt'
  );
  assert.throws(() => speicher.aendereFeld(db, { prueflingId: p, zeileId: z.id, feld: 'id', wert: '1', basis: 1 }));
});

// --- Löschen ---

test('Löschen meldet Inhalte, die der Löschende noch nicht kannte', () => {
  const p = neuerPruefling();
  const z = speicher.anlegen(db, { prueflingId: p, kriterium: 'planung' });
  speicher.aendereFeld(db, { prueflingId: p, zeileId: z.id, feld: 'thema', wert: 'bekannt', basis: 1, userId: petra });
  // Petra kennt das Thema (Version 2), nicht aber Pauls Begründung (Version 3).
  speicher.aendereFeld(db, { prueflingId: p, zeileId: z.id, feld: 'begruendung', wert: 'Pauls Notiz', basis: 1, userId: paul });
  const r = speicher.loesche(db, { prueflingId: p, zeileId: z.id, basis: { thema: 2, begruendung: 1, skala: 1 } });
  assert.equal(r.status, 'geloescht');
  assert.deepEqual(r.ungesehen, [{ feld: 'begruendung', wert: 'Pauls Notiz' }]);
  assert.equal(r.zeile.geaendertVon, paul);
  assert.equal(speicher.finde(db, p, z.id), null);
  // Noch einmal löschen: schon weg.
  assert.equal(speicher.loesche(db, { prueflingId: p, zeileId: z.id, basis: 3 }).status, 'fehlt');
});

test('Löschen mit aktuellem Kenntnisstand meldet nichts', () => {
  const p = neuerPruefling();
  const z = zeileMit(p, 'planung', { thema: 'Thema', skala: 'p' });
  const r = speicher.loesche(db, { prueflingId: p, zeileId: z.id, basis: z.v });
  assert.deepEqual(r.ungesehen, []);
});

// --- Reihenfolge ---

test('Reihenfolge: gewünschte Folge gilt, Unbekanntes wird ignoriert, Ungenanntes bleibt dahinter', () => {
  const p = neuerPruefling();
  const [a, b, c] = ['A', 'B', 'C'].map((thema) => zeileMit(p, 'planung', { thema }));
  assert.deepEqual(speicher.ordne(db, { prueflingId: p, kriterium: 'planung', ids: [c.id, a.id, b.id] }), [c.id, a.id, b.id]);
  assert.deepEqual(speicher.ladeFuerPruefling(db, p).planung.map((z) => z.thema), ['C', 'A', 'B']);
  // d wurde von jemand anderem angelegt, während die Liste [b, c, a] unterwegs war.
  const d = zeileMit(p, 'planung', { thema: 'D' });
  const folge = speicher.ordne(db, { prueflingId: p, kriterium: 'planung', ids: [b.id, 99999, c.id, b.id, a.id] });
  assert.deepEqual(folge, [b.id, c.id, a.id, d.id]);
  assert.deepEqual(speicher.ladeFuerPruefling(db, p).planung.map((z) => z.position), [1, 2, 3, 4]);
  // Umsortieren ändert keine Feldversion – es kollidiert mit keiner Texteingabe.
  assert.deepEqual(speicher.finde(db, p, a.id).v, a.v);
});

// --- Eingabeprüfung ---

test('Feldwerte: nur bekannte Felder, Text, gültige Skalenwerte', () => {
  assert.deepEqual(pruefeFeldwert('thema', 'Text'), { ok: true, wert: 'Text' });
  assert.deepEqual(pruefeFeldwert('skala', ''), { ok: true, wert: '' });
  assert.deepEqual(pruefeFeldwert('skala', 'mm'), { ok: true, wert: 'mm' });
  assert.equal(pruefeFeldwert('skala', 'super').ok, false);
  assert.equal(pruefeFeldwert('position', '1').ok, false);
  assert.equal(pruefeFeldwert('thema', 42).ok, false);
  assert.equal(pruefeFeldwert('thema', 'x'.repeat(20001)).ok, false);
});

// --- Punkte-Override ---

test('Override: gleiche Konfliktregel wie für die Felder', () => {
  const p = neuerPruefling();
  const a = setzeOverride(db, { prueflingId: p, kriterium: 'energie', punkte: 80, basis: 0 });
  assert.deepEqual(a, { status: 'geaendert', override: 80, version: 1, konflikt: null });
  // Der zweite kennt Version 0 – der Wert 80 wird überschrieben und gemeldet.
  const b = setzeOverride(db, { prueflingId: p, kriterium: 'energie', punkte: 60, basis: 0 });
  assert.deepEqual(b, { status: 'geaendert', override: 60, version: 2, konflikt: { verlorenerWert: 80 } });
  // Mit aktuellem Stand: kein Konflikt. '' setzt zurück auf den errechneten Wert.
  const c = setzeOverride(db, { prueflingId: p, kriterium: 'energie', punkte: '', basis: 2 });
  assert.deepEqual(c, { status: 'geaendert', override: null, version: 3, konflikt: null });
  // Derselbe Wert noch einmal ändert nichts.
  assert.equal(setzeOverride(db, { prueflingId: p, kriterium: 'energie', punkte: null, basis: 0 }).status, 'unveraendert');
  const daten = ladeFachgespraechDatenVon(db, p);
  assert.equal(daten.override.energie, null);
  assert.equal(daten.overrideVersion.energie, 3);
  assert.equal(daten.overrideVersion.planung, 0);
});

test('Override wird auf 0–100 begrenzt und lässt die Zeilen unberührt', () => {
  const p = neuerPruefling();
  const z = zeileMit(p, 'energie', { thema: 'Verteilung', skala: 'm' });
  assert.equal(setzeOverride(db, { prueflingId: p, kriterium: 'energie', punkte: 250, basis: 0 }).override, 100);
  assert.equal(setzeOverride(db, { prueflingId: p, kriterium: 'energie', punkte: -5, basis: 1 }).override, 0);
  assert.deepEqual(speicher.ladeFuerPruefling(db, p).energie.map((x) => x.id), [z.id]);
  // Umgekehrt lässt eine Zeilenänderung den Override stehen.
  speicher.aendereFeld(db, { prueflingId: p, zeileId: z.id, feld: 'skala', wert: 'pp', basis: z.v.skala });
  assert.equal(ladeFachgespraechDatenVon(db, p).override.energie, 0);
});

// --- Berechnung ---

test('Bereichspunkte: Summe der Skalenwerte × 10 / Anzahl bewerteter Zeilen', () => {
  const z = (skala) => ({ thema: 'T', begruendung: '', skala });
  assert.equal(bereichPunkte([]), 0);
  assert.equal(bereichPunkte([z('pp')]), 100);
  assert.equal(bereichPunkte([z('pp'), z('p')]), 88); // (10 + 7,5) × 10 / 2 = 87,5
  assert.equal(bereichPunkte([z('pp'), z('p'), z('null'), z('m'), z('mm')]), 50);
  assert.equal(bereichPunkte([z('mm')]), 0);
  // Zeilen ohne Skalenwert zählen nicht mit.
  assert.equal(bereichPunkte([z('p'), z(''), z('')]), 75);
});

test('leere und unbewertete Zeilen ändern das Ergebnis nicht', () => {
  const p = neuerPruefling();
  zeileMit(p, 'planung', { thema: 'Technik', skala: 'pp' });
  zeileMit(p, 'planung', { thema: 'Sicherheit', skala: 'null' });
  const vorher = fachgespraechErgebnis(ladeFachgespraechDatenVon(db, p));
  assert.equal(vorher.kriterien.find((k) => k.key === 'planung').punkte, 75);

  // Leere Zeile (gerade angelegt) und Zeile nur mit Stichpunkt.
  speicher.anlegen(db, { prueflingId: p, kriterium: 'planung' });
  zeileMit(p, 'planung', { thema: 'nur notiert' });
  speicher.anlegen(db, { prueflingId: p, kriterium: 'energie' });
  const daten = ladeFachgespraechDatenVon(db, p);
  assert.equal(daten.zeilen.planung.length, 4);
  assert.deepEqual(fachgespraechErgebnis(daten), vorher);
});

test('Gesamt: gewichtete Summe der Bereiche, Override ersetzt die errechneten Punkte', () => {
  const p = neuerPruefling();
  zeileMit(p, 'anforderungen', { thema: 'A', skala: 'pp' }); // 100 × 0,1 = 10
  zeileMit(p, 'planung', { thema: 'B', skala: 'p' }); //  75 × 0,2 = 15
  zeileMit(p, 'energie', { thema: 'C', skala: 'm' }); //  25 × 0,2 =  5
  zeileMit(p, 'ablaeufe', { thema: 'D', skala: 'null' }); //  50 × 0,1 =  5
  zeileMit(p, 'unterlagen', { thema: 'E', skala: 'null' }); //  50 × 0,4 = 20
  let erg = fachgespraechErgebnis(ladeFachgespraechDatenVon(db, p));
  assert.deepEqual(erg.kriterien.map((k) => k.punkte), [100, 75, 25, 50, 50]);
  assert.deepEqual(erg.kriterien.map((k) => k.ergebnis), [10, 15, 5, 5, 20]);
  assert.equal(erg.gesamtpunkte, 55);
  assert.equal(erg.bestanden, true);
  assert.equal(erg.note, 'ausreichend');

  // Override Unterlagen 30: 30 × 0,4 = 12 statt 20 -> 47, nicht bestanden.
  setzeOverride(db, { prueflingId: p, kriterium: 'unterlagen', punkte: 30, basis: 0 });
  erg = fachgespraechErgebnis(ladeFachgespraechDatenVon(db, p));
  const unterlagen = erg.kriterien.find((k) => k.key === 'unterlagen');
  assert.deepEqual(
    { punkte: unterlagen.punkte, errechnet: unterlagen.errechnet, override: unterlagen.override },
    { punkte: 30, errechnet: 50, override: 30 }
  );
  assert.equal(erg.gesamtpunkte, 47);
  assert.equal(erg.bestanden, false);
  assert.equal(erg.note, 'mangelhaft');
});

test('die Berechnung kennt nur Thema, Begründung und Skala – IDs und Versionen sind ihr egal', () => {
  const p = neuerPruefling();
  zeileMit(p, 'planung', { thema: 'Technik', begruendung: 'passt', skala: 'p' });
  zeileMit(p, 'unterlagen', { thema: 'Pläne', skala: 'pp' });
  const daten = ladeFachgespraechDatenVon(db, p);
  const nurKern = Object.fromEntries(
    Object.entries(daten.zeilen).map(([k, liste]) => [
      k,
      liste.map((z) => ({ thema: z.thema, begruendung: z.begruendung, skala: z.skala })),
    ])
  );
  assert.deepEqual(fachgespraechErgebnis(daten), berechneFachgespraech(nurKern, daten.override));
});
