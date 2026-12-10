// tests/hilfe/alt-bestand.js
//
// Baut eine Datenbank im Stand VOR der Zeilentabelle (Commit b30a432): Schema
// aus tests/fixtures/schema-vor-zeilen.sql, Protokolle als JSON in
// fachgespraech_bewertung.protokoll bzw. mep_bewertung.protokoll. Dient den
// Migrationstests als "bestehende Daten" – bewusst mit Sonderfällen, wie sie in
// einer gewachsenen Datenbank vorkommen (leere Zeilen, kaputtes JSON, Freitext,
// unbekannte Skalenwerte, Override ohne Zeilen, Wiederholer-Ketten, MEp).
//
// Die Einfüge-Reihenfolge ist fest, damit die IDs in jedem Lauf gleich sind
// (die Vergleichsdatei tests/fixtures/vor-migration.json enthält IDs).

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const ALT_SCHEMA = fs.readFileSync(
  path.join(__dirname, '..', 'fixtures', 'schema-vor-zeilen.sql'),
  'utf8'
);

const KRITERIEN = ['anforderungen', 'planung', 'energie', 'ablaeufe', 'unterlagen'];

// Schriftliche Bögen (finaler Bogen), Punktzahl jeweils im Kommentar.
const WISO_69 = { gebunden: 13, u1: 6, u2: 6, u3: 6, u4: 5, u5: 5 };
const PLANUNG_60 = { u1: 10, u2: 10, u3: 10, u4: 10, u5: 10, u6: 10 };
const PLANUNG_42 = { u1: 10, u2: 10, u3: 10, u4: 10, u5: 2 };
const PLANUNG_30 = { u1: 10, u2: 10, u3: 10 };
const DURCHFUEHRUNG_55 = { u1: 10, u2: 10, u3: 10, u4: 10, u5: 10, u6: 10 };
const ENERGIE_60 = { u1: 10, u2: 10, u3: 10 };
const ENERGIE_40 = { u1: 10, u2: 10 };
const ENERGIE_12 = { u1: 6 };

function zeile(thema, begruendung, skala) {
  return { thema, begruendung, skala };
}

