// tests/fachgespraech-live.test.js
//
// Gleichzeitige Bearbeitung des Fachgesprächsbogens über HTTP: zwei angemeldete
// Prüfer (Petra, Paul) mit je einem offenen Ereignis-Strom gegen die echte App
// und eine temporäre SQLite-Datei.
//
// Geprüft wird, was die Prüfer am Bogen erleben:
//   - gleichzeitig verschiedene Zeilen im selben Bereich: beide bleiben,
//   - dasselbe Feld: der letzte Schreibvorgang gewinnt, der andere erhält ein
//     Konfliktsignal mit seinem verlorenen Text,
//   - Löschen während eines Edits,
//   - Änderungen, Ergebnisse und Präsenz kommen beim jeweils anderen an,
//   - nach einem Verbindungsabbruch liefert der Strom den vollständigen Stand,
//   - ein übernommenes Fachgespräch bleibt gesperrt (409),
//   - ohne Anmeldung gibt es weder Strom noch Schreibzugriff.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'notentool-live-'));
process.env.DB_PATH = path.join(tmpDir, 'live.sqlite');

const { getDb, closeDb } = require('../src/db');
const { createSession } = require('../src/auth');
const { app } = require('../src/server');
const broker = require('../src/lib/live-broker');
const { fachgespraechZeilen } = require('../src/lib/protokoll-zeilen');
const { ladeTerminErgebnisse } = require('../src/lib/termin-ergebnisse');
const { FACHGESPRAECH_KRITERIEN } = require('../src/lib/fachgespraech-struktur');
const { oeffneStrom } = require('./hilfe/sse');

let server;
let ursprung;
let db;
let terminId;
let petra;
let paul;
let laufendeNr = 0;

// Ein Prüfer mit einem offenen Tab: Sitzungs-Cookie und Client-ID.
function tab(name, userId, cookie) {
  laufendeNr += 1;
  return { name, userId, cookie, clientId: `tab-${name.toLowerCase()}-${laufendeNr}` };
}

function neuerPruefling(name = null, wiederholtVon = null) {
  laufendeNr += 1;
  return db
    .prepare('INSERT INTO pruefling (pruefungstermin_id, name, wiederholt_von) VALUES (?, ?, ?)')
    .run(terminId, name || `Prüfling ${laufendeNr}`, wiederholtVon).lastInsertRowid;
}

