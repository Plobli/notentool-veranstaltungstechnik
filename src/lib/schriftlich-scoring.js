// src/lib/schriftlich-scoring.js
//
// Reine Rechenfunktionen für die schriftliche Prüfung. Ohne DB-Abhängigkeit,
// damit sie direkt gegen die Excel-Sollwerte testbar sind.

const {
  TEILGEBIETE,
  TEILGEBIET_BY_KEY,
  KONFIGURIERBARE_TEILGEBIETE,
  BESTEHENSGRENZE,
  UNGENUEGEND_GRENZE,
  uFelder,
} = require('./schriftlich-struktur');
const { berechneGesamtAlles } = require('./gesamt-scoring');

// Fachgespräch-Punkte als Zahl oder null, wenn (noch) kein Wert vorliegt.
function fgWert(fachgespraech) {
  if (fachgespraech === null || fachgespraech === undefined) return null;
  const n = Number(fachgespraech);
  return Number.isFinite(n) ? n : null;
}

// Wert eines Feldes als Zahl; null/undefined -> 0.
function zahl(eintrag) {
  if (!eintrag || eintrag.punkte === null || eintrag.punkte === undefined) return 0;
  const n = Number(eintrag.punkte);
  return Number.isFinite(n) ? n : 0;
}

// Ermittelt für WISO das gestrichene Feld:
// - das explizit markierte Feld, falls vorhanden
// - sonst automatisch das letzte Feld (u6)
function ermittleStreichung(teilgebiet, felderMap) {
  for (const feld of teilgebiet.felder) {
    const e = felderMap.get(feld);
    if (e && e.gestrichen) return feld;
  }
  return teilgebiet.felder[teilgebiet.felder.length - 1];
}

// Ermittelt den Rechenweg (Divisor bzw. Faktor) eines Teilgebiets – exakt so,
// wie berechneTeilgebiet() rechnet. Dient der Anzeige ("Rohpunkte ÷ 1,1") und
// der clientseitigen Live-Berechnung, damit es nur eine Wahrheit gibt.
// Rückgabe: { art: 'wiso', gebundenDivisor, uFaktor }
//         | { art: 'divisor', wert } | { art: 'faktor', wert }
function rechenwegFuer(key, anzahl) {
  const tg = TEILGEBIET_BY_KEY.get(key);
  if (!tg) throw new Error(`Unbekanntes Teilgebiet: ${key}`);
  if (tg.gebunden) {
    return { art: 'wiso', gebundenDivisor: tg.gebundenDivisor, uFaktor: tg.uFaktor };
  }
  const konfigurierbar =
    KONFIGURIERBARE_TEILGEBIETE.includes(key) && Number.isFinite(anzahl) && anzahl >= 1;
  if (konfigurierbar) {
    // Normierung auf 100: divisor = anzahl * 10 / 100.
    return { art: 'divisor', wert: (anzahl * 10) / 100 };
  }
  if (tg.divisor) return { art: 'divisor', wert: tg.divisor };
  return { art: 'faktor', wert: tg.faktor ?? 1 };
}

// Zahl im deutschen Format (Dezimalkomma), auf max. 3 Nachkommastellen.
function zahlDe(n) {
  return String(Math.round(n * 1000) / 1000).replace('.', ',');
}

// Lesbare Formel zum Rechenweg, z. B. "Rohpunkte ÷ 1,1" oder
// "Gebunden ÷ 0,375 + Rohpunkte U × 1,2".
function rechenwegText(rw) {
  if (rw.art === 'wiso') {
    return `Gebunden ÷ ${zahlDe(rw.gebundenDivisor)} + Rohpunkte U × ${zahlDe(rw.uFaktor)}`;
  }
  if (rw.art === 'divisor') return `Rohpunkte ÷ ${zahlDe(rw.wert)}`;
  return `Rohpunkte × ${zahlDe(rw.wert)}`;
}

