// src/lib/protokoll-zeilen.js
//
// Speicher für Protokoll-Zeilen (Thema, Begründung, Skalenwert) mit stabiler ID
// und Versionen. Ersetzt die frühere Ablage als JSON-Liste, die bei jedem
// Speichern komplett überschrieben wurde: jetzt betrifft jede Änderung genau
// ein Feld einer Zeile, damit mehrere Prüfer gleichzeitig am selben Bogen
// arbeiten können, ohne sich Eingaben zu überschreiben.
//
// Der Speicher ist über die Tabelle parametrisiert, weil Fachgespräch und MEp
// dieselbe Protokoll-Logik nutzen (erzeugeZeilenSpeicher). Zeilen gehören zu
// einem Prüfling und einem Kriterium (Fachgespräch: die fünf Bereiche; MEp:
// immer 'mep').
//
// Konfliktregel (siehe aendereFeld): Der Client schickt mit jeder Änderung die
// Feldversion, die er kannte (`basis`). Hat sich das Feld seither geändert,
// gewinnt trotzdem der letzte Schreibvorgang – der Aufrufer erfährt aber den
// überschriebenen Wert und kann ihn dem Verlierer melden.
//
// Spiegel: Nach jeder Änderung wird die Zeilenliste des Kriteriums zusätzlich
// als JSON in die alte Spalte geschrieben (`spiegel`). Ein älterer Programmstand
// findet dort immer den aktuellen Stand (Rückfalloption). gleicheAb() nutzt
// denselben Zusammenhang für die Migration: weicht das JSON von den Zeilen ab,
// wurde es von einem älteren Programmstand geschrieben und wird übernommen.

const { FACHGESPRAECH_SKALA_BY_KEY } = require('./fachgespraech-struktur');
const { ladeZeilenListe, serialisiereZeilen, istLeer } = require('./fachgespraech-protokoll');

// Die Felder einer Zeile, die einzeln geändert werden können.
const ZEILEN_FELDER = ['thema', 'begruendung', 'skala'];

// Obergrenze je Textfeld – weit über jedem sinnvollen Protokolltext, schützt
// nur vor versehentlich eingefügten Riesentexten.
const MAX_TEXT = 20000;

// Prüft und normalisiert einen Feldwert. Rückgabe: { ok: true, wert } oder
// { ok: false, fehler }.
function pruefeFeldwert(feld, wert) {
  if (!ZEILEN_FELDER.includes(feld)) return { ok: false, fehler: 'Unbekanntes Feld.' };
  if (typeof wert !== 'string') return { ok: false, fehler: 'Wert muss Text sein.' };
  if (feld === 'skala') {
    if (wert !== '' && !FACHGESPRAECH_SKALA_BY_KEY.has(wert)) {
      return { ok: false, fehler: 'Unbekannter Skalenwert.' };
    }
    return { ok: true, wert };
  }
  if (wert.length > MAX_TEXT) return { ok: false, fehler: 'Text ist zu lang.' };
  return { ok: true, wert };
}

// DB-Zeile -> Zeilenobjekt für Berechnung, Anzeige und Live-Ereignisse.
// thema/begruendung/skala sind die Felder, mit denen bereichPunkte() rechnet;
// `v` enthält die Feldversionen.
function zeileAusRow(r) {
  return {
    id: r.id,
    kriterium: r.kriterium_key,
    position: r.position,
    thema: r.thema,
    begruendung: r.begruendung,
    skala: r.skala,
    version: r.version,
    v: {
      thema: r.thema_version,
      begruendung: r.begruendung_version,
      skala: r.skala_version,
    },
    geaendertVon: r.geaendert_von,
  };
}

// Der fachliche Kern einer Zeile (so stand sie auch im alten JSON).
function kern(z) {
  return { thema: z.thema, begruendung: z.begruendung, skala: z.skala };
}

