// tests/mep-live.test.js
//
// Gleichzeitige Bearbeitung des MEp-Bogens über HTTP: zwei angemeldete Prüfer
// (Petra, Paul) mit je einem offenen Ereignis-Strom gegen die echte App und
// eine temporäre SQLite-Datei. Die Zeilen-Routen sind dieselben wie beim
// Fachgespräch (tests/fachgespraech-live.test.js); hier geht es um das, was die
// MEp dazu braucht:
//   - die erste Zeile legt die MEp mit dem gewählten Bereich an,
//   - Zeilen, mündliche Punkte und das Ergebnis nach MEp kommen beim anderen an,
//   - dasselbe Feld: der letzte Schreibvorgang gewinnt, der andere erhält ein
//     Konfliktsignal; Löschen während eines Edits,
//   - Bereichswahl, Option "IHK" und das Löschen der MEp erreichen alle Bögen,
//   - die alte Spalte mep_bewertung.protokoll wird mitgeschrieben.
//
// Zwei Prüflinge als Muster:
//   regulär:  WISO 69, Planung 60, Durchführung 55, Energie 40 – MEp in Energie
//             kann den Ausschlag geben.
//   IHK:      WISO 69, Planung 42, Durchführung 55, Energie 12 – regulär keine
//             MEp; auf Veranlassung der IHK sind Planung und Energie wählbar.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'notentool-mep-live-'));
process.env.DB_PATH = path.join(tmpDir, 'live.sqlite');

const { getDb, closeDb } = require('../src/db');
const { createSession } = require('../src/auth');
const { app } = require('../src/server');
const broker = require('../src/lib/live-broker');
const { mepZeilen, MEP_KRITERIUM } = require('../src/lib/protokoll-zeilen');
const { ladeTerminErgebnisse } = require('../src/lib/termin-ergebnisse');
const { FACHGESPRAECH_KRITERIEN } = require('../src/lib/fachgespraech-struktur');
const { TEILGEBIET_BY_KEY } = require('../src/lib/schriftlich-struktur');
const { oeffneStrom } = require('./hilfe/sse');

const BOEGEN = {
  regulaer: {
    wiso: { gebunden: 13, u1: 6, u2: 6, u3: 6, u4: 5, u5: 5 }, // 69
    planung: { u1: 10, u2: 10, u3: 10, u4: 10, u5: 10, u6: 10 }, // 60
    durchfuehrung: { u1: 10, u2: 10, u3: 10, u4: 10, u5: 10, u6: 10 }, // 55
    energie: { u1: 10, u2: 10 }, // 40
  },
  ihk: {
    wiso: { gebunden: 13, u1: 6, u2: 6, u3: 6, u4: 5, u5: 5 }, // 69
    planung: { u1: 10, u2: 10, u3: 10, u4: 10, u5: 2 }, // 42
    durchfuehrung: { u1: 10, u2: 10, u3: 10, u4: 10, u5: 10, u6: 10 }, // 55
    energie: { u1: 6 }, // 12
  },
};

let server;
let ursprung;
let db;
let terminId;
let petra;
let paul;
let laufendeNr = 0;

// Ein Prüfer mit einem offenen Tab: Sitzungs-Cookie und Client-ID.
function tab(name, wer) {
  laufendeNr += 1;
  return { name, userId: wer.id, cookie: wer.cookie, clientId: `tab-${name.toLowerCase()}-${laufendeNr}` };
}

// Prüfling mit schriftlichen Bögen nach Muster ('regulaer' | 'ihk') und einem
// Fachgespräch von 50 Punkten.
function neuerPruefling(muster) {
  laufendeNr += 1;
  const id = db
    .prepare('INSERT INTO pruefling (pruefungstermin_id, name) VALUES (?, ?)')
    .run(terminId, `Prüfling ${laufendeNr}`).lastInsertRowid;
  const punkt = db.prepare(
    'INSERT INTO schriftlich_punkt (pruefling_id, pruefer_id, teilgebiet, feld, punkte) VALUES (?, NULL, ?, ?, ?)'
  );
  for (const [tg, felder] of Object.entries(BOEGEN[muster])) {
    for (const [feld, punkte] of Object.entries(felder)) punkt.run(id, tg, feld, punkte);
  }
  for (const k of FACHGESPRAECH_KRITERIEN) {
    db.prepare('INSERT INTO fachgespraech_bewertung (pruefling_id, kriterium_key, punkte) VALUES (?, ?, 50)').run(id, k.key);
  }
  return id;
}