function bogenUrl(prueflingId) {
  return `${ursprung}/pruefung/test/fachgespraech/${prueflingId}`;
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

async function stand(wer, prueflingId) {
  const res = await fetch(`${bogenUrl(prueflingId)}/stand`, { headers: { cookie: wer.cookie } });
  assert.equal(res.status, 200);
  return res.json();
}

function strom(wer, prueflingId) {
  return oeffneStrom(`${bogenUrl(prueflingId)}/events?client=${wer.clientId}`, { cookie: wer.cookie });
}

// Legt eine Zeile an und gibt sie zurück.
async function neueZeile(wer, prueflingId, kriterium) {
  const r = await sende(wer, prueflingId, 'zeile', { kriterium, anlageId: `anlage-${++laufendeNr}` });
  assert.equal(r.status, 201);
  return r.daten.zeile;
}

function feld(wer, prueflingId, zeile, name, wert, basis = zeile.v[name]) {
  return sende(wer, prueflingId, `zeile/${zeile.id}/feld`, { feld: name, wert, basis });
}

// Ein Bogen mit zwei verbundenen Prüfern. Schließt die Ströme am Ende.
async function mitZweiPruefern(fn) {
  const p = neuerPruefling();
  const a = tab('Petra', petra.id, petra.cookie);
  const b = tab('Paul', paul.id, paul.cookie);
  const stromA = await strom(a, p);
  const stromB = await strom(b, p);
  try {
    await stromA.warteAuf('stand');
    await stromB.warteAuf('stand');
    // Beide sehen einander.
    await stromA.warteAuf('praesenz', (d) => d.clients.length === 2);
    await fn({ p, a, b, stromA, stromB });
  } finally {
    await stromA.schliesse();
    await stromB.schliesse();
  }
}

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

// --- Anmeldung ---

test('ohne Anmeldung: kein Ereignis-Strom, kein Stand, kein Schreibzugriff', async () => {
  const p = neuerPruefling();
  const ohne = await oeffneStrom(`${bogenUrl(p)}/events?client=fremd`, {});
  assert.equal(ohne.status, 302);
  assert.equal(ohne.headers.get('location'), '/login');
  await ohne.schliesse();

  const standRes = await fetch(`${bogenUrl(p)}/stand`, { redirect: 'manual' });
  assert.equal(standRes.status, 302);

  const niemand = { cookie: 'session_id=gibt-es-nicht', clientId: 'fremd' };
  for (const [pfad, body] of [
    ['zeile', { kriterium: 'planung' }],
    ['zeile/1/feld', { feld: 'thema', wert: 'x', basis: 1 }],
    ['zeile/1/loeschen', { basis: 1 }],
    ['reihenfolge', { kriterium: 'planung', ids: [] }],
    ['punkte', { kriterium: 'planung', punkte: 100, basis: 0 }],
    ['praesenz', { fokus: null }],
  ]) {
    const r = await sende(niemand, p, pfad, body);
    assert.equal(r.status, 302, pfad);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM fachgespraech_zeile WHERE pruefling_id = ?').get(p).n, 0);
});

// --- Ereignis-Strom ---

test('Ereignis-Strom: Header gegen Pufferung, zuerst der vollständige Stand', async () => {
  const p = neuerPruefling();
  const a = tab('Petra', petra.id, petra.cookie);
  const vorhanden = await neueZeile(a, p, 'planung');
  await feld(a, p, vorhanden, 'thema', 'schon da');
  await sende(a, p, 'punkte', { kriterium: 'energie', punkte: 70, basis: 0 });

  const s = await strom(a, p);
  try {
    assert.equal(s.status, 200);
    assert.match(s.headers.get('content-type'), /^text\/event-stream/);
    assert.match(s.headers.get('cache-control'), /no-cache/);
    assert.equal(s.headers.get('x-accel-buffering'), 'no');

    const erster = await s.warteAuf('stand');
    assert.equal(s.ereignisse[0].name, 'stand');
    assert.deepEqual(Object.keys(erster.zeilen), ['planung']);
    assert.equal(erster.zeilen.planung[0].thema, 'schon da');
    assert.deepEqual(erster.zeilen.planung[0].v, { thema: 2, begruendung: 1, skala: 1 });
    assert.deepEqual(erster.override.energie, { punkte: 70, version: 1 });
    assert.deepEqual(erster.override.planung, { punkte: null, version: 0 });
    assert.equal(erster.ergebnis.kriterien.energie.punkte, 70);
    assert.equal(erster.ergebnis.gesamtpunkte, 14);
    assert.ok(erster.ergebnis.stand > 0);
    assert.deepEqual(erster.praesenz, [
      { clientId: a.clientId, userId: petra.id, name: 'Petra Prüferin', fokus: null },
    ]);
  } finally {
    await s.schliesse();
  }
});

test('Präsenz: wer den Bogen offen hat und in welchem Feld jemand steht', async () => {
  await mitZweiPruefern(async ({ p, a, b, stromA, stromB }) => {
    const liste = (await stand(a, p)).praesenz;
    assert.deepEqual(liste.map((c) => c.name).sort(), ['Paul Prüfer', 'Petra Prüferin']);

    const z = await neueZeile(a, p, 'planung');
    const r = await sende(b, p, 'praesenz', { fokus: { zeile: z.id, kriterium: null, feld: 'thema' } });
    assert.equal(r.status, 200);
    const gesehen = await stromA.warteAuf('praesenz', (d) => d.clients.some((c) => c.fokus));
    const paulsEintrag = gesehen.clients.find((c) => c.clientId === b.clientId);
    assert.deepEqual(paulsEintrag, {
      clientId: b.clientId,
      userId: paul.id,
      name: 'Paul Prüfer',
      fokus: { zeile: z.id, kriterium: null, feld: 'thema' },
    });

    // Präsenz sperrt nichts: Petra kann genau dieses Feld trotzdem ändern.
    assert.equal((await feld(a, p, z, 'thema', 'trotzdem')).status, 200);

    // Paul verlässt den Bogen.
    await stromB.schliesse();
    const danach = await stromA.warteAuf('praesenz', (d) => d.clients.length === 1);
    assert.equal(danach.clients[0].clientId, a.clientId);
  });
});

// --- Gleichzeitige Bearbeitung ---

test('gleichzeitig verschiedene Zeilen im selben Bereich: beide bleiben', async () => {
  await mitZweiPruefern(async ({ p, a, b, stromA, stromB }) => {
    // Beide legen im selben Augenblick eine Zeile im selben Bereich an …
    const [za, zb] = await Promise.all([neueZeile(a, p, 'planung'), neueZeile(b, p, 'planung')]);
    assert.notEqual(za.id, zb.id);
    // … und füllen sie gleichzeitig.
    const antworten = await Promise.all([
      feld(a, p, za, 'thema', 'Sichtlinien (Petra)'),
      feld(b, p, zb, 'thema', 'Hallradien (Paul)'),
      feld(a, p, za, 'skala', 'pp'),
      feld(b, p, zb, 'skala', 'null'),
    ]);
    for (const r of antworten) {
      assert.equal(r.status, 200);
      assert.equal(r.daten.konflikt, false);
    }

    const s = await stand(a, p);
    const themen = s.zeilen.planung.map((z) => z.thema).sort();
    assert.deepEqual(themen, ['Hallradien (Paul)', 'Sichtlinien (Petra)']);
    // (10 + 5) × 10 / 2 = 75 Bereichspunkte, × 0,2 = 15 gesamt.
    assert.equal(s.ergebnis.kriterien.planung.punkte, 75);
    assert.equal(s.ergebnis.gesamtpunkte, 15);

    // Jeder bekommt die Zeile und die Eingaben des anderen.
    const neuBeiA = await stromA.warteAuf('zeile-neu', (d) => d.zeile.id === zb.id);
    assert.equal(neuBeiA.von.name, 'Paul Prüfer');
    await stromB.warteAuf('zeile-neu', (d) => d.zeile.id === za.id);
    const geaendert = await stromB.warteAuf('zeile-geaendert', (d) => d.zeile.id === za.id && d.feld === 'thema');
    assert.equal(geaendert.zeile.thema, 'Sichtlinien (Petra)');
    assert.equal(geaendert.von.clientId, a.clientId);
    await stromA.warteAuf('zeile-geaendert', (d) => d.zeile.id === zb.id && d.zeile.skala === 'null');
    // Das Ergebnis kommt bei beiden an.
    await stromA.warteAuf('ergebnis', (d) => d.kriterien.planung.punkte === 75);
    await stromB.warteAuf('ergebnis', (d) => d.gesamtpunkte === 15);
    await stromA.keins('konflikt');
    await stromB.keins('konflikt', undefined, 0);
  });
});

test('verschiedene Felder derselben Zeile: kein Konflikt, nichts geht verloren', async () => {
  await mitZweiPruefern(async ({ p, a, b, stromA, stromB }) => {
    const z = await neueZeile(a, p, 'energie');
    // Beide kennen die Zeile im Stand 1.
    const [ra, rb] = await Promise.all([
      feld(a, p, z, 'thema', 'Selektivität', 1),
      feld(b, p, z, 'begruendung', 'ohne Hilfe erklärt', 1),
    ]);
    assert.equal(ra.daten.konflikt, false);
    assert.equal(rb.daten.konflikt, false);
    const zeile = (await stand(b, p)).zeilen.energie[0];
    assert.deepEqual(
      { thema: zeile.thema, begruendung: zeile.begruendung },
      { thema: 'Selektivität', begruendung: 'ohne Hilfe erklärt' }
    );
    await stromA.keins('konflikt');
    await stromB.keins('konflikt', undefined, 0);
  });
});

test('dasselbe Feld: der letzte gewinnt, der andere erhält seinen Text als Konfliktsignal', async () => {
  await mitZweiPruefern(async ({ p, a, b, stromA, stromB }) => {
    const z = await neueZeile(a, p, 'planung');
    await stromB.warteAuf('zeile-neu', (d) => d.zeile.id === z.id);

    // Beide tippen in dasselbe Feld und kennen Version 1. Petra speichert zuerst.
    const ra = await feld(a, p, z, 'thema', 'Text von Petra', 1);
    assert.equal(ra.daten.konflikt, false);
    const rb = await feld(b, p, z, 'thema', 'Text von Paul', 1);
    assert.equal(rb.status, 200);
    assert.equal(rb.daten.konflikt, true);
    assert.equal(rb.daten.zeile.thema, 'Text von Paul');

    // Petra bekommt ihren überschriebenen Text zurück.
    const konflikt = await stromA.warteAuf('konflikt');
    assert.deepEqual(konflikt, {
      art: 'feld',
      zeileId: z.id,
      kriterium: 'planung',
      feld: 'thema',
      verlorenerWert: 'Text von Petra',
      von: { clientId: b.clientId, userId: paul.id, name: 'Paul Prüfer' },
    });
    // Paul hat nichts verloren.
    await stromB.keins('konflikt');
    // Bei beiden steht am Ende derselbe Text.
    const beiA = await stromA.warteAuf('zeile-geaendert', (d) => d.von.clientId === b.clientId);
    assert.equal(beiA.zeile.thema, 'Text von Paul');
    assert.equal((await stand(a, p)).zeilen.planung[0].thema, 'Text von Paul');

    // Petra kennt jetzt Pauls Stand und ändert bewusst: kein Konflikt mehr.
    const nochmal = await feld(a, p, beiA.zeile, 'thema', 'Petra, in Kenntnis von Pauls Text');
    assert.equal(nochmal.daten.konflikt, false);
    await stromB.keins('konflikt');
  });
});

test('dasselbe Feld im selben Augenblick: genau einer gewinnt, genau der andere wird benachrichtigt', async () => {
  await mitZweiPruefern(async ({ p, a, b, stromA, stromB }) => {
    const z = await neueZeile(a, p, 'ablaeufe');
    const [ra, rb] = await Promise.all([
      feld(a, p, z, 'begruendung', 'Fassung Petra', 1),
      feld(b, p, z, 'begruendung', 'Fassung Paul', 1),
    ]);
    // Der Server arbeitet die beiden nacheinander ab; der zweite überschreibt.
    assert.deepEqual([ra.daten.konflikt, rb.daten.konflikt].sort(), [false, true]);
    const petraGewinnt = ra.daten.konflikt === true;
    const endstand = (await stand(a, p)).zeilen.ablaeufe[0].begruendung;
    assert.equal(endstand, petraGewinnt ? 'Fassung Petra' : 'Fassung Paul');

    const [verlierer, gewinner] = petraGewinnt ? [stromB, stromA] : [stromA, stromB];
    const konflikt = await verlierer.warteAuf('konflikt');
    assert.equal(konflikt.verlorenerWert, petraGewinnt ? 'Fassung Paul' : 'Fassung Petra');
    await gewinner.keins('konflikt');
  });
});

test('wiederholtes Senden derselben Änderung löst keinen Konflikt aus', async () => {
  await mitZweiPruefern(async ({ p, a, b, stromA, stromB }) => {
    const z = await neueZeile(a, p, 'planung');
    await feld(a, p, z, 'thema', 'einmal', 1);
    // Die Antwort ging verloren, der Browser sendet erneut (gleiche Basis).
    const nochmal = await feld(a, p, z, 'thema', 'einmal', 1);
    assert.equal(nochmal.status, 200);
    assert.equal(nochmal.daten.konflikt, false);
    assert.equal(nochmal.daten.zeile.v.thema, 2);
    // Auch eine eigene Folgeänderung mit veralteter Basis ist kein Konflikt.
    const weiter = await feld(a, p, z, 'thema', 'einmal und weiter', 1);
    assert.equal(weiter.daten.konflikt, false);
    await stromA.keins('konflikt');
    await stromB.keins('konflikt', undefined, 0);
  });
});

// --- Löschen während eines Edits ---

test('Löschen während eines Edits: der Tippende erfährt es, sein Text geht nicht still verloren', async () => {
  await mitZweiPruefern(async ({ p, a, b, stromA, stromB }) => {
    const z = await neueZeile(a, p, 'unterlagen');
    await feld(a, p, z, 'thema', 'Pläne', 1);
    await stromB.warteAuf('zeile-geaendert', (d) => d.zeile.thema === 'Pläne');

    // Paul löscht die Zeile, während Petra noch an der Begründung schreibt.
    const geloescht = await sende(b, p, `zeile/${z.id}/loeschen`, { basis: { thema: 2, begruendung: 1, skala: 1 } });
    assert.deepEqual({ status: geloescht.status, geloescht: geloescht.daten.geloescht }, { status: 200, geloescht: true });
    const ereignis = await stromA.warteAuf('zeile-geloescht');
    assert.deepEqual(ereignis, {
      id: z.id,
      kriterium: 'unterlagen',
      von: { clientId: b.clientId, userId: paul.id, name: 'Paul Prüfer' },
    });

    // Petras Speichern trifft auf die gelöschte Zeile: klare Absage statt stillem Erfolg.
    const zuSpaet = await feld(a, p, z, 'begruendung', 'noch nicht gespeicherter Satz', 1);
    assert.equal(zuSpaet.status, 410);
    assert.equal(zuSpaet.daten.code, 'zeile-fehlt');
    assert.equal((await stand(a, p)).zeilen.unterlagen, undefined);
    // Die Zeile entsteht dadurch nicht neu.
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM fachgespraech_zeile WHERE pruefling_id = ?').get(p).n, 0);

    // Noch einmal löschen (wiederholter Auftrag): erledigt, kein Fehler.
    const nochmal = await sende(b, p, `zeile/${z.id}/loeschen`, { basis: 1 });
    assert.deepEqual({ status: nochmal.status, geloescht: nochmal.daten.geloescht }, { status: 200, geloescht: false });
  });
});

test('Löschen einer Zeile mit Inhalt, den der Löschende nicht kannte: der Verfasser bekommt ihn zurück', async () => {
  await mitZweiPruefern(async ({ p, a, b, stromA, stromB }) => {
    const z = await neueZeile(a, p, 'unterlagen');
    await stromB.warteAuf('zeile-neu', (d) => d.zeile.id === z.id);
    // Petra speichert Text; Paul löscht im selben Moment mit seinem alten Stand.
    await feld(a, p, z, 'thema', 'gerade gespeichert', 1);
    const geloescht = await sende(b, p, `zeile/${z.id}/loeschen`, { basis: { thema: 1, begruendung: 1, skala: 1 } });
    assert.equal(geloescht.daten.geloescht, true);

    const konflikt = await stromA.warteAuf('konflikt');
    assert.deepEqual(
      { art: konflikt.art, zeileId: konflikt.zeileId, feld: konflikt.feld, verlorenerWert: konflikt.verlorenerWert, name: konflikt.von.name },
      { art: 'geloescht', zeileId: z.id, feld: 'thema', verlorenerWert: 'gerade gespeichert', name: 'Paul Prüfer' }
    );
    await stromB.keins('konflikt');
    // Das Ergebnis rechnet ohne die gelöschte Zeile.
    await stromA.warteAuf('ergebnis', (d) => d.gesamtpunkte === 0);
  });
});

// --- Override ---

test('Punkte-Override: kommt beim anderen an; gleiche Konfliktregel', async () => {
  await mitZweiPruefern(async ({ p, a, b, stromA, stromB }) => {
    const ra = await sende(a, p, 'punkte', { kriterium: 'unterlagen', punkte: 80, basis: 0 });
    assert.deepEqual(
      { status: ra.status, override: ra.daten.override, version: ra.daten.version, konflikt: ra.daten.konflikt },
      { status: 200, override: 80, version: 1, konflikt: false }
    );
    const beiB = await stromB.warteAuf('override');
    assert.deepEqual(
      { kriterium: beiB.kriterium, override: beiB.override, version: beiB.version, name: beiB.von.name },
      { kriterium: 'unterlagen', override: 80, version: 1, name: 'Petra Prüferin' }
    );
    // 80 × 0,4 = 32.
    await stromB.warteAuf('ergebnis', (d) => d.gesamtpunkte === 32 && d.kriterien.unterlagen.override === 80);

    // Paul hat gleichzeitig einen eigenen Wert eingetragen (kennt Version 0).
    const rb = await sende(b, p, 'punkte', { kriterium: 'unterlagen', punkte: 60, basis: 0 });
    assert.equal(rb.daten.konflikt, true);
    const konflikt = await stromA.warteAuf('konflikt');
    assert.deepEqual(
      { art: konflikt.art, kriterium: konflikt.kriterium, verlorenerWert: konflikt.verlorenerWert },
      { art: 'override', kriterium: 'unterlagen', verlorenerWert: 80 }
    );
    await stromB.keins('konflikt');

    // Zurücksetzen auf den errechneten Wert.
    const zurueck = await sende(a, p, 'punkte', { kriterium: 'unterlagen', punkte: '', basis: 2 });
    assert.deepEqual(
      { override: zurueck.daten.override, version: zurueck.daten.version, konflikt: zurueck.daten.konflikt },
      { override: null, version: 3, konflikt: false }
    );
    assert.equal(zurueck.daten.ergebnis.gesamtpunkte, 0);
  });
});

// --- Anlegen, Reihenfolge ---

test('Zeile anlegen ist wiederholbar: derselbe Auftrag erzeugt keine zweite Zeile', async () => {
  await mitZweiPruefern(async ({ p, a, b, stromB }) => {
    const auftrag = { kriterium: 'planung', anlageId: 'doppelt-gesendet' };
    const erst = await sende(a, p, 'zeile', auftrag);
    const nochmal = await sende(a, p, 'zeile', auftrag);
    assert.equal(erst.status, 201);
    assert.equal(nochmal.status, 200);
    assert.equal(nochmal.daten.zeile.id, erst.daten.zeile.id);
    // Derselbe Schlüssel eines ANDEREN Tabs ist ein anderer Auftrag.
    const anderer = await sende(b, p, 'zeile', auftrag);
    assert.notEqual(anderer.daten.zeile.id, erst.daten.zeile.id);
    assert.equal((await stand(a, p)).zeilen.planung.length, 2);

    // Der andere erfährt von Petras Zeile genau einmal; das Ereignis nennt den
    // Schlüssel, an dem Petras Browser seine eigene Zeile wiedererkennt.
    const neu = await stromB.warteAuf('zeile-neu', (d) => d.zeile.id === erst.daten.zeile.id);
    assert.equal(neu.anlageId, 'doppelt-gesendet');
    await stromB.keins('zeile-neu', (d) => d.zeile.id === erst.daten.zeile.id);

    // Eine leere neue Zeile zählt nicht.
    assert.equal(erst.daten.ergebnis.gesamtpunkte, 0);
  });
});

test('Reihenfolge ändern: gilt für alle', async () => {
  await mitZweiPruefern(async ({ p, a, b, stromB }) => {
    const erste = await neueZeile(a, p, 'planung');
    const zweite = await neueZeile(a, p, 'planung');
    const dritte = await neueZeile(b, p, 'planung');
    const r = await sende(a, p, 'reihenfolge', { kriterium: 'planung', ids: [dritte.id, erste.id, zweite.id] });
    assert.deepEqual(r.daten, { kriterium: 'planung', ids: [dritte.id, erste.id, zweite.id] });
    const beiB = await stromB.warteAuf('reihenfolge');
    assert.deepEqual(beiB.ids, [dritte.id, erste.id, zweite.id]);
    assert.deepEqual((await stand(b, p)).zeilen.planung.map((z) => z.id), [dritte.id, erste.id, zweite.id]);
  });
});

// --- Verbindungsabbruch ---

test('nach einem Verbindungsabbruch beginnt der neue Strom mit dem aktuellen Stand', async () => {
  await mitZweiPruefern(async ({ p, a, b, stromA }) => {
    const z = await neueZeile(a, p, 'planung');
    await feld(a, p, z, 'thema', 'vor dem Abbruch', 1);
    await stromA.schliesse();

    // Währenddessen arbeitet Paul weiter.
    await feld(b, p, { id: z.id, v: { thema: 2 } }, 'thema', 'während Petra offline war');
    const neu = await neueZeile(b, p, 'planung');
    await feld(b, p, neu, 'skala', 'p');
    await sende(b, p, 'punkte', { kriterium: 'energie', punkte: 40, basis: 0 });

    const wieder = await strom(a, p);
    try {
      const s = await wieder.warteAuf('stand');
      assert.deepEqual(s.zeilen.planung.map((x) => [x.id, x.thema, x.skala]), [
        [z.id, 'während Petra offline war', ''],
        [neu.id, '', 'p'],
      ]);
      assert.deepEqual(s.override.energie, { punkte: 40, version: 1 });
      // 75 × 0,2 + 40 × 0,2 = 23.
      assert.equal(s.ergebnis.gesamtpunkte, 23);
      assert.equal(s.praesenz.length, 2);
    } finally {
      await wieder.schliesse();
    }
  });
});

// --- Übernommenes Fachgespräch ---

test('übernommenes Fachgespräch bleibt gesperrt (409), der Stand bleibt lesbar', async () => {
  // Vortermin mit bestandenem Fachgespräch (80 Punkte in allen Bereichen).
  const vorTermin = db.prepare("INSERT INTO pruefungstermin (name, slug) VALUES ('Vortermin', 'vor')").run().lastInsertRowid;
  const vorgaenger = db
    .prepare("INSERT INTO pruefling (pruefungstermin_id, name) VALUES (?, 'Wiederholer (alt)')")
    .run(vorTermin).lastInsertRowid;
  for (const k of FACHGESPRAECH_KRITERIEN) {
    db.prepare('INSERT INTO fachgespraech_bewertung (pruefling_id, kriterium_key, punkte) VALUES (?, ?, 80)')
      .run(vorgaenger, k.key);
  }
  const p = neuerPruefling('Wiederholer', vorgaenger);
  const a = tab('Petra', petra.id, petra.cookie);

  for (const [pfad, body] of [
    ['zeile', { kriterium: 'planung', anlageId: 'x' }],
    ['zeile/1/feld', { feld: 'thema', wert: 'x', basis: 1 }],
    ['zeile/1/loeschen', { basis: 1 }],
    ['reihenfolge', { kriterium: 'planung', ids: [] }],
    ['punkte', { kriterium: 'planung', punkte: 10, basis: 0 }],
  ]) {
    const r = await sende(a, p, pfad, body);
    assert.equal(r.status, 409, pfad);
    assert.match(r.daten.error, /übernommen/);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM fachgespraech_zeile WHERE pruefling_id = ?').get(p).n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM fachgespraech_bewertung WHERE pruefling_id = ?').get(p).n, 0);
  assert.deepEqual((await stand(a, p)).zeilen, {});

  // Der Bogen zeigt den übernommenen Wert statt der Eingabefelder.
  const seite = await (await fetch(bogenUrl(p), { headers: { cookie: petra.cookie } })).text();
  assert.match(seite, /Vortermin bereits bestanden/);
  assert.doesNotMatch(seite, /id="fg-form"/);
});

// --- Eingabeprüfung ---

test('ungültige Eingaben werden abgelehnt, ohne etwas zu ändern', async () => {
  const p = neuerPruefling();
  const fremd = neuerPruefling();
  const a = tab('Petra', petra.id, petra.cookie);
  const z = await neueZeile(a, p, 'planung');

  const faelle = [
    ['zeile', { kriterium: 'gibt-es-nicht' }, 400],
    [`zeile/${z.id}/feld`, { feld: 'position', wert: '9', basis: 1 }, 400],
    [`zeile/${z.id}/feld`, { feld: 'skala', wert: 'super', basis: 1 }, 400],
    [`zeile/${z.id}/feld`, { feld: 'thema', wert: 42, basis: 1 }, 400],
    [`zeile/${z.id}/feld`, { feld: 'thema', wert: 'ohne Basis' }, 400],
    [`zeile/${z.id}/feld`, { feld: 'thema', wert: 'x', basis: -1 }, 400],
    ['reihenfolge', { kriterium: 'planung' }, 400],
    ['punkte', { kriterium: 'planung', punkte: 50 }, 400],
    ['punkte', { kriterium: 'gibt-es-nicht', punkte: 50, basis: 0 }, 400],
  ];
  for (const [pfad, body, status] of faelle) {
    const r = await sende(a, p, pfad, body);
    assert.equal(r.status, status, `${pfad} ${JSON.stringify(body)}`);
    assert.ok(r.daten.error);
  }
  // Die Zeile eines anderen Prüflings ist über diesen Bogen nicht erreichbar.
  const ueberFremd = await sende(a, fremd, `zeile/${z.id}/feld`, { feld: 'thema', wert: 'x', basis: 1 });
  assert.equal(ueberFremd.status, 410);
  // Unbekannter Prüfling bzw. Prüfling eines anderen Termins.
  assert.equal((await sende(a, 999999, 'zeile', { kriterium: 'planung' })).status, 404);

  const zeile = fachgespraechZeilen.finde(db, p, z.id);
  assert.deepEqual({ thema: zeile.thema, skala: zeile.skala, version: zeile.version }, { thema: '', skala: '', version: 1 });
});

// --- Seite und übrige Lesestellen ---

test('Bogen-Seite: Zeilen mit ID und Feldversionen, Vorlage und Skripte', async () => {
  const p = neuerPruefling('Seiten-Kandidat');
  const a = tab('Petra', petra.id, petra.cookie);
  const z = await neueZeile(a, p, 'planung');
  await feld(a, p, z, 'thema', 'Sichtlinien <prüfen> & "Hallradien"');
  await feld(a, p, z, 'skala', 'p');
  await sende(a, p, 'punkte', { kriterium: 'energie', punkte: 55, basis: 0 });

  const res = await fetch(bogenUrl(p), { headers: { cookie: petra.cookie } });
  assert.equal(res.status, 200);
  const seite = await res.text();
  assert.match(seite, new RegExp(`data-live-url="/pruefung/test/fachgespraech/${p}"`));
  assert.match(seite, new RegExp(`data-user-id="${petra.id}"`));
  assert.match(
    seite,
    new RegExp(`<tr class="fg-zeile" data-skala="p" data-id="${z.id}" data-v-thema="2" data-v-begruendung="1" data-v-skala="3">`)
  );
  // Text ist maskiert.
  assert.ok(seite.includes('Sichtlinien &lt;prüfen&gt; &amp; &#34;Hallradien&#34;'));
  // Override-Version je Bereich, damit der Browser seine Basis kennt.
  assert.match(seite, /data-kriterium="energie"\s+data-errechnet="0"\s+data-override-version="1"/);
  // Bereiche ohne Zeilen zeigen eine noch nicht gespeicherte Zeile (ohne ID).
  assert.equal(seite.match(/<tr class="fg-zeile" data-skala="">/g).length, 5); // 4 leere Bereiche + Vorlage
  assert.match(seite, /<template id="fg-zeile-vorlage">/);
  assert.ok(seite.indexOf('/protokoll-live.js') < seite.indexOf('/fachgespraech-calc.js'));
  assert.match(seite, /id="autosave-status"/);
});

test('Dashboard und alte Spalte sehen dieselben Werte wie der Bogen', async () => {
  const p = neuerPruefling('Dashboard-Kandidat');
  const a = tab('Petra', petra.id, petra.cookie);
  const b = tab('Paul', paul.id, paul.cookie);
  for (const [wer, kriterium, skala] of [[a, 'anforderungen', 'pp'], [b, 'planung', 'p'], [a, 'unterlagen', 'null']]) {
    const z = await neueZeile(wer, p, kriterium);
    await feld(wer, p, z, 'thema', `Thema ${kriterium}`);
    await feld(wer, p, z, 'skala', skala);
  }
  await neueZeile(b, p, 'energie'); // bleibt leer
  const s = await stand(a, p);
  // 100 × 0,1 + 75 × 0,2 + 50 × 0,4 = 45.
  assert.equal(s.ergebnis.gesamtpunkte, 45);

  const zeile = ladeTerminErgebnisse(db, terminId).find((e) => e.pruefling.id === p);
  assert.equal(zeile.bereiche.fachgespraech, 45);
  // Die alte Spalte (Rückfalloption) stimmt mit den Zeilen überein.
  assert.deepEqual(fachgespraechZeilen.abweichungen(db), []);
  const spalte = db
    .prepare("SELECT protokoll FROM fachgespraech_bewertung WHERE pruefling_id = ? AND kriterium_key = 'planung'")
    .get(p).protokoll;
  assert.deepEqual(JSON.parse(spalte), [{ thema: 'Thema planung', begruendung: '', skala: 'p' }]);
});
