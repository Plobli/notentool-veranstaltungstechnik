// tests/protokoll-migration.test.js
//
// Migration der Protokolle aus der alten JSON-Spalte in die Zeilentabellen
// (src/lib/protokoll-zeilen.js, gleicheAb – läuft bei jedem Start in src/db.js).
//
// Ausgangspunkt ist eine Datenbank im Stand VOR der Umstellung
// (tests/hilfe/alt-bestand.js) mit gewachsenen Sonderfällen. Die erwarteten
// Werte in tests/fixtures/vor-migration.json hat der unveränderte alte Code
// (Commit b30a432) aus genau dieser Datenbank berechnet. Geprüft wird:
//   - alle Lesestellen (Dashboard, Fortschritt, Niederschrift, Wiederholer-
//     Übernahme, MEp) liefern nach der Migration dieselben Werte,
//   - die alte Spalte bleibt Byte für Byte erhalten (Rückfalloption),
//   - ein zweiter Start ändert nichts (idempotent),
//   - nach einem Zurückrollen auf den alten Programmstand werden dessen
//     Eingaben beim nächsten Start übernommen,
//   - gelöschte Zeilen tauchen nicht wieder auf.
// Das gilt für das Fachgespräch (fachgespraech_zeile) wie für die MEp
// (mep_zeile).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'notentool-migration-'));
const datei = path.join(tmpDir, 'alt.sqlite');
process.env.DB_PATH = datei;

const { baueAltBestand, KRITERIEN } = require('./hilfe/alt-bestand');
const { leseAbzug, alsJson } = require('./hilfe/abzug');
const vergleich = require('./fixtures/vor-migration.json');

const { getDb, closeDb } = require('../src/db');
const { fachgespraechZeilen, mepZeilen, MEP_KRITERIUM } = require('../src/lib/protokoll-zeilen');
const { ladeFachgespraechDatenVon, fachgespraechErgebnis } = require('../src/lib/fachgespraech-daten');
const { ladeTerminErgebnisse } = require('../src/lib/termin-ergebnisse');
const { bereichPunkte } = require('../src/lib/fachgespraech-protokoll');

// Inhalt der alten Spalten, roh (ohne die App).
function leseAlteSpalten(dbDatei) {
  const roh = new Database(dbDatei, { readonly: true });
  const stand = {
    fachgespraech: roh
      .prepare('SELECT pruefling_id, kriterium_key, protokoll, punkte FROM fachgespraech_bewertung ORDER BY pruefling_id, kriterium_key')
      .all(),
    mep: roh
      .prepare('SELECT pruefling_id, teilgebiet, protokoll, ihk_veranlasst FROM mep_bewertung ORDER BY pruefling_id')
      .all(),
  };
  roh.close();
  return stand;
}

function kern(z) {
  return { thema: z.thema, begruendung: z.begruendung, skala: z.skala };
}

// Startet die App-Datenbank neu (wie ein Neustart des Containers).
function neustart() {
  closeDb();
  return getDb();
}

// Die MEp-Zeilen eines Prüflings.
function mepZeilenVon(db, prueflingId) {
  return mepZeilen.ladeFuerPruefling(db, prueflingId)[MEP_KRITERIUM] || [];
}

// Die alte MEp-Spalte eines Prüflings (undefined ohne MEp).
function mepSpalte(db, prueflingId) {
  const row = db.prepare('SELECT protokoll FROM mep_bewertung WHERE pruefling_id = ?').get(prueflingId);
  return row ? row.protokoll : undefined;
}

let ids;
let vorher;

test.before(() => {
  ids = baueAltBestand(datei);
  vorher = leseAlteSpalten(datei);
});

test.after(() => {
  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Testdaten passen zur Vergleichsdatei', () => {
  assert.equal(vergleich.erzeugtMit, 'b30a432');
  assert.deepEqual(alsJson(ids), vergleich.ids);
});