// Berechnet Summe und Endpunkte eines Teilgebiets.
// felderMap: Map<feldKey, { punkte, gestrichen }>
// anzahl: optionale Fragenanzahl für konfigurierbare Teilgebiete
//         (Planung/Durchführung/Energie). Ohne Angabe gilt die Default-Struktur.
function berechneTeilgebiet(key, felderMap, anzahl) {
  const tg = TEILGEBIET_BY_KEY.get(key);
  if (!tg) throw new Error(`Unbekanntes Teilgebiet: ${key}`);

  const konfigurierbar =
    KONFIGURIERBARE_TEILGEBIETE.includes(key) &&
    Number.isFinite(anzahl) &&
    anzahl >= 1;
  const felder = konfigurierbar ? uFelder(anzahl) : tg.felder;

  let gestrichenesFeld = null;
  if (tg.streichung) {
    gestrichenesFeld = ermittleStreichung({ ...tg, felder }, felderMap);
  }

  let summe = 0;
  for (const feld of felder) {
    if (feld === gestrichenesFeld) continue;
    summe += zahl(felderMap.get(feld));
  }

  const rechenweg = rechenwegFuer(key, konfigurierbar ? anzahl : undefined);
  let punkte;
  let gebundenRoh = null;
  if (rechenweg.art === 'wiso') {
    // WISO: Gebunden-Teil und Unterpunkt-Teil getrennt runden und addieren.
    gebundenRoh = zahl(felderMap.get('gebunden'));
    const gebundenTeilpunkte = Math.round(gebundenRoh / rechenweg.gebundenDivisor);
    const uTeilpunkte = Math.round(summe * rechenweg.uFaktor);
    punkte = gebundenTeilpunkte + uTeilpunkte;
  } else if (rechenweg.art === 'divisor') {
    punkte = Math.round(summe / rechenweg.wert);
  } else {
    punkte = Math.round(summe * rechenweg.wert);
  }

  // summe = Rohpunkte der (nicht gestrichenen) Unterpunkte, ohne Divisor/Faktor.
  return { summe, gebundenRoh, punkte, gestrichenesFeld, rechenweg };
}

// Berechnet alle vier Teilgebiete eines Prüflings und die (informative) Summe.
// punkteProTeilgebiet: { [key]: Map<feld, {punkte,gestrichen}> }
function berechneSchriftlich(punkteProTeilgebiet) {
  const teilgebiete = {};
  let gesamt = 0;
  for (const [key, felderMap] of Object.entries(punkteProTeilgebiet)) {
    const erg = berechneTeilgebiet(key, felderMap || new Map());
    teilgebiete[key] = erg;
    gesamt += erg.punkte;
  }
  return { teilgebiete, gesamt };
}

// Wertet die Bestehensbedingungen für ein konkretes Punkte-Objekt aus –
// entsprechend der offiziellen IHK-Bestehenstabelle (Fachkraft für
// Veranstaltungstechnik) bzw. §20 Abs. 2 VfAusbV:
//   1. Gesamtergebnis >= BESTEHENSGRENZE. Das "Gesamtergebnis" der Verordnung
//      ist das gewichtete Ergebnis über ALLE fünf Prüfungsbereiche, also
//      inklusive Projekt/Fachgespräch (siehe gesamt-scoring.js).
//   2. jedes Sperrfach (Energieversorgung) >= BESTEHENSGRENZE
//   3. kein schriftlicher Bereich "ungenügend" (Note 6, < UNGENUEGEND_GRENZE)
//   4. höchstens EIN schriftlicher Bereich "mangelhaft" (Note 5, 30..49)
// Das Fachgespräch selbst (>= 50) prüft termin-ergebnisse.js separat.
//
// fachgespraech: Punkte des Fachgesprächs (0–100) oder null/undefined, solange
//   es noch nicht vorliegt. Dann lässt sich das Gesamtergebnis noch nicht
//   bilden. Sind die Bedingungen 2–4 erfüllt und liegt das schriftliche Gesamt
//   bereits bei >= 50, gilt der schriftliche Teil als bestanden (mit einem
//   Fachgespräch >= 50 ist dann auch das Gesamtergebnis >= 50). Liegt es
//   darunter, entscheidet erst das Fachgespräch: Status "offen".
//
// Rückgabe: { gewichtet, gesamtAlles, gesamtMassgeblich, bestanden, offen }
//   gewichtet:         gewichtetes schriftliches Gesamt (Anzeige)
//   gesamtAlles:       Gesamt über alle 5 Bereiche, null ohne Fachgespräch
//   gesamtMassgeblich: der für Bedingung 1 verwendete Wert
//   offen:             true, wenn nur noch das (fehlende) Fachgespräch
//                      entscheidet; bestanden ist dann false
function pruefeBestehen(teilgebietePunkte, fachgespraech) {
  let summeGewichtet = 0;
  let summeGewichte = 0;
  let sperrfachErfuellt = true;
  let anzahlSechser = 0; // Bereiche < UNGENUEGEND_GRENZE (Note 6)
  let anzahlFuenfer = 0; // Bereiche UNGENUEGEND_GRENZE..49 (Note 5)

  for (const tg of TEILGEBIETE) {
    const punkte = Number(teilgebietePunkte[tg.key]) || 0;
    const gewicht = tg.gewicht || 0;
    summeGewichtet += punkte * gewicht;
    summeGewichte += gewicht;
    if (tg.sperrfach && punkte < BESTEHENSGRENZE) sperrfachErfuellt = false;
    if (punkte < UNGENUEGEND_GRENZE) anzahlSechser += 1;
    else if (punkte < BESTEHENSGRENZE) anzahlFuenfer += 1;
  }

  const gewichtet = summeGewichte ? Math.round(summeGewichtet / summeGewichte) : 0;
  const fg = fgWert(fachgespraech);
  const gesamtAlles =
    fg === null ? null : berechneGesamtAlles({ ...teilgebietePunkte, fachgespraech: fg });
  const gesamtMassgeblich = gesamtAlles === null ? gewichtet : gesamtAlles;
  const bereicheErfuellt = sperrfachErfuellt && anzahlSechser === 0 && anzahlFuenfer <= 1;
  const bestanden = bereicheErfuellt && gesamtMassgeblich >= BESTEHENSGRENZE;
  const offen = bereicheErfuellt && gesamtAlles === null && gewichtet < BESTEHENSGRENZE;
  return { gewichtet, gesamtAlles, gesamtMassgeblich, bestanden, offen };
}

