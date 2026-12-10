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

// IHK-Notenschlüssel mit Zwischennoten (Quelle: Oldenburgische IHK,
// https://www.ihk.de/oldenburg/…/ihk-notenschluessel-5024096).
// Je Eintrag: ab dieser Punktzahl gilt die Note.
const NOTENSCHLUESSEL = [
  [100, '1,0'], [98, '1,1'], [96, '1,2'], [94, '1,3'], [92, '1,4'],
  [91, '1,5'], [90, '1,6'], [89, '1,7'], [88, '1,8'], [87, '1,9'],
  [85, '2,0'], [84, '2,1'], [83, '2,2'], [82, '2,3'], [81, '2,4'],
  [79, '2,5'], [78, '2,6'], [77, '2,7'], [75, '2,8'], [74, '2,9'],
  [72, '3,0'], [71, '3,1'], [70, '3,2'], [68, '3,3'], [67, '3,4'],
  [65, '3,5'], [63, '3,6'], [62, '3,7'], [60, '3,8'], [58, '3,9'],
  [56, '4,0'], [55, '4,1'], [53, '4,2'], [51, '4,3'], [50, '4,4'],
  [48, '4,5'], [46, '4,6'], [44, '4,7'], [42, '4,8'], [40, '4,9'],
  [38, '5,0'], [36, '5,1'], [34, '5,2'], [32, '5,3'], [30, '5,4'],
  [25, '5,5'], [20, '5,6'], [15, '5,7'], [10, '5,8'], [5, '5,9'],
  [0, '6,0'],
];

function noteVon(punkte) {
  if (punkte === null || punkte === undefined) return null;
  const eintrag = NOTENSCHLUESSEL.find(([ab]) => punkte >= ab);
  return eintrag ? eintrag[1] : null;
}

// z: Ergebniszeile aus ladeTerminErgebnisse(). Rückgabe:
//   zeilen: [{ key, name, gewicht, punkte, mep, erg1, erg2, erg3, note,
//              bestanden, ohnePunkte, ohneMep }]
//   summe, gesamt, gesamtNote (null, solange nicht vollständig berechenbar)
//   status: 'bestanden' | 'nicht_bestanden' | 'offen'
//   mepIhkText: Statustext einer MEP auf Veranlassung der IHK (sonst null) –
//     sie steht wie jede MEP in der Zeile ihres Bereichs, ändert das Bestehen
//     aber nicht.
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
    mepIhkText: z.mep && z.mep.ihkVeranlasst ? z.mep.statusText : null,
  };
}

module.exports = { baueNiederschrift, noteVon, NOTENSCHLUESSEL, ZEILEN };
