// src/lib/termin-ergebnisse.js
//
// Stellt je Prüfling eines Termins die Punkte in allen 5 Prüfungsbereichen
// zusammen: 4 schriftliche Teilgebiete (aus schriftlich_punkt) + Fachgespräch
// (aus fachgespraech_bewertung). Liefert außerdem die bestehende schriftliche
// Gesamt-/MEP-/Bestehens-Info und das gewichtete 5-Bereiche-Gesamt.
//
// Ein Bereich ist `null`, wenn dafür KEINE Eingabe existiert (Anzeige "–");
// in die Berechnungen geht er wie bisher als 0 ein.

const {
  TEILGEBIETE,
  DEFAULT_ANZAHL,
  KONFIGURIERBARE_TEILGEBIETE,
  BESTEHENSGRENZE,
} = require('./schriftlich-struktur');
const {
  berechneTeilgebiet,
  berechneSchriftlichGesamt,
  berechneMep,
  mepTextVon,
  bestehensGruende,
  nachMep,
  mepBereicheIhk,
  mepStatus,
} = require('./schriftlich-scoring');
const { berechneFachgespraech, normOverride } = require('./fachgespraech-scoring');
const { ladeZeilenListe, bereichPunkte } = require('./fachgespraech-protokoll');
const { berechneGesamtAlles } = require('./gesamt-scoring');

// Effektive Fragenanzahl je konfigurierbarem Teilgebiet (gespeichert oder Default).
function ladeAnzahlMap(db, terminId) {
  const map = { ...DEFAULT_ANZAHL };
  if (!terminId) return map;
  const rows = db
    .prepare('SELECT teilgebiet, anzahl_fragen FROM schriftlich_config WHERE pruefungstermin_id = ?')
    .all(terminId);
  for (const r of rows) {
    if (KONFIGURIERBARE_TEILGEBIETE.includes(r.teilgebiet)) {
      map[r.teilgebiet] = r.anzahl_fragen;
    }
  }
  return map;
}

// pruefling_id -> teilgebiet -> Map<feld, {punkte, gestrichen}>; plus Merker,
// welche Teilgebiete überhaupt eine Zeile haben (für die "–"-Unterscheidung).
function ladeSchriftlich(db, prueflingIds) {
  const byPruefling = new Map();
  for (const id of prueflingIds) {
    const tg = {};
    const hat = {};
    for (const t of TEILGEBIETE) {
      tg[t.key] = new Map();
      hat[t.key] = false;
    }
    byPruefling.set(id, { tg, hat });
  }
  if (!prueflingIds.length) return byPruefling;
  // Nur der finale Bogen (pruefer_id IS NULL) ist maßgeblich für Dashboard/§20.
  const rows = db
    .prepare(
      `SELECT * FROM schriftlich_punkt
       WHERE pruefling_id IN (${prueflingIds.map(() => '?').join(',')})
         AND pruefer_id IS NULL`
    )
    .all(...prueflingIds);
  for (const row of rows) {
    const eintrag = byPruefling.get(row.pruefling_id);
    if (!eintrag || !eintrag.tg[row.teilgebiet]) continue;
    eintrag.tg[row.teilgebiet].set(row.feld, { punkte: row.punkte, gestrichen: row.gestrichen });
    eintrag.hat[row.teilgebiet] = true;
  }
  return byPruefling;
}