function bogenUrl(prueflingId) {
  return `${ursprung}/pruefung/test/mep/${prueflingId}`;
}

// POST als dieser Tab. Rückgabe: { status, daten }.
async function sende(wer, prueflingId, pfad, body) {
  const res = await fetch(`${bogenUrl(prueflingId)}/${pfad}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', cookie: wer.cookie, 'X-Client-Id': wer.clientId },
    body: JSON.stringify(body),
    redirect: 'manual',
  });
  const istJson = (res.headers.get('content-type') || '').includes('application/json');
  return { status: res.status, daten: istJson ? await res.json() : null };
}

// Formular (Option, Löschen) als dieser Tab – der Bogen hängt seine Client-ID
// an die Adresse.
function formular(wer, prueflingId, pfad, body = '') {
  return fetch(`${bogenUrl(prueflingId)}/${pfad}?client=${wer.clientId}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', cookie: wer.cookie },
    body,
    redirect: 'manual',
  });
}

function strom(wer, prueflingId) {
  return oeffneStrom(`${bogenUrl(prueflingId)}/events?client=${wer.clientId}`, { cookie: wer.cookie });
}

// Legt eine Zeile an (mit der Wahl, die der Bogen dabei mitschickt).
async function neueZeile(wer, prueflingId, wahl) {
  const r = await sende(wer, prueflingId, 'zeile', {
    kriterium: MEP_KRITERIUM,
    anlageId: `anlage-${++laufendeNr}`,
    ...wahl,
  });
  assert.equal(r.status, 201);
  return r.daten.zeile;
}

function feld(wer, prueflingId, zeile, name, wert, basis = zeile.v[name]) {
  return sende(wer, prueflingId, `zeile/${zeile.id}/feld`, { feld: name, wert, basis });
}

function mepZeile(prueflingId) {
  return db.prepare('SELECT * FROM mep_bewertung WHERE pruefling_id = ?').get(prueflingId);
}

function zeilen(prueflingId) {
  return mepZeilen.ladeFuerPruefling(db, prueflingId)[MEP_KRITERIUM] || [];
}

// Ein Bogen mit zwei verbundenen Prüfern. Schließt die Ströme am Ende.
async function mitZweiPruefern(muster, fn) {
  const p = neuerPruefling(muster);
  const a = tab('Petra', petra);
  const b = tab('Paul', paul);
  const stromA = await strom(a, p);
  const stromB = await strom(b, p);
  try {
    await stromA.warteAuf('stand');
    await stromB.warteAuf('stand');
    await stromA.warteAuf('praesenz', (d) => d.clients.length === 2);
    await fn({ p, a, b, stromA, stromB });
  } finally {
    await stromA.schliesse();
    await stromB.schliesse();
  }
}

const REGULAER = { teilgebiet: 'energie', ihkVeranlasst: false };

