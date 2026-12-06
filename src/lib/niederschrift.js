// src/lib/niederschrift.js
//
// Berechnung für die "Niederschrift der Abschlussprüfung" (IHK-Bogen, §26
// Abs. 1 der Prüfungsordnung), zum Übertragen auf den Papierbogen. Baut aus einer Ergebniszeile
// von ladeTerminErgebnisse() die Zeilen des Bogens auf:
//
//   Punkte × 2 + MEpr = Erg.1 : 3 = Erg.2 × Gewicht = Erg.3   Punkte/Note  B
//
// Ohne MEp gilt Erg.2 = Punkte (Pfeil durch die MEp-Spalten, wie beim Projekt
// auf dem Papierbogen). Gesamt = Summe(Erg.3) : 100. Die Rundungen entsprechen
// der Berechnung im Tool (nachMep, berechneGesamtAlles), damit Bogen und
// Ergebnisübersicht dieselben Zahlen zeigen.

const { BESTEHENSGRENZE } = require('./schriftlich-struktur');

// Reihenfolge und Gewichte wie auf dem IHK-Bogen.
const ZEILEN = [
  { key: 'planung', name: 'Planen der Veranstaltungstechnik', gewicht: 15 },
  { key: 'durchfuehrung', name: 'Planen der Veranstaltungsdurchführung', gewicht: 15 },
  { key: 'energie', name: 'Sicherstellen der Energieversorgung für Veranstaltungstechnik', gewicht: 10 },
  { key: 'wiso', name: 'Wirtschafts- und Sozialkunde', gewicht: 10 },
  { key: 'fachgespraech', name: 'Realisieren eines veranstaltungstechnischen Projekts', gewicht: 50, ohneMep: true },
];

// IHK-Notenschlüssel (100-Punkte-Skala).
const NOTEN = [
  { ab: 92, note: 1, text: 'sehr gut' },
  { ab: 81, note: 2, text: 'gut' },
  { ab: 67, note: 3, text: 'befriedigend' },
  { ab: 50, note: 4, text: 'ausreichend' },
  { ab: 30, note: 5, text: 'mangelhaft' },
  { ab: 0, note: 6, text: 'ungenügend' },
];

function noteVon(punkte) {
  if (punkte === null || punkte === undefined) return null;
  return NOTEN.find((n) => punkte >= n.ab).note;
}

// z: Ergebniszeile aus ladeTerminErgebnisse(). Rückgabe:
//   zeilen: [{ key, name, gewicht, punkte, mep, erg1, erg2, erg3, note,
//              bestanden, ohnePunkte, ohneMep }]
//   summe, gesamt, gesamtNote (null, solange nicht vollständig berechenbar)
//   status: 'bestanden' | 'nicht_bestanden' | 'offen'
function baueNiederschrift(z) {
  let summe = 0;
  let vollstaendig = true;
  const zeilen = ZEILEN.map((def) => {
    const punkte = z.bereiche[def.key];
    const ohnePunkte = def.key !== 'fachgespraech' && z.schriftlichOhnePunkte && punkte !== null;
    const zeile = {
      ...def,
      punkte: ohnePunkte ? null : punkte,
      mep: null,
      erg1: null,
      erg2: null,
      erg3: null,
      note: null,
      bestanden: null,
      ohnePunkte,
    };
    if (ohnePunkte) {
      // Bestanden, Punkte aus einer älteren Prüfung unbekannt.
      zeile.bestanden = true;
      vollstaendig = false;
      return zeile;
    }
    if (punkte === null || punkte === undefined) {
      vollstaendig = false;
      return zeile;
    }
    if (!def.ohneMep && z.mep && z.mep.teilgebiet === def.key) {
      zeile.mep = z.mep.muendlich;
      zeile.erg1 = punkte * 2 + z.mep.muendlich;
      zeile.erg2 = z.mep.bereichNachMep; // = round(erg1 / 3)
    } else {
      zeile.erg2 = punkte;
    }
    zeile.erg3 = zeile.erg2 * def.gewicht;
    zeile.note = noteVon(zeile.erg2);
    zeile.bestanden = zeile.erg2 >= BESTEHENSGRENZE;
    summe += zeile.erg3;
    return zeile;
  });

  const gesamt = vollstaendig ? Math.round(summe / 100) : null;
  return {
    zeilen,
    summe: vollstaendig ? summe : null,
    gesamt,
    gesamtNote: noteVon(gesamt),
    status: z.gesamt.status,
  };
}

module.exports = { baueNiederschrift, noteVon, ZEILEN };
