// src/lib/fachgespraech-daten.js
//
// Die eine Lesestelle für die gespeicherten Fachgespräch-Daten: Protokoll-
// Zeilen je Kriterium (aus fachgespraech_zeile) und der manuelle Punkte-
// Override je Kriterium (aus fachgespraech_bewertung). Bogen, Übersicht,
// Dashboard, Export, Niederschrift und Wiederholer-Übernahme lesen alle hier –
// so rechnen sie zwangsläufig mit denselben Werten. Dazu das Setzen des
// Overrides mit Versionszähler (die Zeilen schreibt protokoll-zeilen.js).

const { FACHGESPRAECH_KRITERIEN } = require('./fachgespraech-struktur');
const { berechneFachgespraech, normOverride } = require('./fachgespraech-scoring');
const { fachgespraechZeilen } = require('./protokoll-zeilen');

// Daten mehrerer Prüflinge. Rückgabe: Map<prueflingId, {
//   zeilen:          { [kriterium]: zeile[] }   (alle fünf Kriterien, ggf. [])
//   override:        { [kriterium]: zahl|null } (manuell gesetzte Bereichspunkte)
//   overrideVersion: { [kriterium]: zahl }      (Änderungszähler des Overrides)
// }>
function ladeFachgespraechDaten(db, prueflingIds) {
  const zeilenJePruefling = fachgespraechZeilen.ladeFuerPrueflinge(db, prueflingIds);
  const byPruefling = new Map();
  for (const id of prueflingIds) {
    const gespeichert = zeilenJePruefling.get(id) || {};
    const eintrag = { zeilen: {}, override: {}, overrideVersion: {} };
    for (const k of FACHGESPRAECH_KRITERIEN) {
      eintrag.zeilen[k.key] = gespeichert[k.key] || [];
      eintrag.override[k.key] = null;
      eintrag.overrideVersion[k.key] = 0;
    }
    byPruefling.set(id, eintrag);
  }
  if (!prueflingIds.length) return byPruefling;
  const rows = db
    .prepare(
      `SELECT pruefling_id, kriterium_key, punkte, punkte_version FROM fachgespraech_bewertung
       WHERE pruefling_id IN (${prueflingIds.map(() => '?').join(',')})`
    )
    .all(...prueflingIds);
  for (const row of rows) {
    const eintrag = byPruefling.get(row.pruefling_id);
    if (!eintrag || !(row.kriterium_key in eintrag.override)) continue;
    eintrag.override[row.kriterium_key] = normOverride(row.punkte);
    eintrag.overrideVersion[row.kriterium_key] = row.punkte_version;
  }
  return byPruefling;
}

// Daten eines einzelnen Prüflings (gleiche Form wie oben).
function ladeFachgespraechDatenVon(db, prueflingId) {
  return ladeFachgespraechDaten(db, [prueflingId]).get(prueflingId);
}

// Fachgespräch-Ergebnis (Bereichspunkte, Gesamt, Note) aus geladenen Daten.
function fachgespraechErgebnis(daten) {
  return berechneFachgespraech(daten.zeilen, daten.override);
}

// Setzt den manuellen Punkte-Override eines Kriteriums (null/'' = zurück auf
// den errechneten Wert).
//
// basis: die Override-Version, die der Aufrufer kannte.
// Rückgabe:
//   status:   'geaendert' | 'unveraendert'
//   override: geltender Override (zahl|null), version: neuer Zählerstand
//   konflikt: null oder { verlorenerWert } – der Override wurde nach `basis`
//             geändert; der letzte Schreibvorgang gewinnt trotzdem.
function setzeOverride(db, { prueflingId, kriterium, punkte, basis }) {
  return db.transaction(() => {
    const row = db
      .prepare('SELECT punkte, punkte_version FROM fachgespraech_bewertung WHERE pruefling_id = ? AND kriterium_key = ?')
      .get(prueflingId, kriterium);
    const vorher = row ? normOverride(row.punkte) : null;
    const vorherVersion = row ? row.punkte_version : 0;
    const neu = normOverride(punkte);
    if (neu === vorher) {
      return { status: 'unveraendert', override: vorher, version: vorherVersion, konflikt: null };
    }
    const version = vorherVersion + 1;
    db.prepare(
      `INSERT INTO fachgespraech_bewertung (pruefling_id, kriterium_key, punkte, punkte_version)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(pruefling_id, kriterium_key)
       DO UPDATE SET punkte = excluded.punkte, punkte_version = excluded.punkte_version`
    ).run(prueflingId, kriterium, neu, version);
    return {
      status: 'geaendert',
      override: neu,
      version,
      konflikt: vorherVersion > basis ? { verlorenerWert: vorher } : null,
    };
  })();
}

module.exports = {
  ladeFachgespraechDaten,
  ladeFachgespraechDatenVon,
  fachgespraechErgebnis,
  setzeOverride,
};