// Erzeugt einen Zeilen-Speicher für eine Tabelle.
//
// tabelle: Name der Zeilentabelle (fester Bezeichner aus dem Code).
// spiegel(db, prueflingId, kriterium, protokoll):
//   schreibt die Zeilenliste als JSON (oder null) in die alte Spalte.
// alteProtokolle(db):
//   liefert [{ prueflingId, kriterium, protokoll }] aus der alten Spalte – nur
//   für Prüflinge, die es noch gibt.
// vorAbgleich(db):
//   optional; läuft zu Beginn von gleicheAb (z. B. Zeilen entfernen, deren
//   Datensatz ein älterer Programmstand gelöscht hat).
function erzeugeZeilenSpeicher({ tabelle, spiegel, alteProtokolle, vorAbgleich }) {
  // Alle Zeilen eines Kriteriums in Anzeigereihenfolge (rohe DB-Zeilen).
  function rowsVon(db, prueflingId, kriterium) {
    return db
      .prepare(
        `SELECT * FROM ${tabelle}
          WHERE pruefling_id = ? AND kriterium_key = ?
          ORDER BY position, id`
      )
      .all(prueflingId, kriterium);
  }

  // Schreibt den Spiegel eines Kriteriums aus dem, was tatsächlich in der
  // Tabelle steht (nicht aus der Eingabe) – so stimmen beide Ablagen überein.
  function spiegele(db, prueflingId, kriterium) {
    const protokoll = serialisiereZeilen(rowsVon(db, prueflingId, kriterium).map(kern));
    spiegel(db, prueflingId, kriterium, protokoll);
  }

  // Zeilen mehrerer Prüflinge: Map<prueflingId, { [kriterium]: zeile[] }>.
  function ladeFuerPrueflinge(db, prueflingIds) {
    const byPruefling = new Map();
    for (const id of prueflingIds) byPruefling.set(id, {});
    if (!prueflingIds.length) return byPruefling;
    const rows = db
      .prepare(
        `SELECT * FROM ${tabelle}
          WHERE pruefling_id IN (${prueflingIds.map(() => '?').join(',')})
          ORDER BY pruefling_id, kriterium_key, position, id`
      )
      .all(...prueflingIds);
    for (const r of rows) {
      const eintrag = byPruefling.get(r.pruefling_id);
      if (!eintrag) continue;
      (eintrag[r.kriterium_key] ||= []).push(zeileAusRow(r));
    }
    return byPruefling;
  }

  // Zeilen eines Prüflings: { [kriterium]: zeile[] }.
  function ladeFuerPruefling(db, prueflingId) {
    return ladeFuerPrueflinge(db, [prueflingId]).get(prueflingId);
  }

  // Eine Zeile, sofern sie zu diesem Prüfling gehört (sonst undefined).
  function findeRow(db, prueflingId, zeileId) {
    return db
      .prepare(`SELECT * FROM ${tabelle} WHERE id = ? AND pruefling_id = ?`)
      .get(zeileId, prueflingId);
  }

  // Eine Zeile als Zeilenobjekt oder null.
  function finde(db, prueflingId, zeileId) {
    const row = findeRow(db, prueflingId, zeileId);
    return row ? zeileAusRow(row) : null;
  }

  // Legt eine leere Zeile am Ende des Kriteriums an. Rückgabe: die Zeile.
  function anlegen(db, { prueflingId, kriterium, userId = null }) {
    return db.transaction(() => {
      const { max } = db
        .prepare(
          `SELECT COALESCE(MAX(position), 0) AS max FROM ${tabelle}
            WHERE pruefling_id = ? AND kriterium_key = ?`
        )
        .get(prueflingId, kriterium);
      const id = db
        .prepare(
          `INSERT INTO ${tabelle} (pruefling_id, kriterium_key, position, geaendert_von)
           VALUES (?, ?, ?, ?)`
        )
        .run(prueflingId, kriterium, max + 1, userId).lastInsertRowid;
      spiegele(db, prueflingId, kriterium);
      return zeileAusRow(findeRow(db, prueflingId, id));
    })();
  }

  // Ändert genau ein Feld einer Zeile.
  //
  // basis: die Feldversion, die der Aufrufer kannte.
  // Rückgabe:
  //   status:   'geaendert' | 'unveraendert' (Wert stand schon so da) | 'fehlt'
  //   zeile:    Stand nach der Änderung (nicht bei 'fehlt')
  //   konflikt: null oder { feld, verlorenerWert, vorherVon } – das Feld wurde
  //             nach `basis` von jemand anderem geändert; dessen Wert ist jetzt
  //             überschrieben. vorherVon = geaendert_von der Zeile davor.
  function aendereFeld(db, { prueflingId, zeileId, feld, wert, basis, userId = null }) {
    if (!ZEILEN_FELDER.includes(feld)) throw new Error(`Unbekanntes Feld: ${feld}`);
    return db.transaction(() => {
      const row = findeRow(db, prueflingId, zeileId);
      if (!row) return { status: 'fehlt', zeile: null, konflikt: null };
      if (row[feld] === wert) {
        return { status: 'unveraendert', zeile: zeileAusRow(row), konflikt: null };
      }
      const konflikt =
        row[`${feld}_version`] > basis
          ? { feld, verlorenerWert: row[feld], vorherVon: row.geaendert_von }
          : null;
      const version = row.version + 1;
      db.prepare(
        `UPDATE ${tabelle}
            SET ${feld} = ?, ${feld}_version = ?, version = ?,
                geaendert_von = ?, geaendert_am = datetime('now')
          WHERE id = ?`
      ).run(wert, version, version, userId, row.id);
      spiegele(db, prueflingId, row.kriterium_key);
      return { status: 'geaendert', zeile: zeileAusRow(findeRow(db, prueflingId, row.id)), konflikt };
    })();
  }

  // Löscht eine Zeile.
  //
  // basis: die Feldversionen, die der Aufrufer kannte – als Zahl (für alle
  //        Felder) oder { thema, begruendung, skala }.
  // Rückgabe:
  //   status:    'geloescht' | 'fehlt'
  //   zeile:     Stand unmittelbar vor dem Löschen
  //   ungesehen: [{ feld, wert }] – nicht leere Felder, die nach `basis`
  //              geändert wurden; der Löschende kannte ihren Inhalt nicht.
  function loesche(db, { prueflingId, zeileId, basis }) {
    return db.transaction(() => {
      const row = findeRow(db, prueflingId, zeileId);
      if (!row) return { status: 'fehlt', zeile: null, ungesehen: [] };
      const bekannt = (feld) => {
        const b = basis !== null && typeof basis === 'object' ? basis[feld] : basis;
        return Number.isInteger(b) ? b : 0;
      };
      const ungesehen = ZEILEN_FELDER.filter(
        (feld) => row[`${feld}_version`] > bekannt(feld) && row[feld] !== ''
      ).map((feld) => ({ feld, wert: row[feld] }));
      db.prepare(`DELETE FROM ${tabelle} WHERE id = ?`).run(row.id);
      spiegele(db, prueflingId, row.kriterium_key);
      return { status: 'geloescht', zeile: zeileAusRow(row), ungesehen };
    })();
  }

  // Setzt die Reihenfolge eines Kriteriums. `ids` ist die gewünschte Folge;
  // unbekannte IDs werden ignoriert, nicht genannte Zeilen (z. B. gerade von
  // jemand anderem angelegt) bleiben in ihrer bisherigen Folge dahinter.
  // Rückgabe: die endgültige ID-Folge.
  function ordne(db, { prueflingId, kriterium, ids }) {
    return db.transaction(() => {
      const vorhanden = rowsVon(db, prueflingId, kriterium).map((r) => r.id);
      const bekannt = new Set(vorhanden);
      const gewuenscht = [];
      for (const roh of Array.isArray(ids) ? ids : []) {
        const id = Number(roh);
        if (bekannt.has(id) && !gewuenscht.includes(id)) gewuenscht.push(id);
      }
      const folge = [...gewuenscht, ...vorhanden.filter((id) => !gewuenscht.includes(id))];
      const setze = db.prepare(`UPDATE ${tabelle} SET position = ? WHERE id = ?`);
      folge.forEach((id, i) => setze.run(i + 1, id));
      spiegele(db, prueflingId, kriterium);
      return folge;
    })();
  }

  // Ersetzt alle Zeilen eines Kriteriums durch die übergebene Liste (leere
  // Zeilen entfallen). Für die Übernahme aus dem alten JSON; die neuen Zeilen
  // beginnen mit Version 1. Schreibt den Spiegel NICHT (siehe gleicheAb).
  function ersetze(db, { prueflingId, kriterium, zeilen }) {
    db.prepare(`DELETE FROM ${tabelle} WHERE pruefling_id = ? AND kriterium_key = ?`)
      .run(prueflingId, kriterium);
    const fuegeEin = db.prepare(
      `INSERT INTO ${tabelle} (pruefling_id, kriterium_key, position, thema, begruendung, skala)
       VALUES (?, ?, ?, ?, ?, ?)`
    );
    zeilen.forEach((z, i) => fuegeEin.run(prueflingId, kriterium, i + 1, z.thema, z.begruendung, z.skala));
  }

  // Entfernt alle Zeilen eines Prüflings (z. B. beim Löschen einer MEp).
  function loescheAlle(db, prueflingId) {
    db.prepare(`DELETE FROM ${tabelle} WHERE pruefling_id = ?`).run(prueflingId);
  }

  // Die nicht leeren Zeilen eines Kriteriums als Kern-Liste – so, wie sie im
  // Spiegel stehen.
  function kernListe(db, prueflingId, kriterium) {
    return rowsVon(db, prueflingId, kriterium).map(kern).filter((z) => !istLeer(z));
  }

  // Gleicht die Zeilentabelle mit der alten JSON-Spalte ab. Läuft bei jedem
  // Start und ist idempotent.
  //
  // Solange nur dieser Programmstand schreibt, stimmen JSON und Zeilen überein
  // (Spiegel) – dann passiert nichts. Weichen sie ab, wurde das JSON von einem
  // älteren Programmstand geschrieben: beim ersten Start nach der Umstellung
  // (noch keine Zeilen) oder nach einem zwischenzeitlichen Zurückrollen. In
  // beiden Fällen ist das JSON der maßgebliche Stand und wird übernommen.
  //
  // Die alte Spalte selbst bleibt dabei unverändert. Einzige Ausnahme: Lässt
  // sich ein Text nicht verlustfrei ablegen (z. B. halbe Emoji-Zeichen), wird
  // das JSON an die Tabelle angeglichen, damit der Abgleich zur Ruhe kommt.
  //
  // Rückgabe: Liste der übernommenen Kriterien [{ prueflingId, kriterium,
  // vorher, nachher }] (Anzahl nicht leerer Zeilen).
  function gleicheAb(db) {
    return db.transaction(() => {
      if (vorAbgleich) vorAbgleich(db);
      const uebernommen = [];
      for (const alt of alteProtokolle(db)) {
        const soll = ladeZeilenListe(alt.protokoll);
        const ist = kernListe(db, alt.prueflingId, alt.kriterium);
        if (JSON.stringify(soll) === JSON.stringify(ist)) continue;
        ersetze(db, { prueflingId: alt.prueflingId, kriterium: alt.kriterium, zeilen: soll });
        const danach = kernListe(db, alt.prueflingId, alt.kriterium);
        if (JSON.stringify(soll) !== JSON.stringify(danach)) {
          spiegele(db, alt.prueflingId, alt.kriterium);
        }
        uebernommen.push({
          prueflingId: alt.prueflingId,
          kriterium: alt.kriterium,
          vorher: ist.length,
          nachher: danach.length,
        });
      }
      return uebernommen;
    })();
  }

  // Abweichungen zwischen Zeilentabelle und Spiegel, ohne etwas zu ändern.
  // Leere Liste = beide Ablagen stimmen überein. Für Tests und zur Kontrolle.
  function abweichungen(db) {
    const liste = [];
    for (const alt of alteProtokolle(db)) {
      const soll = ladeZeilenListe(alt.protokoll);
      const ist = kernListe(db, alt.prueflingId, alt.kriterium);
      if (JSON.stringify(soll) !== JSON.stringify(ist)) {
        liste.push({ prueflingId: alt.prueflingId, kriterium: alt.kriterium });
      }
    }
    return liste;
  }

  return {
    tabelle,
    ladeFuerPrueflinge,
    ladeFuerPruefling,
    finde,
    anlegen,
    aendereFeld,
    loesche,
    ordne,
    ersetze,
    loescheAlle,
    spiegele,
    gleicheAb,
    abweichungen,
  };
}