test('alle Lesestellen liefern nach der Migration dieselben Werte wie vorher', () => {
  const db = getDb();
  const nachher = leseAbzug(db);
  // Je Termin und je Prüfling einzeln vergleichen – so zeigt ein Fehler, wo.
  for (const [slug, erwartet] of Object.entries(vergleich.lesestellen.termine)) {
    assert.deepEqual(nachher.termine[slug], erwartet, `Termin ${slug}`);
  }
  for (const [name, erwartet] of Object.entries(vergleich.lesestellen.prueflinge)) {
    assert.deepEqual(nachher.prueflinge[name], erwartet, `Prüfling ${name}`);
  }
  assert.deepEqual(nachher, vergleich.lesestellen);
});

test('Zeilen, Override und Bogen-Ergebnis entsprechen dem alten JSON', () => {
  const db = getDb();
  for (const [name, alt] of Object.entries(vergleich.alt.prueflinge)) {
    const daten = ladeFachgespraechDatenVon(db, ids.prueflinge[name]);
    for (const k of KRITERIEN) {
      assert.deepEqual(daten.zeilen[k].map(kern), alt.protokoll[k], `${name} / ${k}: Zeilen`);
    }
    assert.deepEqual(daten.override, alt.override, `${name}: Override`);
    assert.deepEqual(alsJson(fachgespraechErgebnis(daten)), alt.fachgespraech, `${name}: Ergebnis`);
  }
});

test('MEp: Zeilen und mündliche Punkte entsprechen dem alten JSON', () => {
  const db = getDb();
  let mitMep = 0;
  for (const [name, alt] of Object.entries(vergleich.alt.prueflinge)) {
    const zeilen = mepZeilenVon(db, ids.prueflinge[name]);
    if (!alt.mep) {
      assert.deepEqual(zeilen, [], `${name}: keine MEp, keine Zeilen`);
      continue;
    }
    mitMep += 1;
    assert.deepEqual(zeilen.map(kern), alt.mep.protokoll, `${name}: Zeilen`);
    const muendlich = zeilen.some((z) => z.skala !== '') ? bereichPunkte(zeilen) : null;
    assert.equal(muendlich, alt.mep.muendlich, `${name}: mündliche Punkte`);
    for (const z of zeilen) assert.deepEqual(z.v, { thema: 1, begruendung: 1, skala: 1 });
  }
  // Die Testdaten enthalten bewertete, unbewertete und leere MEp.
  assert.ok(mitMep >= 3);
  assert.deepEqual(mepZeilen.abweichungen(db), []);
});

test('migrierte Zeilen sind fortlaufend nummeriert und beginnen mit Version 1', () => {
  const db = getDb();
  const zeilen = fachgespraechZeilen.ladeFuerPruefling(db, ids.prueflinge.Anna);
  assert.deepEqual(zeilen.planung.map((z) => z.position), [1, 2, 3]);
  for (const z of zeilen.planung) {
    assert.equal(z.version, 1);
    assert.deepEqual(z.v, { thema: 1, begruendung: 1, skala: 1 });
  }
});

test('die alte Spalte bleibt Byte für Byte erhalten', () => {
  getDb();
  assert.deepEqual(leseAlteSpalten(datei), vorher);
});

test('ein zweiter Start übernimmt nichts und lässt die Zeilen unangetastet', () => {
  const zeilenVorher = getDb().prepare('SELECT * FROM fachgespraech_zeile ORDER BY id').all();
  const mepVorher = getDb().prepare('SELECT * FROM mep_zeile ORDER BY id').all();
  assert.ok(zeilenVorher.length > 0);
  assert.ok(mepVorher.length > 0);
  const db = neustart();
  assert.deepEqual(db.prepare('SELECT * FROM fachgespraech_zeile ORDER BY id').all(), zeilenVorher);
  assert.deepEqual(db.prepare('SELECT * FROM mep_zeile ORDER BY id').all(), mepVorher);
  assert.deepEqual(fachgespraechZeilen.gleicheAb(db), []);
  assert.deepEqual(fachgespraechZeilen.abweichungen(db), []);
  assert.deepEqual(mepZeilen.gleicheAb(db), []);
  assert.deepEqual(mepZeilen.abweichungen(db), []);
  assert.deepEqual(leseAlteSpalten(datei), vorher);
});