// Liefert die konkreten Gründe, warum ein Punktebild NICHT besteht – als kurze,
// im Dashboard anzeigbare Texte. Leeres Array = alle Bedingungen erfüllt.
// Spiegelt exakt die Regeln aus pruefeBestehen() wider.
// fachgespraech: wie bei pruefeBestehen() (optional).
function bestehensGruende(teilgebietePunkte, fachgespraech) {
  const { gesamtAlles, gesamtMassgeblich } = pruefeBestehen(teilgebietePunkte, fachgespraech);
  const gruende = [];

  const mangelhaft = []; // Note 5 (30..49), ohne Sperrfach (das wird separat genannt)
  for (const tg of TEILGEBIETE) {
    const punkte = Number(teilgebietePunkte[tg.key]) || 0;
    // Sperrfach hat Vorrang: es wird immer als "Sperrfach unter 50" genannt und
    // nicht zusätzlich als mangelhaft/ungenügend gezählt (ein Grund je Bereich).
    if (tg.sperrfach && punkte < BESTEHENSGRENZE) {
      const wie = punkte < UNGENUEGEND_GRENZE ? 'ungenügend' : 'unter 50';
      gruende.push(`${tg.name} ${wie}`);
      continue;
    }
    if (punkte < UNGENUEGEND_GRENZE) {
      gruende.push(`${tg.name} ungenügend (unter 30)`);
    } else if (punkte < BESTEHENSGRENZE) {
      mangelhaft.push(tg.name);
    }
  }

  // Mehr als ein "mangelhaft" (Note 5) ist nicht ausgleichbar.
  if (mangelhaft.length > 1) {
    gruende.push(`${mangelhaft.length} Bereiche mangelhaft (${mangelhaft.join(', ')})`);
  }
  // Ohne Fachgespräch steht das Gesamtergebnis noch nicht fest – kein Grund.
  if (gesamtAlles !== null && gesamtMassgeblich < BESTEHENSGRENZE) {
    gruende.push(`Gesamtergebnis unter 50 (${gesamtMassgeblich})`);
  }
  return gruende;
}

// Bereichswert nach mündlicher Ergänzungsprüfung (§20 Abs. 3): bisheriges
// (schriftliches) Ergebnis und mündliches Ergebnis im Verhältnis 2:1.
function nachMep(schriftlich, muendlich) {
  return Math.round((2 * schriftlich + muendlich) / 3);
}

// Bestmöglicher Bereichswert (beste mündliche Leistung = 100).
function maxNachMep(schriftlich) {
  return nachMep(schriftlich, 100);
}