// --- Fachgespräch: Zeilen in fachgespraech_zeile, Spiegel in
//     fachgespraech_bewertung.protokoll ---

const fachgespraechZeilen = erzeugeZeilenSpeicher({
  tabelle: 'fachgespraech_zeile',
  spiegel(db, prueflingId, kriterium, protokoll) {
    const vorhanden = db
      .prepare('SELECT 1 FROM fachgespraech_bewertung WHERE pruefling_id = ? AND kriterium_key = ?')
      .get(prueflingId, kriterium);
    // Ohne Inhalt keinen Bewertungs-Datensatz anlegen: eine leere neue Zeile
    // allein zählt noch nicht als Eingabe.
    if (!vorhanden && protokoll === null) return;
    db.prepare(
      `INSERT INTO fachgespraech_bewertung (pruefling_id, kriterium_key, protokoll)
       VALUES (?, ?, ?)
       ON CONFLICT(pruefling_id, kriterium_key)
       DO UPDATE SET protokoll = excluded.protokoll`
    ).run(prueflingId, kriterium, protokoll);
  },
  alteProtokolle(db) {
    return db
      .prepare(
        `SELECT b.pruefling_id AS prueflingId, b.kriterium_key AS kriterium, b.protokoll
           FROM fachgespraech_bewertung b
           JOIN pruefling p ON p.id = b.pruefling_id
          ORDER BY b.pruefling_id, b.kriterium_key`
      )
      .all();
  },
});