test('nach jeder Änderung stimmt die alte Spalte mit den Zeilen überein (Spiegel)', () => {
  const db = getDb();
  const gerda = ids.prueflinge.Gerda;
  const neu = fachgespraechZeilen.anlegen(db, { prueflingId: gerda, kriterium: 'energie' });
  // Eine leere Zeile ist noch keine Eingabe: kein Bewertungs-Datensatz.
  assert.equal(
    db.prepare("SELECT COUNT(*) AS n FROM fachgespraech_bewertung WHERE pruefling_id = ? AND kriterium_key = 'energie'").get(gerda).n,
    0
  );
  fachgespraechZeilen.aendereFeld(db, { prueflingId: gerda, zeileId: neu.id, feld: 'thema', wert: 'Verteilung', basis: 1 });
  fachgespraechZeilen.aendereFeld(db, { prueflingId: gerda, zeileId: neu.id, feld: 'skala', wert: 'p', basis: 1 });
  const zweite = fachgespraechZeilen.anlegen(db, { prueflingId: gerda, kriterium: 'energie' });
  fachgespraechZeilen.aendereFeld(db, { prueflingId: gerda, zeileId: zweite.id, feld: 'thema', wert: 'RCD', basis: 1 });
  fachgespraechZeilen.ordne(db, { prueflingId: gerda, kriterium: 'energie', ids: [zweite.id, neu.id] });

  const spalte = db
    .prepare("SELECT protokoll FROM fachgespraech_bewertung WHERE pruefling_id = ? AND kriterium_key = 'energie'")
    .get(gerda).protokoll;
  // Genau die Form, die der alte Programmstand liest.
  assert.deepEqual(JSON.parse(spalte), [
    { thema: 'RCD', begruendung: '', skala: '' },
    { thema: 'Verteilung', begruendung: '', skala: 'p' },
  ]);
  assert.deepEqual(fachgespraechZeilen.abweichungen(db), []);

  // Neustart: nichts zu übernehmen, die IDs bleiben.
  const neuDb = neustart();
  assert.deepEqual(fachgespraechZeilen.gleicheAb(neuDb), []);
  assert.deepEqual(
    fachgespraechZeilen.ladeFuerPruefling(neuDb, gerda).energie.map((z) => z.id),
    [zweite.id, neu.id]
  );
});

test('gelöschte Zeilen tauchen nach einem Neustart nicht wieder auf', () => {
  let db = getDb();
  const anna = ids.prueflinge.Anna;
  const [erste, zweite] = fachgespraechZeilen.ladeFuerPruefling(db, anna).anforderungen;
  fachgespraechZeilen.loesche(db, { prueflingId: anna, zeileId: erste.id, basis: erste.v });
  db = neustart();
  assert.deepEqual(fachgespraechZeilen.ladeFuerPruefling(db, anna).anforderungen.map((z) => z.id), [zweite.id]);

  // Auch die letzte Zeile eines Bereichs: Spalte wird leer, nichts kommt zurück.
  fachgespraechZeilen.loesche(db, { prueflingId: anna, zeileId: zweite.id, basis: zweite.v });
  assert.equal(
    db.prepare("SELECT protokoll FROM fachgespraech_bewertung WHERE pruefling_id = ? AND kriterium_key = 'anforderungen'").get(anna).protokoll,
    null
  );
  db = neustart();
  assert.equal(fachgespraechZeilen.ladeFuerPruefling(db, anna).anforderungen, undefined);
});