// pruefling_id -> { [kriterium_key]: zeilen[] }, Overrides je Kriterium und ob
// das Fachgespräch durchgeführt ist (Gesamtpunkte > 0).
function ladeFachgespraech(db, prueflingIds) {
  const byPruefling = new Map();
  for (const id of prueflingIds) byPruefling.set(id, { zeilen: {}, override: {}, hat: false });
  if (!prueflingIds.length) return byPruefling;
  const rows = db
    .prepare(
      `SELECT * FROM fachgespraech_bewertung
       WHERE pruefling_id IN (${prueflingIds.map(() => '?').join(',')})`
    )
    .all(...prueflingIds);
  for (const row of rows) {
    const eintrag = byPruefling.get(row.pruefling_id);
    if (!eintrag) continue;
    const zeilen = ladeZeilenListe(row.protokoll);
    eintrag.zeilen[row.kriterium_key] = zeilen;
    const override = normOverride(row.punkte);
    eintrag.override[row.kriterium_key] = override;
  }
  // Ein Fachgespräch gilt erst als durchgeführt ("erfasst"), wenn es mehr als
  // 0 Gesamtpunkte ergibt. 0 Punkte bedeutet: hat noch nicht stattgefunden
  // (z. B. nur vorab notierte Themen). Sonst stünde es als "nicht bestanden" da.
  for (const eintrag of byPruefling.values()) {
    eintrag.hat = berechneFachgespraech(eintrag.zeilen, eintrag.override).gesamtpunkte > 0;
  }
  return byPruefling;
}

// pruefling_id -> { teilgebiet, muendlich, ihkVeranlasst } | null. muendlich =
// aus den Protokoll-Zeilen berechnete mündliche Punkte (0–100), null ohne
// bewertete Zeile. ihkVeranlasst: MEP auf Veranlassung der IHK (schema.sql).
function ladeMep(db, prueflingIds) {
  const byPruefling = new Map();
  for (const id of prueflingIds) byPruefling.set(id, null);
  if (!prueflingIds.length) return byPruefling;
  const rows = db
    .prepare(
      `SELECT * FROM mep_bewertung
       WHERE pruefling_id IN (${prueflingIds.map(() => '?').join(',')})`
    )
    .all(...prueflingIds);
  for (const row of rows) {
    const zeilen = ladeZeilenListe(row.protokoll);
    const bewertet = zeilen.some((z) => z.skala !== '');
    byPruefling.set(row.pruefling_id, {
      teilgebiet: row.teilgebiet,
      muendlich: bewertet ? bereichPunkte(zeilen) : null,
      ihkVeranlasst: Boolean(row.ihk_veranlasst),
    });
  }
  return byPruefling;
}

// Maximale Länge einer Wiederholer-Kette (Schutz vor Zyklen in wiederholt_von).
const MAX_WIEDERHOLER_KETTE = 10;

// Finale schriftliche Bereichspunkte + Fachgespräch eines Prüflings (aus dem
// finalen Bogen bzw. den Fachgespräch-Zeilen). Für Wiederholer, die aus einem
// Vortermin übernommene Teile referenzieren – die EINE Quelle für alles, was
// über die Übernahme entscheidet. Rückgabe:
//   { wiso, planung, durchfuehrung, energie, fachgespraech } – je Wert die
//   maßgeblichen Punkte oder null (keine Eingabe).
//
// Maßgeblich heißt:
//  - Liegt eine bewertete MEP vor, zählt für den ergänzten Bereich der Wert
//    NACH MEP (2:1). So wird ein per MEP auf "ausreichend" gehobener Bereich
//    bei der Wiederholung angerechnet – auch bei einer IHK-veranlassten MEP.
//  - War der Prüfling selbst schon Wiederholer, zählen für Bereiche ohne eigene
//    Eingabe die aus SEINEM Vortermin bestanden übernommenen Werte weiter
//    (Kette), damit sie bei einer zweiten Wiederholung nicht verloren gehen.
function finaleTeilpunkteVon(db, prueflingId, tiefe = 0) {
  const pruefling = db
    .prepare('SELECT pruefungstermin_id, wiederholt_von FROM pruefling WHERE id = ?')
    .get(prueflingId);
  const anzahlMap = ladeAnzahlMap(db, pruefling?.pruefungstermin_id);
  const s = ladeSchriftlich(db, [prueflingId]).get(prueflingId);
  const f = ladeFachgespraech(db, [prueflingId]).get(prueflingId);
  const m = ladeMep(db, [prueflingId]).get(prueflingId);
  const out = {};
  for (const t of TEILGEBIETE) {
    out[t.key] = s.hat[t.key]
      ? berechneTeilgebiet(t.key, s.tg[t.key], anzahlMap[t.key]).punkte
      : null;
  }
  // Bewertete MEP einrechnen (nur für einen Bereich mit eigener Eingabe).
  if (m && m.muendlich !== null && out[m.teilgebiet] !== null && out[m.teilgebiet] !== undefined) {
    out[m.teilgebiet] = nachMep(out[m.teilgebiet], m.muendlich);
  }
  out.fachgespraech = f.hat ? berechneFachgespraech(f.zeilen, f.override).gesamtpunkte : null;

  // Kette: bestandene Teile aus dem eigenen Vortermin weiterreichen.
  if (pruefling && pruefling.wiederholt_von && tiefe < MAX_WIEDERHOLER_KETTE) {
    const vor = finaleTeilpunkteVon(db, pruefling.wiederholt_von, tiefe + 1);
    for (const key of Object.keys(out)) {
      if (out[key] === null && vor[key] !== null && vor[key] >= BESTEHENSGRENZE) {
        out[key] = vor[key];
      }
    }
  }
  return out;
}

