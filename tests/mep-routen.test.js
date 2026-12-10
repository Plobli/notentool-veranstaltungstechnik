// tests/mep-routen.test.js
//
// MEP-Bogen über HTTP (echte App gegen eine temporäre SQLite-Datei):
// Option "auf Veranlassung der IHK", zulässige Bereiche, Speichern und Löschen.
//
// Leitbeispiel wie in tests/wiederholer-mep.test.js: WISO 69, Planung 42,
// Durchführung 55, Energie 12, Fachgespräch 50 – regulär ist keine MEP möglich.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'notentool-routen-'));
process.env.DB_PATH = path.join(tmpDir, 'routen.sqlite');

const { getDb, closeDb } = require('../src/db');
const { createSession } = require('../src/auth');
const { app } = require('../src/server');
const { FACHGESPRAECH_KRITERIEN } = require('../src/lib/fachgespraech-struktur');

let server;
let basis;
let cookie;
let prueflingId;

// 65 mündlich: (10 + 7,5 + 5 + 5 + 5) × 10 / 5.
const ZEILEN_65 = ['pp', 'p', 'null', 'null', 'null'].map((skala) => ({ thema: 'Thema', begruendung: '', skala }));

test.before(async () => {
  closeDb();
  const db = getDb();
  const userId = db
    .prepare("INSERT INTO user (name, email, password_hash, role) VALUES ('Test', 'test@example.test', 'x', 'pruefer')")
    .run().lastInsertRowid;
  cookie = `session_id=${createSession(db, userId)}`;

  const terminId = db.prepare("INSERT INTO pruefungstermin (name, slug) VALUES ('Test', 'test')").run().lastInsertRowid;
  prueflingId = db
    .prepare("INSERT INTO pruefling (pruefungstermin_id, name) VALUES (?, 'Prüfling')")
    .run(terminId).lastInsertRowid;
  const punkt = db.prepare(
    'INSERT INTO schriftlich_punkt (pruefling_id, pruefer_id, teilgebiet, feld, punkte) VALUES (?, NULL, ?, ?, ?)'
  );
  const boegen = {
    wiso: { gebunden: 13, u1: 6, u2: 6, u3: 6, u4: 5, u5: 5 }, // 69
    planung: { u1: 10, u2: 10, u3: 10, u4: 10, u5: 2 }, // 42
    durchfuehrung: { u1: 10, u2: 10, u3: 10, u4: 10, u5: 10, u6: 10 }, // 55
    energie: { u1: 6 }, // 12
  };
  for (const [tg, felder] of Object.entries(boegen)) {
    for (const [feld, punkte] of Object.entries(felder)) punkt.run(prueflingId, tg, feld, punkte);
  }
  for (const k of FACHGESPRAECH_KRITERIEN) {
    db.prepare('INSERT INTO fachgespraech_bewertung (pruefling_id, kriterium_key, punkte) VALUES (?, ?, 50)')
      .run(prueflingId, k.key);
  }

  await new Promise((fertig) => { server = app.listen(0, fertig); });
  basis = `http://127.0.0.1:${server.address().port}/pruefung/test/mep/${prueflingId}`;
});