test.before(async () => {
  closeDb();
  db = getDb();
  const user = db.prepare("INSERT INTO user (name, email, password_hash, role) VALUES (?, ?, 'x', 'pruefer')");
  const petraId = user.run('Petra Prüferin', 'petra@example.test').lastInsertRowid;
  const paulId = user.run('Paul Prüfer', 'paul@example.test').lastInsertRowid;
  petra = { id: petraId, cookie: `session_id=${createSession(db, petraId)}` };
  paul = { id: paulId, cookie: `session_id=${createSession(db, paulId)}` };
  terminId = db.prepare("INSERT INTO pruefungstermin (name, slug) VALUES ('Test', 'test')").run().lastInsertRowid;
  await new Promise((fertig) => { server = app.listen(0, fertig); });
  ursprung = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  broker.schliesseAlle();
  await new Promise((fertig) => server.close(fertig));
  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('die Muster-Prüflinge: regulär Energie, auf Veranlassung der IHK Planung und Energie', () => {
  const r = neuerPruefling('regulaer');
  const i = neuerPruefling('ihk');
  const alle = ladeTerminErgebnisse(db, terminId);
  const von = (id) => alle.find((z) => z.pruefling.id === id).schriftlich;
  assert.deepEqual(von(r).mepBereiche, ['energie']);
  assert.deepEqual(von(i).mepBereiche, []);
  assert.deepEqual(von(i).mepIhkBereiche.map((b) => b.key), ['planung', 'energie']);
});

test('Ereignis-Strom: zuerst der Stand – ohne MEp ohne gemeinsamen Bereich', async () => {
  const p = neuerPruefling('regulaer');
  const a = tab('Petra', petra);
  const s = await strom(a, p);
  try {
    assert.equal(s.status, 200);
    assert.match(s.headers.get('content-type'), /^text\/event-stream/);
    const stand = await s.warteAuf('stand');
    assert.deepEqual(stand.zeilen, {});
    assert.equal(stand.ergebnis.vorhanden, false);
    assert.equal(stand.ergebnis.teilgebiet, null);
    assert.equal(stand.ergebnis.auswahl, null);
    assert.equal(stand.ergebnis.statusText, '–');
    assert.ok(stand.ergebnis.stand > 0);
  } finally {
    await s.schliesse();
  }
});

test('die erste Zeile legt die MEp an; Bereich und Ergebnis kommen bei beiden an', async () => {
  await mitZweiPruefern('regulaer', async ({ p, a, b, stromA, stromB }) => {
    const zeile = await neueZeile(a, p, REGULAER);
    assert.deepEqual(
      { teilgebiet: mepZeile(p).teilgebiet, ihk: mepZeile(p).ihk_veranlasst },
      { teilgebiet: 'energie', ihk: 0 }
    );
    const neu = await stromB.warteAuf('zeile-neu');
    assert.equal(neu.zeile.id, zeile.id);
    assert.equal(neu.zeile.kriterium, MEP_KRITERIUM);
    assert.equal(neu.von.name, 'Petra Prüferin');
    for (const s of [stromA, stromB]) {
      const e = await s.warteAuf('ergebnis', (d) => d.vorhanden);
      assert.equal(e.teilgebiet, 'energie');
      assert.equal(e.ihkVeranlasst, false);
      assert.deepEqual(e.auswahl.map((x) => x.key), ['energie']);
      assert.equal(e.schriftlich, 40);
      assert.equal(e.muendlich, null);
      assert.equal(e.wirksam, false);
    }

    // Paul bewertet die Zeile: 100 mündlich -> (2·40 + 100) / 3 = 60, bestanden.
    const r = await feld(b, p, zeile, 'skala', 'pp');
    assert.equal(r.status, 200);
    const e = await stromA.warteAuf('ergebnis', (d) => d.muendlich === 100);
    assert.equal(e.bereichNachMep, 60);
    assert.equal(e.bereichBestanden, true);
    assert.equal(e.bestanden, true);
    assert.equal(e.statusText, 'bestanden');
    assert.equal(e.statusKlasse, 'bestanden');
    assert.equal(e.stand, r.daten.ergebnis.stand);
    // Dashboard und Bogen rechnen mit denselben Zeilen.
    const eintrag = ladeTerminErgebnisse(db, terminId).find((z) => z.pruefling.id === p);
    assert.equal(eintrag.mep.muendlich, 100);
    assert.equal(eintrag.mep.bereichNachMep, 60);
  });
});

test('gleichzeitig verschiedene Zeilen: beide bleiben und zählen', async () => {
  await mitZweiPruefern('regulaer', async ({ p, a, b, stromA, stromB }) => {
    // Beide tippen los, ohne dass schon eine MEp besteht: genau eine entsteht.
    const [za, zb] = await Promise.all([neueZeile(a, p, REGULAER), neueZeile(b, p, REGULAER)]);
    assert.notEqual(za.id, zb.id);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mep_bewertung WHERE pruefling_id = ?').get(p).n, 1);
    await Promise.all([
      feld(a, p, za, 'thema', 'Schutzmaßnahmen'),
      feld(b, p, zb, 'thema', 'Leitungsberechnung'),
    ]);
    await Promise.all([feld(a, p, za, 'skala', 'pp'), feld(b, p, zb, 'skala', 'null')]);

    assert.deepEqual(
      zeilen(p).map((z) => [z.thema, z.skala]).sort(),
      [['Leitungsberechnung', 'null'], ['Schutzmaßnahmen', 'pp']]
    );
    // (10 + 5) × 10 / 2 = 75 mündlich bei beiden.
    for (const s of [stromA, stromB]) {
      const e = await s.warteAuf('ergebnis', (d) => d.muendlich === 75);
      assert.equal(e.bereichNachMep, 52); // (2·40 + 75) / 3 = 51,67
    }
    await stromA.warteAuf('zeile-geaendert', (d) => d.zeile.id === zb.id && d.zeile.thema === 'Leitungsberechnung');
    await stromB.warteAuf('zeile-geaendert', (d) => d.zeile.id === za.id && d.zeile.thema === 'Schutzmaßnahmen');
    await stromA.keins('konflikt');
    await stromB.keins('konflikt');
    // Die alte Spalte führt beide Zeilen mit.
    assert.equal(JSON.parse(mepZeile(p).protokoll).length, 2);
    assert.deepEqual(mepZeilen.abweichungen(db), []);
  });
});

test('dasselbe Feld: der letzte Schreibvorgang gewinnt, der andere bekommt das Konfliktsignal', async () => {
  await mitZweiPruefern('regulaer', async ({ p, a, b, stromA, stromB }) => {
    const zeile = await neueZeile(a, p, REGULAER);
    // Beide kennen Version 1 des Themas und schreiben nacheinander.
    const erster = await feld(a, p, zeile, 'thema', 'Fassung Petra');
    const zweiter = await feld(b, p, zeile, 'thema', 'Fassung Paul');
    assert.equal(erster.daten.konflikt, false);
    assert.equal(zweiter.daten.konflikt, true);
    assert.equal(zeilen(p)[0].thema, 'Fassung Paul');

    const k = await stromA.warteAuf('konflikt');
    assert.equal(k.art, 'feld');
    assert.equal(k.zeileId, zeile.id);
    assert.equal(k.feld, 'thema');
    assert.equal(k.verlorenerWert, 'Fassung Petra');
    assert.equal(k.von.name, 'Paul Prüfer');
    await stromB.keins('konflikt');
  });
});

test('Löschen während eines Edits: die Änderung läuft ins Leere, die MEp bleibt', async () => {
  await mitZweiPruefern('regulaer', async ({ p, a, b, stromA }) => {
    const zeile = await neueZeile(a, p, REGULAER);
    const weg = await sende(b, p, `zeile/${zeile.id}/loeschen`, { basis: zeile.v });
    assert.equal(weg.status, 200);
    assert.equal(weg.daten.geloescht, true);
    await stromA.warteAuf('zeile-geloescht', (d) => d.id === zeile.id);

    const spaet = await feld(a, p, zeile, 'thema', 'noch schnell getippt');
    assert.equal(spaet.status, 410);
    assert.equal(spaet.daten.code, 'zeile-fehlt');
    // Bereichswahl und MEp bleiben bestehen, nur ohne Zeilen.
    assert.equal(mepZeile(p).teilgebiet, 'energie');
    assert.equal(mepZeile(p).protokoll, null);
    assert.deepEqual(zeilen(p), []);
  });
});

test('Bereichswahl: der Wechsel kommt beim anderen an, das Protokoll bleibt', async () => {
  await mitZweiPruefern('ihk', async ({ p, a, b, stromA, stromB }) => {
    const IHK = { teilgebiet: 'planung', ihkVeranlasst: true };
    // Petra wählt Planung – die Wahl legt die MEp an.
    const wahl = await sende(a, p, 'bereich', IHK);
    assert.equal(wahl.status, 200);
    const gewaehlt = await stromB.warteAuf('bereich');
    assert.equal(gewaehlt.teilgebiet, 'planung');
    assert.equal(gewaehlt.name, TEILGEBIET_BY_KEY.get('planung').name);
    assert.equal(gewaehlt.von.name, 'Petra Prüferin');
    const e1 = await stromB.warteAuf('ergebnis', (d) => d.vorhanden);
    assert.equal(e1.teilgebiet, 'planung');
    assert.equal(e1.ihkVeranlasst, true);
    assert.equal(e1.ihkErzwungen, true);
    assert.deepEqual(e1.auswahl.map((x) => x.key), ['planung', 'energie']);

    const zeile = await neueZeile(a, p, IHK);
    await feld(a, p, zeile, 'skala', 'pp');

    // Paul stellt auf Energie um: (2·12 + 100) / 3 = 41.
    const wechsel = await sende(b, p, 'bereich', { teilgebiet: 'energie', ihkVeranlasst: true });
    assert.equal(wechsel.status, 200);
    const umgestellt = await stromA.warteAuf('bereich', (d) => d.teilgebiet === 'energie');
    assert.equal(umgestellt.von.name, 'Paul Prüfer');
    const e2 = await stromA.warteAuf('ergebnis', (d) => d.teilgebiet === 'energie');
    assert.equal(e2.muendlich, 100);
    assert.equal(e2.schriftlich, 12);
    assert.equal(e2.bereichNachMep, 41);
    assert.equal(e2.statusText, 'Energie nicht bestanden (MEp) · Prüfung nicht bestanden');
    assert.deepEqual(zeilen(p).map((z) => z.id), [zeile.id]);

    // Dieselbe Wahl noch einmal ändert nichts und meldet nichts. (Pauls Strom
    // hat seine eigene Umstellung ebenfalls bekommen – erst abholen.)
    await stromB.warteAuf('bereich', (d) => d.teilgebiet === 'energie');
    const nochmal = await sende(a, p, 'bereich', { teilgebiet: 'energie', ihkVeranlasst: true });
    assert.equal(nochmal.status, 200);
    await stromB.keins('bereich');

    // Beide wählen gleichzeitig: die spätere Wahl gilt, und das Ergebnis mit
    // der höchsten Stand-Nummer nennt sie.
    const [ra, rb] = await Promise.all([
      sende(a, p, 'bereich', { teilgebiet: 'planung', ihkVeranlasst: true }),
      sende(b, p, 'bereich', { teilgebiet: 'energie', ihkVeranlasst: true }),
    ]);
    const letztes = [ra, rb].map((r) => r.daten.ergebnis).sort((x, y) => y.stand - x.stand)[0];
    assert.equal(letztes.teilgebiet, mepZeile(p).teilgebiet);

    // Ein unzulässiger Bereich wird abgelehnt.
    const falsch = await sende(a, p, 'bereich', { teilgebiet: 'wiso', ihkVeranlasst: true });
    assert.equal(falsch.status, 400);
  });
});

test('Option "IHK" umstellen: die anderen Bögen bekommen Modus und wählbare Bereiche', async () => {
  await mitZweiPruefern('regulaer', async ({ p, a, b, stromA, stromB }) => {
    await neueZeile(a, p, REGULAER);
    await stromB.warteAuf('ergebnis', (d) => d.vorhanden && d.ihkVeranlasst === false);

    const res = await formular(a, p, 'option', 'ihk_veranlasst=1');
    assert.equal(res.status, 302);
    assert.equal(mepZeile(p).ihk_veranlasst, 1);
    const o = await stromB.warteAuf('option');
    assert.equal(o.ihkVeranlasst, true);
    assert.equal(o.von.name, 'Petra Prüferin');
    // Petras Bogen erkennt die eigene Umstellung an seiner Client-ID.
    assert.equal(o.von.clientId, a.clientId);
    const e = await stromB.warteAuf('ergebnis', (d) => d.ihkVeranlasst === true);
    assert.equal(e.teilgebiet, 'energie');
    // Energie ist auch regulär zulässig: die Option lässt sich wieder abwählen.
    assert.equal(e.ihkErzwungen, false);
    assert.deepEqual(e.auswahl.map((x) => x.key), ['energie']);

    // Derselbe Zustand noch einmal: keine Meldung.
    await formular(a, p, 'option', 'ihk_veranlasst=1');
    await stromB.keins('option');

    await formular(b, p, 'option', '');
    assert.equal(mepZeile(p).ihk_veranlasst, 0);
    const zurueck = await stromA.warteAuf('option', (d) => d.ihkVeranlasst === false);
    assert.equal(zurueck.von.name, 'Paul Prüfer');
  });
});

test('MEp löschen: Zeilen, Bereich und Ergebnis verschwinden auf allen Bögen', async () => {
  await mitZweiPruefern('regulaer', async ({ p, a, b, stromA, stromB }) => {
    const erste = await neueZeile(a, p, REGULAER);
    const zweite = await neueZeile(b, p, REGULAER);
    await feld(a, p, erste, 'skala', 'pp');
    await stromB.warteAuf('ergebnis', (d) => d.muendlich === 100);

    const res = await formular(a, p, 'loeschen');
    assert.equal(res.status, 302);
    assert.equal(mepZeile(p), undefined);
    assert.deepEqual(zeilen(p), []);

    const weg = [
      (await stromB.warteAuf('zeile-geloescht')).id,
      (await stromB.warteAuf('zeile-geloescht')).id,
    ];
    assert.deepEqual(weg.sort(), [erste.id, zweite.id].sort());
    const g = await stromB.warteAuf('mep-geloescht');
    assert.equal(g.von.name, 'Petra Prüferin');
    const e = await stromB.warteAuf('ergebnis', (d) => !d.vorhanden);
    assert.equal(e.muendlich, null);
    assert.equal(e.statusText, '–');
    await stromA.warteAuf('ergebnis', (d) => !d.vorhanden);

    // Pauls Änderung an einer gelöschten Zeile läuft ins Leere …
    const spaet = await feld(b, p, zweite, 'thema', 'zu spät');
    assert.equal(spaet.status, 410);
    assert.equal(mepZeile(p), undefined);
    // … eine neue Zeile beginnt eine neue MEp.
    const neu = await neueZeile(b, p, REGULAER);
    assert.ok(neu.id > zweite.id);
    assert.equal(mepZeile(p).teilgebiet, 'energie');
    await stromA.warteAuf('ergebnis', (d) => d.vorhanden);
    // Dashboard: ohne bewertete Zeile keine wirksame MEp.
    const eintrag = ladeTerminErgebnisse(db, terminId).find((z) => z.pruefling.id === p);
    assert.equal(eintrag.mep, null);
  });
});

test('nach einem Verbindungsabbruch liefert der Strom den vollständigen Stand', async () => {
  await mitZweiPruefern('regulaer', async ({ p, a, b, stromB }) => {
    await stromB.schliesse();
    // Während Paul getrennt ist, schreibt Petra weiter.
    const zeile = await neueZeile(a, p, REGULAER);
    await feld(a, p, zeile, 'thema', 'verpasst');
    await feld(a, p, zeile, 'skala', 'p');

    const wieder = await strom(b, p);
    try {
      const stand = await wieder.warteAuf('stand');
      assert.deepEqual(stand.zeilen[MEP_KRITERIUM].map((z) => [z.id, z.thema, z.skala]), [[zeile.id, 'verpasst', 'p']]);
      assert.equal(stand.ergebnis.vorhanden, true);
      assert.equal(stand.ergebnis.teilgebiet, 'energie');
      assert.equal(stand.ergebnis.muendlich, 75);
      assert.equal(stand.ergebnis.bereichNachMep, 52);
    } finally {
      await wieder.schliesse();
    }
  });
});