// Baut je Prüfling die vollständige Ergebniszeile für das Dashboard.
// Schriftlich ohne bekannte Punkte? Eigenes Flag oder – bei Wiederholern –
// das Flag des Ursprungs-Prüflings, von dem die Bereiche übernommen werden.
function schriftlichOhnePunkte(db, pruefling) {
  if (pruefling.schriftlich_ohne_punkte) return true;
  if (!pruefling.wiederholt_von) return false;
  const vor = db.prepare('SELECT schriftlich_ohne_punkte FROM pruefling WHERE id = ?').get(pruefling.wiederholt_von);
  return Boolean(vor && vor.schriftlich_ohne_punkte);
}

function ladeTerminErgebnisse(db, terminId) {
  const pruefliche = db
    .prepare('SELECT id, name, betrieb, wiederholt_von, schriftlich_ohne_punkte FROM pruefling WHERE pruefungstermin_id = ? ORDER BY name')
    .all(terminId);
  const ids = pruefliche.map((p) => p.id);
  const anzahlMap = ladeAnzahlMap(db, terminId);
  const schriftlich = ladeSchriftlich(db, ids);
  const fachgespraech = ladeFachgespraech(db, ids);
  const mep = ladeMep(db, ids);

  return pruefliche.map((p) => {
    const s = schriftlich.get(p.id);
    const f = fachgespraech.get(p.id);
    const m = mep.get(p.id);

    // Wiederholer: übernommene Teile aus dem Vortermin referenzieren (nicht
    // kopiert). Genutzt, wo im neuen Termin keine eigene Eingabe existiert.
    const uebernommen = p.wiederholt_von ? finaleTeilpunkteVon(db, p.wiederholt_von) : null;

    // Schriftliche Teilgebiete berechnen; fehlende (übernommene) Bereiche eines
    // Wiederholers kommen aus dem Vortermin, damit das §20-Gesamt vollständig ist.
    const punkteJeBereich = {};
    const uebernommeneBereiche = {}; // key -> true, wenn aus Vortermin referenziert
    for (const t of TEILGEBIETE) {
      if (s.hat[t.key]) {
        // Eigene Eingabe im aktuellen Termin (Wiederholung) hat Vorrang.
        punkteJeBereich[t.key] = berechneTeilgebiet(t.key, s.tg[t.key], anzahlMap[t.key]).punkte;
      } else if (uebernommen && uebernommen[t.key] !== null && uebernommen[t.key] >= BESTEHENSGRENZE) {
        // Nur BESTANDENE Bereiche werden aus dem Vortermin übernommen. Nicht
        // bestandene sind zu wiederholen – ihr alter Wert wird NICHT angezeigt.
        punkteJeBereich[t.key] = uebernommen[t.key];
        uebernommeneBereiche[t.key] = true;
      } else {
        punkteJeBereich[t.key] = 0;
      }
    }
    // Fachgespräch berechnen; für Wiederholer ggf. aus dem Vortermin übernehmen.
    const fgErg = berechneFachgespraech(f.zeilen, f.override);
    let fgPunkte = fgErg.gesamtpunkte;
    let fgUebernommen = false;
    // Nur ein im Vortermin BESTANDENES Fachgespräch wird übernommen; ein
    // nicht bestandenes ist zu wiederholen und wird bis dahin nicht angezeigt.
    if (!f.hat && uebernommen && uebernommen.fachgespraech !== null && uebernommen.fachgespraech >= BESTEHENSGRENZE) {
      fgPunkte = uebernommen.fachgespraech;
      fgUebernommen = true;
    }
    const fgErfasst = f.hat || fgUebernommen;
    // Für das Gesamtergebnis (§20: alle 5 Bereiche) zählt das Fachgespräch nur,
    // wenn es erfasst ist; sonst bleibt die Bestehensprüfung vorläufig.
    const fgFuerGesamt = fgErfasst ? fgPunkte : null;

    const gesamtInfo = berechneSchriftlichGesamt(punkteJeBereich, fgFuerGesamt);

    // Bereichswerte: null, wenn keinerlei Eingabe; sonst berechneter Wert.
    const bereiche = {
      wiso: (s.hat.wiso || uebernommeneBereiche.wiso) ? punkteJeBereich.wiso : null,
      planung: (s.hat.planung || uebernommeneBereiche.planung) ? punkteJeBereich.planung : null,
      durchfuehrung: (s.hat.durchfuehrung || uebernommeneBereiche.durchfuehrung) ? punkteJeBereich.durchfuehrung : null,
      energie: (s.hat.energie || uebernommeneBereiche.energie) ? punkteJeBereich.energie : null,
      fachgespraech: (f.hat || fgUebernommen) ? fgPunkte : null,
    };

    // Vollständigkeit: ein Bereich ist erfasst, wenn er eine eigene Eingabe hat
    // ODER (bei Wiederholern) bestanden übernommen wurde. Fehlt ein zu
    // wiederholender Bereich noch, ist das Gesamt unvollständig und wird nicht
    // angezeigt (leer statt mit 0 gerechnet).
    const schriftlichVollstaendig =
      bereiche.wiso !== null && bereiche.planung !== null &&
      bereiche.durchfuehrung !== null && bereiche.energie !== null;
    const allesVollstaendig = schriftlichVollstaendig && bereiche.fachgespraech !== null;

    const gesamtAlles = allesVollstaendig
      ? berechneGesamtAlles({
          wiso: punkteJeBereich.wiso,
          planung: punkteJeBereich.planung,
          durchfuehrung: punkteJeBereich.durchfuehrung,
          energie: punkteJeBereich.energie,
          fachgespraech: fgPunkte,
        })
      : null;

    // Mündliche Ergänzungsprüfung einrechnen (§20 Abs. 3, 2:1). Der schriftliche
    // Stand oben bleibt unangetastet; hier entsteht der Stand NACH MEP.
    const mepInfo = berechneMep(
      punkteJeBereich,
      m && m.teilgebiet,
      m && m.muendlich,
      fgFuerGesamt
    );
    let mepBlock = null;
    if (mepInfo.wirksam) {
      const gesamtAllesNachMep = berechneGesamtAlles({
        ...mepInfo.punkteNachMep,
        fachgespraech: fgPunkte,
      });
      mepBlock = {
        teilgebiet: mepInfo.teilgebiet,
        schriftlich: mepInfo.schriftlich,
        muendlich: mepInfo.muendlich,
        bereichNachMep: mepInfo.bereichNachMep,
        gesamt: mepInfo.gewichtet,
        bestanden: mepInfo.bestanden,
        offen: mepInfo.offen,
        // MEP auf Veranlassung der IHK: ändert das Bestehen nicht, zählt aber
        // für die Anrechnung des Bereichs bei einer Wiederholung.
        ihkVeranlasst: Boolean(m && m.ihkVeranlasst),
        gesamtAlles: gesamtAllesNachMep,
      };
      const status = mepStatus(mepBlock);
      mepBlock.bereichBestanden = status.bereichBestanden;
      mepBlock.statusText = status.text;
      mepBlock.statusKlasse = status.klasse;
    }

    // Gründe fürs Nicht-Bestehen (maßgeblicher Stand: nach MEP, falls wirksam).
    // Nur sinnvoll, wenn überhaupt schriftliche Eingaben existieren.
    const hatSchriftlich = s.hat.wiso || s.hat.planung || s.hat.durchfuehrung || s.hat.energie
      || (uebernommen && Object.keys(uebernommeneBereiche).length > 0);
    const massgeblich = mepInfo.wirksam ? mepInfo.punkteNachMep : punkteJeBereich;
    const gruende = hatSchriftlich ? bestehensGruende(massgeblich, fgFuerGesamt) : [];

    // Gesamt-Bestehen der Abschlussprüfung: schriftlich (nach §20/MEp) bestanden
    // UND Fachgespräch >= 50. Solange ein Pflichtteil noch nicht erfasst ist,
    // gilt der Status als "offen" (nicht voreilig "nicht bestanden").
    const schriftlichBestanden = mepInfo.wirksam ? mepInfo.bestanden : gesamtInfo.bestanden;
    const fgBestanden = fgErfasst && fgPunkte >= BESTEHENSGRENZE;
    let gesamtStatus; // 'bestanden' | 'nicht_bestanden' | 'offen'
    // Solange nicht ALLE schriftlichen Bereiche erfasst sind (z. B. ein noch zu
    // wiederholender Bereich fehlt) oder das Fachgespräch fehlt, ist der Status
    // "offen" – nicht voreilig "nicht bestanden".
    if (!hatSchriftlich || !schriftlichVollstaendig || !fgErfasst) {
      gesamtStatus = 'offen';
    } else if (schriftlichBestanden && fgBestanden) {
      gesamtStatus = 'bestanden';
    } else {
      gesamtStatus = 'nicht_bestanden';
    }
    // Grund fürs Nicht-Bestehen um das Fachgespräch ergänzen.
    const gesamtGruende = [...gruende];
    if (gesamtStatus === 'nicht_bestanden' && fgErfasst && !fgBestanden) {
      gesamtGruende.push(`Fachgespräch unter 50 (${fgPunkte})`);
    }

    return {
      pruefling: p,
      schriftlichOhnePunkte: schriftlichOhnePunkte(db, p),
      bereiche,
      schriftlich: {
        gesamt: schriftlichVollstaendig ? gesamtInfo.gewichtet : null,
        bestanden: gesamtInfo.bestanden,
        offen: gesamtInfo.offen,
        mepMoeglich: gesamtInfo.mepMoeglich,
        mepBereiche: gesamtInfo.mepBereiche,
        mepDetails: gesamtInfo.mepDetails,
        // Bei einer MEP auf Veranlassung der IHK wählbar: jeder erfasste
        // schriftliche Bereich < 50 (siehe mepBereicheIhk()).
        mepIhkBereiche: mepBereicheIhk({
          wiso: bereiche.wiso,
          planung: bereiche.planung,
          durchfuehrung: bereiche.durchfuehrung,
          energie: bereiche.energie,
        }),
        bereiche: gesamtInfo.bereiche,
        gruende,
      },
      // Gesamt-Status der Abschlussprüfung (schriftlich + Fachgespräch).
      gesamt: {
        status: gesamtStatus,
        fachgespraechBestanden: fgBestanden,
        gruende: gesamtGruende,
      },
      mep: mepBlock,
      gesamtAlles,
      // Wiederholer-Info: welche Teile aus dem Vortermin übernommen wurden.
      wiederholer: p.wiederholt_von
        ? {
            von: p.wiederholt_von,
            uebernommeneBereiche: Object.keys(uebernommeneBereiche),
            fachgespraechUebernommen: fgUebernommen,
          }
        : null,
    };
  });
}