test.after(async () => {
  await new Promise((fertig) => server.close(fertig));
  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function speichere(body) {
  return fetch(`${basis}/feld`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', cookie },
    body: JSON.stringify(body),
  });
}
function formular(pfad, body = '') {
  return fetch(`${basis}/${pfad}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', cookie },
    body,
    redirect: 'manual',
  });
}
function mepZeile() {
  return getDb().prepare('SELECT * FROM mep_bewertung WHERE pruefling_id = ?').get(prueflingId);
}

test('ohne Anmeldung: Weiterleitung zum Login', async () => {
  const res = await fetch(basis, { redirect: 'manual' });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/login');
});

test('regulär: kein Bereich zulässig, Speichern wird abgelehnt', async () => {
  const html = await (await fetch(basis, { headers: { cookie } })).text();
  assert.match(html, /keine<\/strong> mündliche/);
  assert.doesNotMatch(html, /name="mep-teilgebiet"/);
  const res = await speichere({ teilgebiet: 'planung', zeilen: ZEILEN_65 });
  assert.equal(res.status, 400);
  assert.equal(mepZeile(), undefined);
});

test('Option an: Planung und Energie wählbar, Hinweis sichtbar', async () => {
  const res = await formular('option', 'ihk_veranlasst=1');
  assert.equal(res.status, 302);
  assert.match(res.headers.get('location'), /\?ihk=1$/);
  const html = await (await fetch(`${basis}?ihk=1`, { headers: { cookie } })).text();
  assert.match(html, /value="planung"/);
  assert.match(html, /value="energie"/);
  assert.doesNotMatch(html, /value="wiso"/);
  assert.match(html, /mündlich mind\. 65 für 50 im Bereich/);
  assert.match(html, /ändert das Bestehen in diesem Termin/);
});

test('IHK-MEP speichern: Planung 50, Prüfung nicht bestanden', async () => {
  const res = await speichere({ teilgebiet: 'planung', zeilen: ZEILEN_65, ihkVeranlasst: true });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.muendlich, 65);
  assert.equal(data.bereichNachMep, 50);
  assert.equal(data.bereichBestanden, true);
  assert.equal(data.bestanden, false);
  assert.equal(data.statusText, 'Planung bestanden (MEp) · Prüfung nicht bestanden');
  assert.equal(data.ihkErzwungen, true);
  assert.equal(mepZeile().ihk_veranlasst, 1);
});

test('IHK-MEP: das Projekt ist nie wählbar', async () => {
  const res = await speichere({ teilgebiet: 'fachgespraech', zeilen: ZEILEN_65, ihkVeranlasst: true });
  assert.equal(res.status, 400);
  assert.equal(mepZeile().teilgebiet, 'planung');
});

test('Option lässt sich nicht abwählen, solange der Bereich nur über sie zulässig ist', async () => {
  const res = await formular('option', '');
  assert.equal(res.status, 302);
  assert.equal(mepZeile().ihk_veranlasst, 1);
  const html = await (await fetch(basis, { headers: { cookie } })).text();
  assert.match(html, /id="mep-ihk"\s+checked\s+disabled/);
});

test('Genau eine MEP je Prüfling: Bereichswechsel überschreibt', async () => {
  const res = await speichere({ teilgebiet: 'energie', zeilen: ZEILEN_65, ihkVeranlasst: true });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).bereichNachMep, 30); // (2·12+65)/3 = 29,67
  const anzahl = getDb().prepare('SELECT COUNT(*) AS n FROM mep_bewertung').get().n;
  assert.equal(anzahl, 1);
  assert.equal(mepZeile().teilgebiet, 'energie');
});

test('MEP löschen: Datensatz weg, Bogen wieder im regulären Zustand', async () => {
  const vorher = await (await fetch(basis, { headers: { cookie } })).text();
  assert.doesNotMatch(vorher, /class="mep-loeschen"\s+hidden/);
  const res = await formular('loeschen');
  assert.equal(res.status, 302);
  assert.equal(mepZeile(), undefined);
  const html = await (await fetch(basis, { headers: { cookie } })).text();
  assert.match(html, /class="mep-loeschen"\s+hidden/);
  assert.doesNotMatch(html, /id="mep-ihk"\s+checked/);
  assert.match(html, /keine<\/strong> mündliche/);
});

test('MEP löschen: fremder Prüfling (anderer Termin) -> 404', async () => {
  const res = await fetch(`http://127.0.0.1:${server.address().port}/pruefung/test/mep/9999/loeschen`, {
    method: 'POST', headers: { cookie }, redirect: 'manual',
  });
  assert.equal(res.status, 404);
});