test('nach einem Zurückrollen werden Eingaben des alten Programmstands übernommen', () => {
  let db = getDb();
  const clara = ids.prueflinge['Clara (W)'];
  const eva = ids.prueflinge.Eva;
  const planungVorher = fachgespraechZeilen.ladeFuerPruefling(db, clara).planung.map((z) => z.id);

  // Der alte Programmstand schreibt die ganze Liste als JSON in die Spalte und
  // kennt die Zeilentabelle nicht.
  const alteListe = [
    { thema: 'Im alten Stand geändert', begruendung: 'nach Rollback', skala: 'm' },
    { thema: 'Zweite', begruendung: '', skala: 'pp' },
  ];
  db.prepare("UPDATE fachgespraech_bewertung SET protokoll = ? WHERE pruefling_id = ? AND kriterium_key = 'energie'")
    .run(JSON.stringify(alteListe), clara);
  db.prepare("INSERT INTO fachgespraech_bewertung (pruefling_id, kriterium_key, protokoll) VALUES (?, 'ablaeufe', ?)")
    .run(eva, JSON.stringify([{ thema: 'Erste Eingabe', begruendung: '', skala: 'p' }]));
  assert.deepEqual(
    fachgespraechZeilen.abweichungen(db).map((a) => `${a.prueflingId}/${a.kriterium}`).sort(),
    [`${clara}/energie`, `${eva}/ablaeufe`].sort()
  );

  db = neustart();
  const nachher = fachgespraechZeilen.ladeFuerPruefling(db, clara);
  assert.deepEqual(nachher.energie.map(kern), alteListe);
  // Bereiche ohne Abweichung behalten ihre Zeilen (und IDs).
  assert.deepEqual(nachher.planung.map((z) => z.id), planungVorher);
  assert.deepEqual(fachgespraechZeilen.ladeFuerPruefling(db, eva).ablaeufe.map(kern), [
    { thema: 'Erste Eingabe', begruendung: '', skala: 'p' },
  ]);
  assert.deepEqual(fachgespraechZeilen.abweichungen(db), []);
  // Die Berechnung folgt dem übernommenen Stand: (2,5 + 10) × 10 / 2 = 63.
  const erg = fachgespraechErgebnis(ladeFachgespraechDatenVon(db, clara));
  assert.equal(erg.kriterien.find((k) => k.key === 'energie').punkte, 63);
});

test('Text, der sich nicht verlustfrei ablegen lässt, bringt den Abgleich nicht in eine Schleife', () => {
  let db = getDb();
  const zoe = ids.prueflinge.Zoe;
  // Halbes Emoji-Zeichen (einzelnes Surrogat): als JSON gültig, in SQLite nicht
  // unverändert speicherbar.
  const json = '[{"thema":"halb \\ud83d","begruendung":"","skala":"p"}]';
  db.prepare("INSERT INTO fachgespraech_bewertung (pruefling_id, kriterium_key, protokoll) VALUES (?, 'planung', ?)")
    .run(zoe, json);
  db = neustart();
  const zeilen = fachgespraechZeilen.ladeFuerPruefling(db, zoe).planung;
  assert.equal(zeilen.length, 1);
  assert.equal(zeilen[0].skala, 'p');
  assert.ok(zeilen[0].thema.startsWith('halb '));
  const id = zeilen[0].id;
  db = neustart();
  assert.deepEqual(fachgespraechZeilen.gleicheAb(db), []);
  assert.equal(fachgespraechZeilen.ladeFuerPruefling(db, zoe).planung[0].id, id);
});

test('Bewertungen ohne zugehörigen Prüfling werden übersprungen', () => {
  closeDb();
  // Verwaister Datensatz, wie er in einer alten Datenbank liegen kann
  // (Fremdschlüssel-Prüfung war nicht immer aktiv).
  const roh = new Database(datei);
  roh.pragma('foreign_keys = OFF');
  roh.prepare("INSERT INTO fachgespraech_bewertung (pruefling_id, kriterium_key, protokoll) VALUES (9999, 'planung', ?)")
    .run(JSON.stringify([{ thema: 'verwaist', begruendung: '', skala: 'p' }]));
  roh.prepare("INSERT INTO mep_bewertung (pruefling_id, teilgebiet, protokoll) VALUES (9998, 'planung', ?)")
    .run(JSON.stringify([{ thema: 'verwaist', begruendung: '', skala: 'p' }]));
  roh.close();
  const db = getDb();
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM fachgespraech_zeile WHERE pruefling_id = 9999').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mep_zeile WHERE pruefling_id = 9998').get().n, 0);
  // Der verwaiste Datensatz selbst bleibt, wie er ist.
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mep_bewertung WHERE pruefling_id = 9998').get().n, 1);
});

// --- MEp: Spiegel, Löschen und Zurückrollen ---