// Fortschritts-Kennzahlen eines Termins fürs Dashboard – aggregiert, ohne
// Prüflingsnamen. Rückgabe:
//   anzahl:          Prüflingszahl
//   schriftlichFinal:# finalisierte schriftliche Bögen
//   fachgespraech:   # Prüflinge mit Fachgespräch-Bewertung
//   mep:             # Prüflinge mit erfasster MEp
//   bestanden/nichtBestanden/offen: Status-Aggregat (offen = schriftlich noch
//                    nicht finalisiert)
//   prozent:         Gesamtfortschritt 0–100 (Anteil finalisierter Bögen)
// Fortschritt eines Termins. `prueferId` (optional): persönlicher Stand der
// schriftlichen Einzelkorrektur dieses Prüfers – Anteil der zu bewertenden
// Bereiche (ohne aus dem Vortermin übernommene), die er in seinem eigenen
// Bogen eingetragen hat. Finalisierte Prüflinge zählen als erledigt.
function ladeTerminFortschritt(db, terminId, prueferId = null) {
  const pruefliche = db
    .prepare('SELECT id, schriftlich_finalisiert FROM pruefling WHERE pruefungstermin_id = ?')
    .all(terminId);
  const anzahl = pruefliche.length;
  const zeilen = ladeTerminErgebnisse(db, terminId);
  const ergById = new Map(zeilen.map((z) => [z.pruefling.id, z]));

  let schriftlichFinal = 0, fachgespraech = 0, mepCount = 0;
  let bestanden = 0, nichtBestanden = 0, offen = 0;
  for (const p of pruefliche) {
    const z = ergById.get(p.id);
    if (p.schriftlich_finalisiert) schriftlichFinal += 1;
    // Gesamt-Status der Abschlussprüfung (schriftlich + Fachgespräch).
    const status = z ? z.gesamt.status : 'offen';
    if (status === 'bestanden') bestanden += 1;
    else if (status === 'nicht_bestanden') nichtBestanden += 1;
    else offen += 1;
    if (z && z.bereiche.fachgespraech !== null) fachgespraech += 1;
    if (z && z.mep) mepCount += 1;
  }
  let zuBewerten = 0;
  let eigeneBewertet = 0;
  if (prueferId !== null) {
    const eigeneBereiche = db.prepare(
      `SELECT DISTINCT teilgebiet FROM schriftlich_punkt
        WHERE pruefling_id = ? AND pruefer_id = ? AND punkte IS NOT NULL`
    );
    for (const p of pruefliche) {
      const z = ergById.get(p.id);
      const uebernommen = z && z.wiederholer ? z.wiederholer.uebernommeneBereiche : [];
      const offeneKeys = TEILGEBIETE.map((t) => t.key).filter((k) => !uebernommen.includes(k));
      zuBewerten += offeneKeys.length;
      if (p.schriftlich_finalisiert) {
        eigeneBewertet += offeneKeys.length;
      } else {
        const hat = new Set(eigeneBereiche.all(p.id, prueferId).map((r) => r.teilgebiet));
        eigeneBewertet += offeneKeys.filter((k) => hat.has(k)).length;
      }
    }
  }
  const prozent = zuBewerten ? Math.round((eigeneBewertet / zuBewerten) * 100) : 0;

  return {
    anzahl,
    schriftlichFinal,
    fachgespraech,
    mep: mepCount,
    bestanden,
    nichtBestanden,
    offen,
    prozent,
  };
}