// Bestanden oder – ohne Fachgespräch – zumindest noch offen: eine MEP, die
// dorthin führt, kann für das Bestehen den Ausschlag geben.
function nichtGescheitert(teilgebietePunkte, fachgespraech) {
  const r = pruefeBestehen(teilgebietePunkte, fachgespraech);
  return r.bestanden || r.offen;
}

// Kleinste mündliche Punktzahl (0..100), mit der eine MEP im Bereich `key` die
// Gesamtprüfung bestehen lässt (ohne Fachgespräch: nicht mehr scheitern lässt).
// null, wenn selbst 100 nicht reicht.
function noetigeMepPunkte(key, teilgebietePunkte, fachgespraech) {
  const schriftlich = Number(teilgebietePunkte[key]) || 0;
  for (let m = 0; m <= 100; m++) {
    const hyp = { ...teilgebietePunkte, [key]: nachMep(schriftlich, m) };
    if (nichtGescheitert(hyp, fachgespraech)) return m;
  }
  return null;
}

// Kleinste mündliche Punktzahl (0..100), mit der der Bereich selbst nach MEP
// "ausreichend" (>= BESTEHENSGRENZE) wird – unabhängig vom Bestehen der
// Prüfung. null, wenn selbst 100 mündliche Punkte nicht reichen.
function noetigeMepFuerBereich(schriftlich) {
  for (let m = 0; m <= 100; m++) {
    if (nachMep(schriftlich, m) >= BESTEHENSGRENZE) return m;
  }
  return null;
}

// Wählbare Bereiche einer MEP "auf Veranlassung der IHK": Sie kann das Bestehen
// in diesem Termin nicht ändern, hebt aber ggf. einen Bereich auf "ausreichend",
// der dann bei einer Wiederholung angerechnet wird. Wählbar ist deshalb JEDER
// schriftliche Bereich < BESTEHENSGRENZE (das Projekt nie) – ohne die
// Ausschlag-Bedingung aus §20 Abs. 3.
//
// teilgebietePunkte: { [key]: number | null } – null/fehlend = nicht erfasst,
//   solche Bereiche sind nicht wählbar.
// Rückgabe: [{ key, schriftlich, noetigeMuendlich, maxNachMep }]
//   noetigeMuendlich: mündliche Punkte für 50 im Bereich (null = unerreichbar)
//   maxNachMep:       bestmöglicher Bereichswert (mündlich 100)
function mepBereicheIhk(teilgebietePunkte) {
  const liste = [];
  for (const tg of TEILGEBIETE) {
    const roh = teilgebietePunkte[tg.key];
    if (roh === null || roh === undefined || !Number.isFinite(Number(roh))) continue;
    const schriftlich = Number(roh);
    if (schriftlich >= BESTEHENSGRENZE) continue;
    liste.push({
      key: tg.key,
      schriftlich,
      noetigeMuendlich: noetigeMepFuerBereich(schriftlich),
      maxNachMep: maxNachMep(schriftlich),
    });
  }
  return liste;
}