test('MEp: nach jeder Änderung stimmt die alte Spalte mit den Zeilen überein (Spiegel)', () => {
  let db = getDb();
  const bernd = ids.prueflinge.Bernd;
  const vorherZeilen = mepZeilenVon(db, bernd);
  const neu = mepZeilen.anlegen(db, { prueflingId: bernd, kriterium: MEP_KRITERIUM });
  // Eine leere Zeile ändert die Spalte nicht (leere Zeilen stehen dort nie).
  assert.deepEqual(JSON.parse(mepSpalte(db, bernd)), vorherZeilen.map(kern));
  mepZeilen.aendereFeld(db, { prueflingId: bernd, zeileId: neu.id, feld: 'thema', wert: 'Nachfrage', basis: 1 });
  mepZeilen.aendereFeld(db, { prueflingId: bernd, zeileId: neu.id, feld: 'skala', wert: 'pp', basis: 1 });
  mepZeilen.ordne(db, { prueflingId: bernd, kriterium: MEP_KRITERIUM, ids: [neu.id] });

  const erwartet = [{ thema: 'Nachfrage', begruendung: '', skala: 'pp' }, ...vorherZeilen.map(kern)];
  assert.deepEqual(JSON.parse(mepSpalte(db, bernd)), erwartet);
  assert.deepEqual(mepZeilen.abweichungen(db), []);
  // Teilgebiet und Option bleiben vom Spiegel unberührt.
  const alt = vorher.mep.find((m) => m.pruefling_id === bernd);
  const jetzt = db.prepare('SELECT teilgebiet, ihk_veranlasst FROM mep_bewertung WHERE pruefling_id = ?').get(bernd);
  assert.deepEqual(jetzt, { teilgebiet: alt.teilgebiet, ihk_veranlasst: alt.ihk_veranlasst });

  // Die Auswertung rechnet mit den Zeilen.
  const termin = db.prepare('SELECT pruefungstermin_id AS id FROM pruefling WHERE id = ?').get(bernd).id;
  const eintrag = ladeTerminErgebnisse(db, termin).find((z) => z.pruefling.id === bernd);
  assert.equal(eintrag.mep.muendlich, bereichPunkte(erwartet));

  db = neustart();
  assert.deepEqual(mepZeilen.gleicheAb(db), []);
  assert.equal(mepZeilenVon(db, bernd)[0].id, neu.id);
});

test('MEp: nach einem Zurückrollen werden Eingaben des alten Programmstands übernommen', () => {
  let db = getDb();
  const clara = ids.prueflinge.Clara;
  const bernd = ids.prueflinge.Bernd;
  const berndVorher = mepZeilenVon(db, bernd).map((z) => z.id);
  const alteListe = [{ thema: 'Im alten Stand geändert', begruendung: '', skala: 'mm' }];
  db.prepare('UPDATE mep_bewertung SET protokoll = ? WHERE pruefling_id = ?').run(JSON.stringify(alteListe), clara);
  assert.deepEqual(mepZeilen.abweichungen(db).map((a) => a.prueflingId), [clara]);

  db = neustart();
  assert.deepEqual(mepZeilenVon(db, clara).map(kern), alteListe);
  assert.deepEqual(mepZeilenVon(db, bernd).map((z) => z.id), berndVorher);
  assert.deepEqual(mepZeilen.abweichungen(db), []);
});

test('MEp: vom alten Programmstand gelöscht – die Zeilen verschwinden beim nächsten Start', () => {
  let db = getDb();
  const clara = ids.prueflinge.Clara;
  assert.ok(mepZeilenVon(db, clara).length > 0);
  // Der alte Programmstand löscht nur den Datensatz; die Zeilentabelle kennt er nicht.
  db.prepare('DELETE FROM mep_bewertung WHERE pruefling_id = ?').run(clara);
  db = neustart();
  assert.deepEqual(mepZeilenVon(db, clara), []);
  // Eine später neu angelegte MEp beginnt leer.
  db.prepare("INSERT INTO mep_bewertung (pruefling_id, teilgebiet) VALUES (?, 'planung')").run(clara);
  db = neustart();
  assert.deepEqual(mepZeilenVon(db, clara), []);
});
