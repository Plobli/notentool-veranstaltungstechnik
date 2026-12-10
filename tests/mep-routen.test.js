// tests/mep-routen.test.js
//
// MEP-Bogen über HTTP (echte App gegen eine temporäre SQLite-Datei):
// Option "auf Veranlassung der IHK", zulässige Bereiche, Speichern und Löschen.
// Gespeichert wird feingranular (Bereichswahl, Zeile anlegen, Feld ändern);
// was zwei Prüfer gleichzeitig am Bogen erleben, prüft tests/mep-live.test.js.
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
const broker = require('../src/lib/live-broker');
const { mepZeilen, MEP_KRITERIUM } = require('../src/lib/protokoll-zeilen');
const { FACHGESPRAECH_KRITERIEN } = require('../src/lib/fachgespraech-struktur');

let server;
let basis;
let cookie;
let prueflingId;

// 65 mündlich: (10 + 7,5 + 5 + 5 + 5) × 10 / 5.
const SKALEN_65 = ['pp', 'p', 'null', 'null', 'null'];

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
  broker.schliesseAlle();
  await new Promise((fertig) => server.close(fertig));
  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// POST an eine Route des Bogen-Skripts. Rückgabe: { status, daten }.
async function sende(pfad, body, mitCookie = cookie) {
  const res = await fetch(`${basis}/${pfad}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Client-Id': 'test-tab', ...(mitCookie ? { cookie: mitCookie } : {}) },
    body: JSON.stringify(body),
    redirect: 'manual',
  });
  const istJson = (res.headers.get('content-type') || '').includes('application/json');
  return { status: res.status, daten: istJson ? await res.json() : null };
}
// Schreibt je Skalenwert eine Protokoll-Zeile (Thema + Bewertung), so wie es
// der Bogen tut. `wahl` = am Bogen gewählter Bereich und Modus. Rückgabe: das
// Ergebnis nach der letzten Änderung.
async function schreibeZeilen(skalen, wahl) {
  let ergebnis = null;
  for (const skala of skalen) {
    const neu = await sende('zeile', { kriterium: MEP_KRITERIUM, ...wahl });
    assert.equal(neu.status, 201);
    const { id, v } = neu.daten.zeile;
    assert.equal((await sende(`zeile/${id}/feld`, { feld: 'thema', wert: 'Thema', basis: v.thema })).status, 200);
    const r = await sende(`zeile/${id}/feld`, { feld: 'skala', wert: skala, basis: v.skala });
    assert.equal(r.status, 200);
    ergebnis = r.daten.ergebnis;
  }
  return ergebnis;
}
function zeilen() {
  return mepZeilen.ladeFuerPruefling(getDb(), prueflingId)[MEP_KRITERIUM] || [];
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
  // Auch Stand, Ereignis-Strom und alle Schreibrouten verlangen die Anmeldung.
  for (const pfad of ['stand', 'events']) {
    assert.equal((await fetch(`${basis}/${pfad}`, { redirect: 'manual' })).status, 302, pfad);
  }
  for (const [pfad, body] of [
    ['bereich', { teilgebiet: 'planung', ihkVeranlasst: true }],
    ['zeile', { kriterium: MEP_KRITERIUM, teilgebiet: 'planung', ihkVeranlasst: true }],
    ['zeile/1/feld', { feld: 'thema', wert: 'x', basis: 1 }],
    ['zeile/1/loeschen', { basis: 1 }],
    ['reihenfolge', { kriterium: MEP_KRITERIUM, ids: [] }],
    ['praesenz', { fokus: null }],
  ]) {
    assert.equal((await sende(pfad, body, null)).status, 302, pfad);
  }
  assert.equal(mepZeile(), undefined);
});

test('regulär: kein Bereich zulässig, Speichern wird abgelehnt', async () => {
  const html = await (await fetch(basis, { headers: { cookie } })).text();
  assert.match(html, /keine<\/strong> mündliche/);
  assert.doesNotMatch(html, /name="mep-teilgebiet"/);
  // Der Hinweis zur IHK-Option steht bereit, ist regulär aber verborgen.
  assert.match(html, /class="hinweis mep-ihk-hinweis" hidden/);
  // Weder die Bereichswahl noch die erste Zeile legt eine MEP an.
  const wahl = await sende('bereich', { teilgebiet: 'planung', ihkVeranlasst: false });
  assert.equal(wahl.status, 400);
  const zeile = await sende('zeile', { kriterium: MEP_KRITERIUM, teilgebiet: 'planung', ihkVeranlasst: false });
  assert.equal(zeile.status, 400);
  assert.equal(mepZeile(), undefined);
  assert.deepEqual(zeilen(), []);
  // Ohne gespeicherte MEP nennt der Stand keinen Bereich.
  const stand = await (await fetch(`${basis}/stand`, { headers: { cookie } })).json();
  assert.equal(stand.ergebnis.vorhanden, false);
  assert.equal(stand.ergebnis.teilgebiet, null);
  assert.deepEqual(stand.zeilen, {});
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
  assert.doesNotMatch(html, /class="hinweis mep-ihk-hinweis" hidden/);
});

test('IHK-MEP speichern: Planung 50, Prüfung nicht bestanden', async () => {
  // Die Bereichswahl legt die MEP an – noch ohne Protokoll und ohne Wirkung.
  const wahl = await sende('bereich', { teilgebiet: 'planung', ihkVeranlasst: true });
  assert.equal(wahl.status, 200);
  assert.equal(wahl.daten.ergebnis.vorhanden, true);
  assert.equal(wahl.daten.ergebnis.teilgebiet, 'planung');
  assert.equal(wahl.daten.ergebnis.ihkVeranlasst, true);
  assert.equal(wahl.daten.ergebnis.wirksam, false);
  assert.equal(wahl.daten.ergebnis.statusText, '–');
  assert.deepEqual(wahl.daten.ergebnis.auswahl.map((a) => a.key), ['planung', 'energie']);
  assert.equal(mepZeile().ihk_veranlasst, 1);
  assert.equal(mepZeile().protokoll, null);

  const data = await schreibeZeilen(SKALEN_65, { teilgebiet: 'planung', ihkVeranlasst: true });
  assert.equal(data.muendlich, 65);
  assert.equal(data.bereichNachMep, 50);
  assert.equal(data.bereichBestanden, true);
  assert.equal(data.bestanden, false);
  assert.equal(data.statusText, 'Planung bestanden (MEp) · Prüfung nicht bestanden');
  assert.equal(data.ihkErzwungen, true);
  assert.equal(mepZeile().ihk_veranlasst, 1);
  // Die alte Spalte führt das Protokoll mit (Rückfalloption).
  assert.deepEqual(
    JSON.parse(mepZeile().protokoll),
    SKALEN_65.map((skala) => ({ thema: 'Thema', begruendung: '', skala }))
  );
  assert.deepEqual(mepZeilen.abweichungen(getDb()), []);
});

test('Bogen: Zeilen mit ID und Versionen, Vorlage und Skripte für die gleichzeitige Bearbeitung', async () => {
  const html = await (await fetch(`${basis}?ihk=1`, { headers: { cookie } })).text();
  const [erste] = zeilen();
  assert.match(html, new RegExp(`data-live-url="/pruefung/test/mep/${prueflingId}"`));
  assert.match(html, /id="live-leiste"/);
  assert.match(html, new RegExp(`class="fg-zeile" data-skala="pp" data-id="${erste.id}" data-v-thema="2" data-v-begruendung="1" data-v-skala="3"`));
  assert.equal(html.match(/<tr class="fg-zeile"/g).length, SKALEN_65.length + 1); // + Vorlage
  assert.match(html, /<template id="fg-zeile-vorlage">/);
  assert.ok(html.indexOf('/protokoll-live.js') < html.indexOf('/mep-calc.js'));
  assert.match(html, /value="planung" data-schriftlich="42"\s+checked/);
  assert.doesNotMatch(html, /class="mep-loeschen"\s+hidden/);
});

test('IHK-MEP: das Projekt ist nie wählbar', async () => {
  const res = await sende('bereich', { teilgebiet: 'fachgespraech', ihkVeranlasst: true });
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

test('Genau eine MEP je Prüfling: Bereichswechsel stellt um, das Protokoll bleibt', async () => {
  const vorher = zeilen().map((z) => z.id);
  // Besteht die MEP, entscheidet die gespeicherte Option – ein Bogen, der
  // noch den regulären Modus zeigt, stellt sie mit der Bereichswahl nicht um.
  const res = await sende('bereich', { teilgebiet: 'energie', ihkVeranlasst: false });
  assert.equal(res.status, 200);
  assert.equal(res.daten.ergebnis.teilgebiet, 'energie');
  assert.equal(res.daten.ergebnis.muendlich, 65);
  assert.equal(res.daten.ergebnis.bereichNachMep, 30); // (2·12+65)/3 = 29,67
  const anzahl = getDb().prepare('SELECT COUNT(*) AS n FROM mep_bewertung').get().n;
  assert.equal(anzahl, 1);
  assert.equal(mepZeile().teilgebiet, 'energie');
  assert.equal(mepZeile().ihk_veranlasst, 1);
  assert.deepEqual(zeilen().map((z) => z.id), vorher);
});

test('MEP löschen: Datensatz weg, Bogen wieder im regulären Zustand', async () => {
  const vorher = await (await fetch(basis, { headers: { cookie } })).text();
  assert.doesNotMatch(vorher, /class="mep-loeschen"\s+hidden/);
  const alteZeile = zeilen()[0];
  const res = await formular('loeschen');
  assert.equal(res.status, 302);
  assert.equal(mepZeile(), undefined);
  // Das Protokoll ist mit gelöscht; eine Änderung an einer alten Zeile läuft ins Leere.
  assert.deepEqual(zeilen(), []);
  const spaet = await sende(`zeile/${alteZeile.id}/feld`, { feld: 'thema', wert: 'zu spät', basis: 9 });
  assert.equal(spaet.status, 410);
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

test('gespeicherter Bereich nicht (mehr) zulässig: am Protokoll wird nichts gespeichert', async () => {
  // WISO ist mit 69 Punkten bestanden – dort ist keine MEP zulässig. So ein
  // Datensatz entsteht, wenn sich die schriftlichen Punkte nachträglich ändern.
  const db = getDb();
  db.prepare("INSERT INTO mep_bewertung (pruefling_id, teilgebiet) VALUES (?, 'wiso')").run(prueflingId);
  const neu = await sende('zeile', { kriterium: MEP_KRITERIUM, teilgebiet: 'wiso', ihkVeranlasst: false });
  assert.equal(neu.status, 400);
  assert.match(neu.daten.error, /keine MEP zulässig/);
  assert.deepEqual(zeilen(), []);
  // Löschen bleibt möglich.
  assert.equal((await formular('loeschen')).status, 302);
  assert.equal(mepZeile(), undefined);
});