// Legt die Alt-Datenbank unter `datei` an und schließt sie wieder.
// Rückgabe: { termine: { a, b, z }, prueflinge: { name: id } }
function baueAltBestand(datei) {
  const db = new Database(datei);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(ALT_SCHEMA);

  const user = db.prepare("INSERT INTO user (name, email, password_hash, role) VALUES (?, ?, 'x', ?)");
  user.run('Petra Prüferin', 'petra@example.test', 'admin');
  user.run('Paul Prüfer', 'paul@example.test', 'pruefer');

  const termin = db.prepare('INSERT INTO pruefungstermin (name, art, slug, ist_aktiv) VALUES (?, ?, ?, ?)');
  const a = termin.run('Winter 2025', 'abschluss', 'winter-2025', 0).lastInsertRowid;
  const b = termin.run('Sommer 2026', 'abschluss', 'sommer-2026', 1).lastInsertRowid;
  const z = termin.run('Zwischenprüfung 2026', 'zwischen', 'zwischenpruefung-2026', 1).lastInsertRowid;

  const prueflinge = {};
  const insPruefling = db.prepare(
    'INSERT INTO pruefling (pruefungstermin_id, name, betrieb, schriftlich_finalisiert, wiederholt_von) VALUES (?, ?, ?, ?, ?)'
  );
  function pruefling(terminId, name, wiederholtVon = null) {
    const id = insPruefling.run(terminId, name, 'Betrieb ' + name, 1, wiederholtVon).lastInsertRowid;
    prueflinge[name] = id;
    return id;
  }
  const insPunkt = db.prepare(
    'INSERT INTO schriftlich_punkt (pruefling_id, pruefer_id, teilgebiet, feld, punkte) VALUES (?, NULL, ?, ?, ?)'
  );
  function schriftlich(id, boegen) {
    for (const [tg, felder] of Object.entries(boegen)) {
      for (const [feld, punkte] of Object.entries(felder)) insPunkt.run(id, tg, feld, punkte);
    }
  }
  const insFg = db.prepare(
    'INSERT INTO fachgespraech_bewertung (pruefling_id, kriterium_key, protokoll, punkte) VALUES (?, ?, ?, ?)'
  );
  // protokoll: Array (wird zu JSON), String (roh übernommen) oder null.
  function fg(id, kriterium, protokoll, punkte = null) {
    const roh = Array.isArray(protokoll) ? JSON.stringify(protokoll) : protokoll;
    insFg.run(id, kriterium, roh, punkte);
  }
  const insMep = db.prepare(
    'INSERT INTO mep_bewertung (pruefling_id, teilgebiet, protokoll, ihk_veranlasst) VALUES (?, ?, ?, ?)'
  );
  function mep(id, teilgebiet, protokoll, ihk = 0) {
    const roh = Array.isArray(protokoll) ? JSON.stringify(protokoll) : protokoll;
    insMep.run(id, teilgebiet, roh, ihk);
  }

  // --- Termin A (Vortermin) ---

  // Anna: alles bestanden, vollständiges Protokoll in allen fünf Bereichen.
  const anna = pruefling(a, 'Anna');
  schriftlich(anna, { wiso: WISO_69, planung: PLANUNG_60, durchfuehrung: DURCHFUEHRUNG_55, energie: ENERGIE_60 });
  fg(anna, 'anforderungen', [
    zeile('Rider gelesen', 'alle Positionen benannt', 'pp'),
    zeile('Intention des Auftraggebers', 'nur auf Nachfrage', 'null'),
  ]);
  fg(anna, 'planung', [
    zeile('Sichtlinien\nHallradien', 'Zeichnung „maßstäblich“, Höhen fehlen', 'p'),
    zeile('Vorhandene Technik', '', 'pp'),
    zeile('Sicherheit', 'Lastannahmen <unklar> & nicht belegt', 'm'),
  ]);
  fg(anna, 'energie', [
    zeile('Stromversorgung', 'CEE 63 A, Selektivität erklärt', 'pp'),
    zeile('Prüfungen', 'Schleifenimpedanz nicht gemessen', 'mm'),
    // Nur vorab notiertes Thema, noch nicht bewertet: zählt nicht mit.
    zeile('Schutzmaßnahmen', '', ''),
  ]);
  fg(anna, 'ablaeufe', [zeile('Logistik', 'Ladeplan vollständig', 'p')]);
  fg(anna, 'unterlagen', [
    zeile('Pläne', 'vollständig 👍', 'pp'),
    zeile('Dokumentation', "Ablauf 'grob' beschrieben", 'p'),
    zeile('Zusammenfassung', '', 'null'),
    zeile('Zielgruppe', 'nicht erkennbar', 'm'),
  ]);

  // Bernd: Energie (Sperrfach) 40 -> reguläre MEp möglich und durchgeführt.
  // Fachgespräch: Zeilen plus Override in zwei Bereichen.
  const bernd = pruefling(a, 'Bernd');
  schriftlich(bernd, { wiso: WISO_69, planung: PLANUNG_60, durchfuehrung: DURCHFUEHRUNG_55, energie: ENERGIE_40 });
  fg(bernd, 'anforderungen', [zeile('Anforderungen', '', 'p'), zeile('Rider', '', 'p')], 80);
  fg(bernd, 'planung', [zeile('Technikauswahl', 'passend', 'null')]);
  fg(bernd, 'energie', [zeile('Verteilung', 'unvollständig', 'm')], 55);
  fg(bernd, 'ablaeufe', [zeile('Ablauf', '', 'pp')]);
  fg(bernd, 'unterlagen', [zeile('Unterlagen', 'lückenhaft', 'null'), zeile('Pläne', '', 'p')]);
  mep(bernd, 'energie', [
    zeile('Schutzmaßnahmen', 'RCD-Typen sicher', 'pp'),
    zeile('Leitungsberechnung', 'Spannungsfall mit Hilfe', 'p'),
    zeile('Prüffristen', '', 'null'),
    zeile('Vorab notiert', 'noch offen', ''),
  ]);

  // Clara: Planung 42, Energie 12 -> regulär keine MEp; MEp auf Veranlassung
  // der IHK in Planung. Fachgespräch nur über Overrides (keine Zeilen).
  const clara = pruefling(a, 'Clara');
  schriftlich(clara, { wiso: WISO_69, planung: PLANUNG_42, durchfuehrung: DURCHFUEHRUNG_55, energie: ENERGIE_12 });
  for (const k of KRITERIEN) fg(clara, k, null, 50);
  mep(clara, 'planung', [
    zeile('Thema 1', '', 'pp'),
    zeile('Thema 2', '', 'p'),
    zeile('Thema 3', '', 'null'),
    zeile('Thema 4', '', 'null'),
    zeile('Thema 5', '', 'null'),
  ], 1);

  // Dirk: gewachsene Sonderfälle im Protokoll.
  const dirk = pruefling(a, 'Dirk');
  schriftlich(dirk, { wiso: WISO_69, planung: PLANUNG_30, durchfuehrung: DURCHFUEHRUNG_55, energie: ENERGIE_60 });
  fg(dirk, 'anforderungen', '[{"thema":"abgeschnitten","begr'); // kaputtes JSON
  fg(dirk, 'planung', 'Alter Freitext aus einer früheren Version.'); // kein JSON
  fg(dirk, 'energie', '{"thema":"kein Array"}'); // JSON, aber keine Liste
  fg(dirk, 'ablaeufe', [
    zeile('', '', ''), // leere Zeile
    { thema: 'Unbekannte Skala', begruendung: 'x', skala: 'super' }, // Skala wird ''
    { thema: 'Nur Thema' }, // fehlende Felder
    zeile('   ', '', 'pp'), // nur Leerzeichen, aber bewertet
    { thema: 42, begruendung: null, skala: 'p' }, // falsche Typen
  ]);
  fg(dirk, 'unterlagen', '', 70); // leerer String + Override
  // MEp ohne bewertete Zeile (nur Stichpunkte): rechnerisch nicht wirksam.
  mep(dirk, 'planung', [zeile('Stichpunkt', '', ''), zeile('', 'Notiz', '')]);

  // Eva: gar keine Eingaben.
  pruefling(a, 'Eva');

  // Fritz: Fachgespräch mit 0 Punkten (alles "nicht okay") gilt als nicht
  // durchgeführt.
  const fritz = pruefling(a, 'Fritz');
  schriftlich(fritz, { wiso: WISO_69, planung: PLANUNG_60, durchfuehrung: DURCHFUEHRUNG_55, energie: ENERGIE_60 });
  for (const k of KRITERIEN) fg(fritz, k, [zeile('Thema', 'nichts gewusst', 'mm')]);

  // --- Termin B (Wiederholer) ---

  // Bernd wiederholt nichts schriftlich neu ein; alles Bestandene wird aus A
  // übernommen (Energie nach MEp).
  pruefling(b, 'Bernd (W)', bernd);

  // Clara wiederholt Energie und führt das Fachgespräch neu (eigene Zeilen).
  const claraW = pruefling(b, 'Clara (W)', clara);
  schriftlich(claraW, { energie: ENERGIE_60 });
  fg(claraW, 'anforderungen', [zeile('Neu', '', 'pp')]);
  fg(claraW, 'planung', [zeile('Neu', '', 'p'), zeile('Neu 2', '', 'pp')]);
  fg(claraW, 'energie', [zeile('Neu', '', 'null')]);
  fg(claraW, 'ablaeufe', [zeile('Neu', '', 'p')]);
  fg(claraW, 'unterlagen', [zeile('Neu', '', 'pp'), zeile('Neu 2', '', 'm')]);

  // Dirk wiederholt Planung; MEp in Planung ohne gespeichertes Protokoll.
  const dirkW = pruefling(b, 'Dirk (W)', dirk);
  schriftlich(dirkW, { planung: PLANUNG_42 });
  mep(dirkW, 'planung', null);

  // Gerda: neu in B, noch mitten im Fachgespräch (zwei Bereiche).
  const gerda = pruefling(b, 'Gerda');
  schriftlich(gerda, { wiso: WISO_69, planung: PLANUNG_60 });
  fg(gerda, 'anforderungen', [zeile('Start', 'läuft', 'p')]);
  fg(gerda, 'planung', []); // leere Liste gespeichert

  // --- Termin Z (Zwischenprüfung, ohne Bewertungen) ---
  pruefling(z, 'Zoe');

  db.close();
  return { termine: { a, b, z }, prueflinge };
}

module.exports = { baueAltBestand, ALT_SCHEMA, KRITERIEN };
