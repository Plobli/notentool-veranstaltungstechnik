// src/lib/protokoll-live.js
//
// Gemeinsame Routen für Bögen mit Protokoll-Zeilen, an denen mehrere Prüfer
// gleichzeitig arbeiten (Fachgespräch, MEp). Ein Bogen meldet sich mit
// registriereProtokollLive() an und bekommt unter seinem Basispfad:
//
//   GET  …/stand                    vollständiger Stand (Zeilen, Ergebnis, Präsenz)
//   GET  …/events                   Ereignis-Strom (Server-Sent Events)
//   POST …/zeile                    Zeile anlegen           -> { zeile }
//   POST …/zeile/:zeileId/feld      ein Feld ändern         { feld, wert, basis }
//   POST …/zeile/:zeileId/loeschen  Zeile löschen           { basis }
//   POST …/reihenfolge              Reihenfolge setzen      { kriterium, ids }
//   POST …/praesenz                 Cursor-Position melden  { fokus }
//
// Ereignisse im Strom: stand (direkt nach dem Verbinden), zeile-neu,
// zeile-geaendert, zeile-geloescht, reihenfolge, ergebnis, praesenz, konflikt,
// puls (Lebenszeichen). Bogen-spezifische Ereignisse (z. B. override) sendet
// der Bogen über die zurückgegebenen Helfer.
//
// Konfliktregel: Jede Änderung nennt die Feldversion, die der Client kannte
// (`basis`). Wurde das Feld seither von einem anderen Client geändert, gewinnt
// der letzte Schreibvorgang; der Client, dessen Wert überschrieben wurde,
// bekommt ein `konflikt`-Ereignis mit seinem verlorenen Wert. Verschiedene
// Felder oder Zeilen kollidieren nie.
//
// Jeder Browser-Tab nennt sich mit einer zufälligen Client-ID (Header
// X-Client-Id bzw. ?client= beim Strom). Daran erkennt der Tab seine eigenen
// Ereignisse, und der Server weiß, wem er einen Konflikt melden muss.

const express = require('express');
const crypto = require('node:crypto');
const { getDb } = require('../db');
const broker = require('./live-broker');
const { pruefeFeldwert } = require('./protokoll-zeilen');

// Laufende Nummer für Ergebnis-Stände. Antworten und Ereignisse kommen beim
// Browser über zwei Verbindungen an und können sich überholen; er übernimmt
// nur ein Ergebnis mit höherer Nummer. Zeitbasiert, damit die Nummern auch
// nach einem Neustart weiter steigen.
let letzterStand = 0;
function naechsterStand() {
  letzterStand = Math.max(letzterStand + 1, Date.now());
  return letzterStand;
}

// Bereits ausgeführte Anlagen: Schlüssel des Auftrags -> Zeilen-ID. Wiederholt
// ein Browser "Zeile anlegen", weil die Antwort verloren ging, entsteht so
// keine zweite Zeile. Begrenzt, älteste Einträge fallen heraus.
const anlagen = new Map();
const MAX_ANLAGEN = 2000;
function merkeAnlage(schluessel, zeileId) {
  anlagen.set(schluessel, zeileId);
  if (anlagen.size > MAX_ANLAGEN) anlagen.delete(anlagen.keys().next().value);
}

const ID_MUSTER = /^[A-Za-z0-9_-]{1,64}$/;

// Client-ID des Tabs ('' = keine angegeben).
function clientIdVon(req) {
  const roh = req.get('x-client-id') || (typeof req.query.client === 'string' ? req.query.client : '');
  return ID_MUSTER.test(roh) ? roh : '';
}

// Wer hat die Änderung ausgelöst? Steht in jedem Ereignis als `von`.
function werVon(req) {
  return { clientId: clientIdVon(req), userId: req.user.id, name: req.user.name };
}

function istVersion(wert) {
  return Number.isInteger(wert) && wert >= 0;
}