// Einzelbewertungen der Prüfer (schriftlich) eines Termins für die Übersicht.
// Fremde Bögen sind nur sichtbar, wenn der Termin die Einsicht erlaubt oder
// der Prüfling bereits finalisiert ist – sonst nur der eigene Bogen, damit die
// unabhängige Korrektur nicht beeinflusst wird.
// Rückgabe: { zeilen: [{ pruefling, boegen: [{ name, eigener, bereiche,
// gesamt }] }], ausgeblendet: Anzahl verborgener fremder Bögen }.
function ladeEinzelbewertungen(db, termin, eigenerPrueferId) {
  const pruefliche = db
    .prepare('SELECT id, name, schriftlich_finalisiert, wiederholt_von FROM pruefling WHERE pruefungstermin_id = ? ORDER BY name')
    .all(termin.id);
  const anzahlMap = ladeAnzahlMap(db, termin.id);
  const zeilen = [];
  let ausgeblendet = 0;
  const holeZeilen = db.prepare(
    `SELECT sp.pruefer_id, u.name AS pruefer_name, sp.teilgebiet, sp.feld, sp.punkte, sp.gestrichen
       FROM schriftlich_punkt sp JOIN user u ON u.id = sp.pruefer_id
      WHERE sp.pruefling_id = ? AND sp.pruefer_id IS NOT NULL
      ORDER BY u.name`
  );
  for (const p of pruefliche) {
    const fremdeSichtbar = Boolean(termin.einsicht_fremd) || Boolean(p.schriftlich_finalisiert);
    // Wiederholer: im Vortermin bestandene Bereiche fließen mit ihrem
    // Vortermin-Wert ein (wie in der Bewertungsmatrix).
    const uebernommen = {};
    if (p.wiederholt_von) {
      const vor = finaleTeilpunkteVon(db, p.wiederholt_von);
      for (const t of TEILGEBIETE) {
        if (vor[t.key] !== null && vor[t.key] >= BESTEHENSGRENZE) uebernommen[t.key] = vor[t.key];
      }
    }
    const jePruefer = new Map(); // pruefer_id -> { name, tg, hat }
    for (const r of holeZeilen.all(p.id)) {
      if (!jePruefer.has(r.pruefer_id)) {
        const tg = {};
        const hat = {};
        for (const t of TEILGEBIETE) { tg[t.key] = new Map(); hat[t.key] = false; }
        jePruefer.set(r.pruefer_id, { name: r.pruefer_name, tg, hat });
      }
      const e = jePruefer.get(r.pruefer_id);
      if (!e.tg[r.teilgebiet]) continue;
      e.tg[r.teilgebiet].set(r.feld, { punkte: r.punkte, gestrichen: r.gestrichen });
      if (r.punkte !== null) e.hat[r.teilgebiet] = true;
    }
    const boegen = [];
    for (const [prueferId, e] of jePruefer) {
      const eigener = prueferId === eigenerPrueferId;
      if (!eigener && !fremdeSichtbar) { ausgeblendet += 1; continue; }
      const bereiche = {};
      const uebernommeneKeys = [];
      for (const t of TEILGEBIETE) {
        if (uebernommen[t.key] !== undefined) {
          bereiche[t.key] = uebernommen[t.key];
          uebernommeneKeys.push(t.key);
        } else {
          bereiche[t.key] = e.hat[t.key] ? berechneTeilgebiet(t.key, e.tg[t.key], anzahlMap[t.key]).punkte : null;
        }
      }
      if (!TEILGEBIETE.some((t) => e.hat[t.key])) continue;
      // Ergebnis nur, wenn alle zu bewertenden Bereiche eingetragen sind –
      // sonst würden fehlende Bereiche als 0 zählen.
      const vollstaendig = TEILGEBIETE.every((t) => bereiche[t.key] !== null);
      let ergebnis = null;
      if (vollstaendig) {
        const g = berechneSchriftlichGesamt(bereiche);
        ergebnis = {
          gesamt: g.gewichtet,
          bestanden: g.bestanden,
          offen: g.offen,
          mepMoeglich: g.mepMoeglich,
          mepText: mepTextVon(g.mepDetails),
        };
      }
      boegen.push({ name: e.name, eigener, bereiche, uebernommeneKeys, ergebnis });
    }
    if (boegen.length) zeilen.push({ pruefling: p, boegen, finalisiert: Boolean(p.schriftlich_finalisiert) });
  }
  return { zeilen, ausgeblendet };
}

module.exports = {
  schriftlichOhnePunkte,
  ladeEinzelbewertungen,
  ladeAnzahlMap,
  ladeTerminErgebnisse,
  ladeMep,
  ladeTerminFortschritt,
  finaleTeilpunkteVon,
};