// Berechnet aus den bereits ermittelten Teilgebiet-Punkten das gewichtete
// schriftliche Gesamt (0–100) und die Bestehens-Stati nach der offiziellen
// IHK-Bestehenstabelle bzw. §20 VfAusbV, angewandt auf die schriftlichen
// Bereiche (das Projekt ist hier ausgeklammert).
//
// teilgebietePunkte: { [key]: number }  (Punkte je Teilgebiet, 0–100)
// fachgespraech:     Punkte des Fachgesprächs oder null (noch nicht erfasst)
//
// Bestehensregel siehe pruefeBestehen():
//   Gesamtergebnis (5 Bereiche) >= 50, Sperrfach(Energie) >= 50,
//   kein Bereich < 30, höchstens ein 30..49.
//
// MEP (§20 Abs. 3): Ist die Prüfung nicht bestanden, wird geprüft, ob eine
// mündliche Ergänzungsprüfung in EINEM schriftlichen Bereich (der <
// BESTEHENSGRENZE liegt) den Ausschlag geben KANN – d.h. ob die bestmögliche
// mündliche Leistung (2:1-Gewichtung) diesen Bereich so anhebt, dass alle
// Bedingungen erfüllt wären.
//
// Rückgabe:
//   gewichtet:  gewichtetes schriftliches Gesamt 0–100 (Math.round)
//   gesamtAlles: Gesamtergebnis über alle 5 Bereiche (null ohne Fachgespräch)
//   bestanden:  true, wenn alle Bedingungen erfüllt sind
//   offen:      true, wenn nur noch das fehlende Fachgespräch entscheidet
//   mepMoeglich: true, wenn nicht bestanden, aber eine MEP das Bestehen
//                erreichen kann
//   mepBereiche: Keys der Bereiche, in denen eine MEP den Ausschlag geben kann
//   mepDetails:  [{ key, noetigeMuendlich }] – nötige mündliche Punkte je Bereich
//   bereiche:   { [key]: { punkte, bestanden, sperrfach, mepMoeglich,
//                          noetigeMuendlich? } }
function berechneSchriftlichGesamt(teilgebietePunkte, fachgespraech) {
  const bereiche = {};
  for (const tg of TEILGEBIETE) {
    const punkte = Number(teilgebietePunkte[tg.key]) || 0;
    bereiche[tg.key] = {
      punkte,
      bestanden: punkte >= BESTEHENSGRENZE,
      sperrfach: Boolean(tg.sperrfach),
      mepMoeglich: false,
    };
  }

  const { gewichtet, gesamtAlles, bestanden, offen } = pruefeBestehen(teilgebietePunkte, fachgespraech);

  let mepMoeglich = false;
  const mepBereiche = [];
  const mepDetails = []; // { key, noetigeMuendlich } je möglichem MEP-Bereich
  if (!bestanden && !offen) {
    // Für jeden schriftlichen Bereich < 50 prüfen, ob eine bestmögliche MEP in
    // GENAU diesem Bereich (alle anderen unverändert) zum Bestehen führt.
    for (const tg of TEILGEBIETE) {
      const punkte = Number(teilgebietePunkte[tg.key]) || 0;
      if (punkte >= BESTEHENSGRENZE) continue;
      const hypothetisch = { ...teilgebietePunkte, [tg.key]: maxNachMep(punkte) };
      if (nichtGescheitert(hypothetisch, fachgespraech)) {
        const noetigeMuendlich = noetigeMepPunkte(tg.key, teilgebietePunkte, fachgespraech);
        mepMoeglich = true;
        mepBereiche.push(tg.key);
        mepDetails.push({ key: tg.key, noetigeMuendlich });
        bereiche[tg.key].mepMoeglich = true;
        bereiche[tg.key].noetigeMuendlich = noetigeMuendlich;
      }
    }
  }

  return { gewichtet, gesamtAlles, bestanden, offen, mepMoeglich, mepBereiche, mepDetails, bereiche };
}

// Rechnet eine tatsächlich durchgeführte mündliche Ergänzungsprüfung (MEP) ein.
//
// teilgebietePunkte: { [key]: number } – die schriftlichen Bereichspunkte.
// mepTeilgebiet:     Key des ergänzten Bereichs (oder null/undefined = keine MEP).
// mepPunkte:         mündliche Punkte 0–100 (oder null = noch nicht bewertet).
// fachgespraech:     Punkte des Fachgesprächs oder null (für das Gesamtergebnis).
//
// Der ergänzte Bereich wird nach §20 Abs. 3 im Verhältnis 2:1 (schriftlich :
// mündlich) neu gewichtet; anschließend werden Gesamtwert und Bestehen mit
// diesem angehobenen Wert bestimmt. Ist keine (gültige) MEP vorhanden, ist das
// Ergebnis identisch zum reinen schriftlichen Stand.
//
// Rückgabe:
//   teilgebiet:      der ergänzte Bereich (null, wenn keiner)
//   schriftlich:     bisheriger Bereichswert (vor MEP)
//   muendlich:       eingesetzter mündlicher Wert (null, wenn keine Bewertung)
//   bereichNachMep:  neuer Bereichswert (2:1) bzw. der schriftliche, wenn keine MEP
//   punkteNachMep:   { [key]: number } mit ersetztem Bereichswert
//   gewichtet:       gewichtetes schriftliches Gesamt nach MEP
//   gesamtAlles:     Gesamtergebnis (5 Bereiche) nach MEP, null ohne Fachgespräch
//   bestanden:       Bestehen nach MEP
//   offen:           nach MEP entscheidet nur noch das fehlende Fachgespräch
//   wirksam:         true, wenn eine MEP mit bewerteten Punkten eingerechnet wurde
function berechneMep(teilgebietePunkte, mepTeilgebiet, mepPunkte, fachgespraech) {
  const gueltigerBereich =
    mepTeilgebiet && TEILGEBIET_BY_KEY.has(mepTeilgebiet);
  const schriftlich = gueltigerBereich
    ? Number(teilgebietePunkte[mepTeilgebiet]) || 0
    : null;
  const muendlich =
    mepPunkte === null || mepPunkte === undefined || !Number.isFinite(Number(mepPunkte))
      ? null
      : Number(mepPunkte);
  const wirksam = Boolean(gueltigerBereich) && muendlich !== null;

  const bereichNachMep = wirksam ? nachMep(schriftlich, muendlich) : schriftlich;
  const punkteNachMep = { ...teilgebietePunkte };
  if (wirksam) punkteNachMep[mepTeilgebiet] = bereichNachMep;

  const { gewichtet, gesamtAlles, bestanden, offen } = pruefeBestehen(punkteNachMep, fachgespraech);

  return {
    teilgebiet: gueltigerBereich ? mepTeilgebiet : null,
    schriftlich,
    muendlich,
    bereichNachMep,
    punkteNachMep,
    gewichtet,
    gesamtAlles,
    bestanden,
    offen,
    wirksam,
  };
}

