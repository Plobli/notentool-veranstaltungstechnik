// tests/hilfe/abzug.js
//
// Zieht aus einer Datenbank alle Werte ab, die vom Protokoll abhängen – einmal
// über die Lesestellen der App, einmal direkt aus den alten JSON-Spalten. Die
// Migrationstests vergleichen damit den Stand vor und nach der Umstellung auf
// die Zeilentabelle.
//
//   leseAbzug(db)    Werte so, wie Dashboard, Export, Niederschrift,
//                    Wiederholer-Übernahme und MEp sie berechnen.
//   alterLeseweg(db) Der Leseweg des alten Codes: JSON aus
//                    fachgespraech_bewertung.protokoll / mep_bewertung.protokoll
//                    durch die (unveränderten) reinen Rechenfunktionen.
//
// Beide Abzüge sind reine Datenobjekte (JSON-fähig).

const { ladeTerminErgebnisse, ladeTerminFortschritt, finaleTeilpunkteVon, ladeMep } =
  require('../../src/lib/termin-ergebnisse');
const { baueNiederschrift } = require('../../src/lib/niederschrift');
const { berechneFachgespraech, normOverride } = require('../../src/lib/fachgespraech-scoring');
const { ladeZeilenListe, bereichPunkte } = require('../../src/lib/fachgespraech-protokoll');
const { FACHGESPRAECH_KRITERIEN } = require('../../src/lib/fachgespraech-struktur');

// Entfernt undefined und macht aus dem Ergebnis ein reines JSON-Objekt, damit
// deepEqual nicht an undefined-Feldern oder Prototypen hängt.
function alsJson(wert) {
  return JSON.parse(JSON.stringify(wert));
}

function leseAbzug(db) {
  const termine = {};
  const prueflinge = {};
  for (const t of db.prepare('SELECT * FROM pruefungstermin ORDER BY id').all()) {
    const ergebnisse = ladeTerminErgebnisse(db, t.id);
    termine[t.slug] = {
      ergebnisse,
      fortschritt: ladeTerminFortschritt(db, t.id),
      niederschrift: t.art === 'abschluss' ? ergebnisse.map((z) => baueNiederschrift(z)) : null,
    };
  }
  for (const p of db.prepare('SELECT id, name FROM pruefling ORDER BY id').all()) {
    prueflinge[p.name] = {
      finaleTeilpunkte: finaleTeilpunkteVon(db, p.id),
      mep: ladeMep(db, [p.id]).get(p.id),
    };
  }
  return alsJson({ termine, prueflinge });
}

function alterLeseweg(db) {
  const prueflinge = {};
  for (const p of db.prepare('SELECT id, name FROM pruefling ORDER BY id').all()) {
    const zeilen = {};
    const override = {};
    for (const k of FACHGESPRAECH_KRITERIEN) {
      zeilen[k.key] = [];
      override[k.key] = null;
    }
    const rows = db.prepare('SELECT * FROM fachgespraech_bewertung WHERE pruefling_id = ?').all(p.id);
    for (const r of rows) {
      zeilen[r.kriterium_key] = ladeZeilenListe(r.protokoll);
      override[r.kriterium_key] = normOverride(r.punkte);
    }
    const mepZeile = db.prepare('SELECT * FROM mep_bewertung WHERE pruefling_id = ?').get(p.id);
    const mepZeilen = mepZeile ? ladeZeilenListe(mepZeile.protokoll) : null;
    prueflinge[p.name] = {
      // Zeilenlisten je Bereich, wie der alte Bogen sie anzeigte.
      protokoll: zeilen,
      override,
      // Ergebnis des Fachgespräch-Bogens (Bereichspunkte, Gesamt, Note).
      fachgespraech: berechneFachgespraech(zeilen, override),
      mep: mepZeile
        ? {
            teilgebiet: mepZeile.teilgebiet,
            ihkVeranlasst: Boolean(mepZeile.ihk_veranlasst),
            protokoll: mepZeilen,
            muendlich: mepZeilen.some((z) => z.skala !== '') ? bereichPunkte(mepZeilen) : null,
          }
        : null,
    };
  }
  return alsJson({ prueflinge });
}

module.exports = { leseAbzug, alterLeseweg, alsJson };