// Meldet sich ein Bogen an.
//
// router:  Express-Router des Bogens
// opt:
//   pfad             Basispfad mit :prueflingId, z. B.
//                    '/pruefung/:slug/fachgespraech/:prueflingId'
//   vorab            Middleware für alle Routen (Anmeldung, Termin, Prüfling –
//                    muss req.user und req.pruefling setzen)
//   schreibSperre    zusätzliche Middleware für Schreibzugriffe (z. B. 409 bei
//                    übernommenem Fachgespräch); optional
//   speicher         Zeilen-Speicher (protokoll-zeilen.js)
//   raum(req)        Schlüssel des Raums im Broker
//   kriteriumGueltig(req, key)  darf in diesem Kriterium eine Zeile entstehen?
//   vorAnlegen(req, db)         optional; läuft vor "Zeile anlegen" und kann
//                    mit { status, error } ablehnen (MEp: Bereich prüfen)
//   standZusatz(req, db)        optional; zusätzliche Felder für den Stand
//   ergebnis(req, db)           berechnetes Ergebnis des Bogens (für Antworten
//                    und das Ereignis `ergebnis`)
//
// Rückgabe: Helfer für bogen-spezifische Schreibrouten:
//   schreiben        Middleware-Kette für eigene Schreibrouten
//   sende(req, ereignis, daten)       Ereignis an alle (ergänzt `von`)
//   sendeErgebnis(req)                Ergebnis neu berechnen, senden, zurückgeben
//   ergebnisMitStand(req)             nur berechnen (für Antworten ohne Änderung)
//   meldeKonflikt(req, feldSchluessel, vorherVon, daten)
//   merkeSchreiber(req, feldSchluessel)
function registriereProtokollLive(router, opt) {
  const { pfad, vorab, speicher, raum, kriteriumGueltig, ergebnis } = opt;
  const sperre = opt.schreibSperre || ((req, res, next) => next());
  const json = express.json();
  const lesen = [...vorab];
  const schreiben = [...vorab, sperre, json];

  function sende(req, ereignis, daten) {
    broker.sende(raum(req), ereignis, { ...daten, von: werVon(req) });
  }

  function ergebnisMitStand(req) {
    return { ...ergebnis(req, getDb()), stand: naechsterStand() };
  }

  function sendeErgebnis(req) {
    const e = ergebnisMitStand(req);
    broker.sende(raum(req), 'ergebnis', e);
    return e;
  }

  function sendePraesenz(schluessel) {
    broker.sende(schluessel, 'praesenz', { clients: broker.praesenz(schluessel) });
  }

  function merkeSchreiber(req, feldSchluessel) {
    broker.merkeSchreiber(raum(req), feldSchluessel, werVon(req));
  }

  // Meldet dem Client, dessen Wert gerade überschrieben wurde, den Verlust.
  // Empfänger ist der letzte Schreiber des Feldes: sein Tab, falls noch
  // verbunden, sonst seine anderen Tabs. Kennt der Server den letzten Schreiber
  // nicht mehr (Neustart), gilt der zuletzt an der Zeile vermerkte Nutzer
  // (`vorherVon`). Kein Konflikt, wenn der Schreibende nur seinen eigenen
  // früheren Wert ersetzt. Rückgabe: true, wenn es ein Konflikt mit einem
  // anderen Client war.
  function meldeKonflikt(req, feldSchluessel, vorherVon, daten) {
    const schluessel = raum(req);
    const ich = werVon(req);
    const letzter = broker.letzterSchreiber(schluessel, feldSchluessel);
    const nachricht = { ...daten, von: ich };
    if (letzter) {
      if (letzter.clientId && letzter.clientId === ich.clientId) return false;
      const direkt = broker.sendeGezielt(
        schluessel,
        (v) => Boolean(letzter.clientId) && v.clientId === letzter.clientId,
        'konflikt',
        nachricht
      );
      if (!direkt) {
        broker.sendeGezielt(
          schluessel,
          (v) => v.userId === letzter.userId && v.clientId !== ich.clientId,
          'konflikt',
          nachricht
        );
      }
      return true;
    }
    if (vorherVon === null || vorherVon === undefined || vorherVon === ich.userId) return false;
    broker.sendeGezielt(schluessel, (v) => v.userId === vorherVon, 'konflikt', nachricht);
    return true;
  }

  // Vollständiger Stand des Bogens – für den Abgleich nach dem (Wieder-)
  // Verbinden.
  function standVon(req) {
    const db = getDb();
    return {
      zeilen: speicher.ladeFuerPruefling(db, req.pruefling.id),
      ...(opt.standZusatz ? opt.standZusatz(req, db) : {}),
      ergebnis: ergebnisMitStand(req),
      praesenz: broker.praesenz(raum(req)),
    };
  }

  // --- Lesen ---

  router.get(`${pfad}/stand`, ...lesen, (req, res) => {
    res.set('Cache-Control', 'no-store').json(standVon(req));
  });

  // Ereignis-Strom. Schickt zuerst den vollständigen Stand: Der Browser gleicht
  // damit ab, was er während einer Unterbrechung (oder zwischen Seitenaufbau
  // und Verbindung) verpasst hat. Stand und alle folgenden Ereignisse laufen
  // über dieselbe Verbindung, also in der richtigen Reihenfolge.
  router.get(`${pfad}/events`, ...lesen, (req, res) => {
    const schluessel = raum(req);
    const clientId = clientIdVon(req) || crypto.randomBytes(8).toString('hex');
    const verbindung = broker.verbinde(schluessel, {
      clientId,
      user: req.user,
      req,
      res,
      beiAenderung: () => sendePraesenz(schluessel),
    });
    broker.sendeGezielt(schluessel, (v) => v === verbindung, 'stand', standVon(req));
    sendePraesenz(schluessel);
  });

  // --- Schreiben ---

  // Zeile anlegen. `anlageId` (vom Browser vergeben) macht den Auftrag
  // wiederholbar und lässt den Browser seine eigene neue Zeile wiedererkennen.
  router.post(`${pfad}/zeile`, ...schreiben, (req, res) => {
    const db = getDb();
    const { kriterium } = req.body || {};
    const anlageId = ID_MUSTER.test((req.body && req.body.anlageId) || '') ? req.body.anlageId : null;
    if (!kriteriumGueltig(req, kriterium)) {
      return res.status(400).json({ error: 'Unbekanntes Kriterium.' });
    }
    const anlageSchluessel = anlageId ? `${raum(req)}|${clientIdVon(req)}|${anlageId}` : null;
    if (anlageSchluessel && anlagen.has(anlageSchluessel)) {
      const vorhanden = speicher.finde(db, req.pruefling.id, anlagen.get(anlageSchluessel));
      if (vorhanden) return res.json({ zeile: vorhanden, ergebnis: ergebnisMitStand(req) });
    }
    if (opt.vorAnlegen) {
      const fehler = opt.vorAnlegen(req, db);
      if (fehler) return res.status(fehler.status).json({ error: fehler.error });
    }
    const zeile = speicher.anlegen(db, {
      prueflingId: req.pruefling.id,
      kriterium,
      userId: req.user.id,
    });
    if (anlageSchluessel) merkeAnlage(anlageSchluessel, zeile.id);
    sende(req, 'zeile-neu', { zeile, anlageId });
    res.status(201).json({ zeile, ergebnis: sendeErgebnis(req) });
  });

  // Ein Feld einer Zeile ändern.
  router.post(`${pfad}/zeile/:zeileId/feld`, ...schreiben, (req, res) => {
    const db = getDb();
    const { feld, wert, basis } = req.body || {};
    const geprueft = pruefeFeldwert(feld, wert);
    if (!geprueft.ok) return res.status(400).json({ error: geprueft.fehler });
    if (!istVersion(basis)) {
      return res.status(400).json({ error: 'Bekannte Version (basis) fehlt.' });
    }
    const zeileId = Number(req.params.zeileId);
    const r = speicher.aendereFeld(db, {
      prueflingId: req.pruefling.id,
      zeileId,
      feld,
      wert: geprueft.wert,
      basis,
      userId: req.user.id,
    });
    if (r.status === 'fehlt') {
      return res.status(410).json({ error: 'Zeile wurde gelöscht.', code: 'zeile-fehlt' });
    }
    if (r.status === 'unveraendert') {
      return res.json({ zeile: r.zeile, konflikt: false, ergebnis: ergebnisMitStand(req) });
    }
    const feldSchluessel = `zeile:${zeileId}:${feld}`;
    const konflikt = r.konflikt
      ? meldeKonflikt(req, feldSchluessel, r.konflikt.vorherVon, {
          art: 'feld',
          zeileId,
          kriterium: r.zeile.kriterium,
          feld,
          verlorenerWert: r.konflikt.verlorenerWert,
        })
      : false;
    merkeSchreiber(req, feldSchluessel);
    sende(req, 'zeile-geaendert', { zeile: r.zeile, feld });
    res.json({ zeile: r.zeile, konflikt, ergebnis: sendeErgebnis(req) });
  });

  // Zeile löschen. Ist sie schon weg, gilt der Auftrag als erledigt.
  router.post(`${pfad}/zeile/:zeileId/loeschen`, ...schreiben, (req, res) => {
    const db = getDb();
    const zeileId = Number(req.params.zeileId);
    const basis = req.body ? req.body.basis : undefined;
    const r = speicher.loesche(db, { prueflingId: req.pruefling.id, zeileId, basis });
    if (r.status === 'fehlt') {
      return res.json({ geloescht: false, ergebnis: ergebnisMitStand(req) });
    }
    // Inhalte, die der Löschende noch nicht kannte, ihrem Verfasser melden.
    for (const u of r.ungesehen) {
      meldeKonflikt(req, `zeile:${zeileId}:${u.feld}`, r.zeile.geaendertVon, {
        art: 'geloescht',
        zeileId,
        kriterium: r.zeile.kriterium,
        feld: u.feld,
        verlorenerWert: u.wert,
      });
    }
    broker.vergissSchreiber(raum(req), `zeile:${zeileId}:`);
    sende(req, 'zeile-geloescht', { id: zeileId, kriterium: r.zeile.kriterium });
    res.json({ geloescht: true, ergebnis: sendeErgebnis(req) });
  });

  // Reihenfolge eines Kriteriums setzen.
  router.post(`${pfad}/reihenfolge`, ...schreiben, (req, res) => {
    const db = getDb();
    const { kriterium, ids } = req.body || {};
    if (!kriteriumGueltig(req, kriterium)) {
      return res.status(400).json({ error: 'Unbekanntes Kriterium.' });
    }
    if (!Array.isArray(ids)) return res.status(400).json({ error: 'Liste der Zeilen fehlt.' });
    const folge = speicher.ordne(db, { prueflingId: req.pruefling.id, kriterium, ids });
    sende(req, 'reihenfolge', { kriterium, ids: folge });
    res.json({ kriterium, ids: folge });
  });

  // Präsenz: in welchem Feld steht der Cursor dieses Tabs? Nur Anzeige, daher
  // ohne Schreibsperre. fokus: null oder { zeile, kriterium, feld }.
  router.post(`${pfad}/praesenz`, ...lesen, json, (req, res) => {
    const roh = req.body ? req.body.fokus : null;
    let fokus = null;
    if (roh && typeof roh === 'object' && typeof roh.feld === 'string' && /^[a-z]{1,20}$/.test(roh.feld)) {
      fokus = {
        zeile: Number.isInteger(roh.zeile) ? roh.zeile : null,
        kriterium: typeof roh.kriterium === 'string' && ID_MUSTER.test(roh.kriterium) ? roh.kriterium : null,
        feld: roh.feld,
      };
    }
    const schluessel = raum(req);
    if (broker.setzeFokus(schluessel, clientIdVon(req), fokus)) sendePraesenz(schluessel);
    res.json({ ok: true });
  });

  return { schreiben, sende, sendeErgebnis, ergebnisMitStand, meldeKonflikt, merkeSchreiber };
}

module.exports = { registriereProtokollLive, clientIdVon, istVersion };