// --- MEp: Zeilen in mep_zeile (eine Liste je Prüfling, Kriterium 'mep'),
//     Spiegel in mep_bewertung.protokoll ---

// Das eine Kriterium der MEp-Zeilen.
const MEP_KRITERIUM = 'mep';

const mepZeilen = erzeugeZeilenSpeicher({
  tabelle: 'mep_zeile',
  // Der Datensatz in mep_bewertung trägt den gewählten Bereich und entsteht
  // vor der ersten Zeile (siehe mep.routes.js) – hier wird er nur fortgeschrieben.
  spiegel(db, prueflingId, kriterium, protokoll) {
    db.prepare('UPDATE mep_bewertung SET protokoll = ? WHERE pruefling_id = ?').run(protokoll, prueflingId);
  },
  alteProtokolle(db) {
    return db
      .prepare(
        `SELECT m.pruefling_id AS prueflingId, '${MEP_KRITERIUM}' AS kriterium, m.protokoll
           FROM mep_bewertung m
           JOIN pruefling p ON p.id = m.pruefling_id
          ORDER BY m.pruefling_id`
      )
      .all();
  },
  // Zeilen ohne MEp-Datensatz: Die MEp wurde von einem älteren Programmstand
  // gelöscht, der die Zeilentabelle nicht kennt. Sie dürfen bei einer später
  // neu angelegten MEp nicht wieder auftauchen.
  vorAbgleich(db) {
    db.prepare('DELETE FROM mep_zeile WHERE pruefling_id NOT IN (SELECT pruefling_id FROM mep_bewertung)').run();
  },
});

module.exports = {
  ZEILEN_FELDER,
  MEP_KRITERIUM,
  pruefeFeldwert,
  erzeugeZeilenSpeicher,
  fachgespraechZeilen,
  mepZeilen,
};