// Status einer eingerechneten MEP als Text + CSS-Klasse – eine Quelle für
// Server-Views und die Live-Antwort des MEP-Bogens.
//
// mep: { wirksam?, teilgebiet, bereichNachMep, bestanden, offen, ihkVeranlasst }
//   (Ergebnis von berechneMep() bzw. der MEP-Block aus termin-ergebnisse.js;
//   fehlt `wirksam`, gilt die MEP als eingerechnet.)
//
// Reguläre MEP:        "bestanden" | "nicht bestanden" | "offen – Fachgespräch fehlt"
// IHK-veranlasste MEP: zusätzlich der Bereich, um den es eigentlich geht, z. B.
//   "Planung bestanden (MEp) · Prüfung nicht bestanden"
// Rückgabe: { text, klasse, bereichBestanden }
//   klasse: 'bestanden' | 'durchgefallen' | 'offen' | '' (nicht eingerechnet)
function mepStatus(mep) {
  if (!mep || mep.wirksam === false) return { text: '–', klasse: '', bereichBestanden: null };
  const bereichBestanden = mep.bereichNachMep >= BESTEHENSGRENZE;
  const pruefung = mep.bestanden
    ? 'bestanden'
    : mep.offen ? 'offen – Fachgespräch fehlt' : 'nicht bestanden';
  const klasse = mep.bestanden ? 'bestanden' : mep.offen ? 'offen' : 'durchgefallen';
  if (!mep.ihkVeranlasst) return { text: pruefung, klasse, bereichBestanden };
  const tg = TEILGEBIET_BY_KEY.get(mep.teilgebiet);
  const name = tg ? tg.kurz || tg.name : mep.teilgebiet;
  const bereich = `${name} ${bereichBestanden ? 'bestanden' : 'nicht bestanden'} (MEp)`;
  return { text: `${bereich} · Prüfung ${pruefung}`, klasse, bereichBestanden };
}

// Baut einen lesbaren Hinweis aus den MEP-Details, z. B.
// "MEP: WISO mind. 69 oder Planung mind. 53 Punkte mündlich".
function mepTextVon(mepDetails) {
  if (!mepDetails || mepDetails.length === 0) return '';
  const teile = mepDetails.map((d) => {
    const tg = TEILGEBIET_BY_KEY.get(d.key);
    const name = tg ? tg.name : d.key;
    return d.noetigeMuendlich !== null
      ? `${name} mind. ${d.noetigeMuendlich}`
      : name;
  });
  return `MEp: ${teile.join(' oder ')} Punkte mündlich`;
}

module.exports = {
  mepTextVon,
  rechenwegFuer,
  rechenwegText,
  zahlDe,
  berechneTeilgebiet,
  berechneSchriftlich,
  berechneSchriftlichGesamt,
  berechneMep,
  nachMep,
  bestehensGruende,
  pruefeBestehen,
  noetigeMepFuerBereich,
  mepBereicheIhk,
  mepStatus,
};
