// src/lib/live-broker.js
//
// Verteilt Live-Ereignisse per Server-Sent Events (SSE) an alle Browser, die
// denselben Bogen offen haben. Je Bogen gibt es einen "Raum" (Schlüssel z. B.
// 'fachgespraech:42') mit seinen Verbindungen. Alles liegt im Arbeitsspeicher:
// die App läuft als ein einzelner Node-Prozess, ein externer Broker ist nicht
// nötig. Nach einem Neustart verbinden sich die Browser von selbst neu und
// holen den vollständigen Stand.
//
// Der Raum merkt sich außerdem
//   - wer in welchem Feld steht (Präsenz, nur Anzeige – kein Sperren),
//   - wer ein Feld zuletzt geschrieben hat (um bei einem Konflikt genau den
//     Client zu benachrichtigen, dessen Wert überschrieben wurde).

// Abstand der Lebenszeichen ("puls"). Hält die Verbindung durch Proxys hindurch
// offen; der Browser erkennt am Ausbleiben eine hängende Verbindung und baut
// sie neu auf (protokoll-live.js). Deshalb ein echtes Ereignis und kein
// SSE-Kommentar – Kommentare sieht das Skript im Browser nicht.
const HEARTBEAT_MS = 25000;

// Wartezeit des Browsers vor einem erneuten Verbindungsversuch.
const RETRY_MS = 2000;

// schluessel -> { verbindungen: Map<clientId, verbindung>, schreiber: Map<string, wer> }
const raeume = new Map();
let heartbeat = null;

function raumVon(schluessel) {
  let raum = raeume.get(schluessel);
  if (!raum) {
    raum = { verbindungen: new Map(), schreiber: new Map() };
    raeume.set(schluessel, raum);
  }
  return raum;
}

// Ein Ereignis im SSE-Format auf eine Verbindung schreiben. Fehler (Verbindung
// gerade abgerissen) werden verschluckt – das 'close' der Anfrage räumt auf.
function schreibe(verbindung, ereignis, daten) {
  try {
    verbindung.res.write(`event: ${ereignis}\ndata: ${JSON.stringify(daten)}\n\n`);
  } catch {
    // Verbindung ist weg.
  }
}

function starteHeartbeat() {
  if (heartbeat) return;
  heartbeat = setInterval(() => {
    for (const raum of raeume.values()) {
      for (const v of raum.verbindungen.values()) schreibe(v, 'puls', {});
    }
  }, HEARTBEAT_MS);
  // Der Timer allein soll den Prozess nicht am Leben halten (Tests, Shutdown).
  heartbeat.unref();
}

// Öffnet den Ereignis-Strom für einen Client und trägt ihn in den Raum ein.
// Setzt die SSE-Header so, dass kein Proxy puffert, und räumt beim Schließen
// der Anfrage wieder auf. `beiAenderung` wird aufgerufen, wenn sich die
// Teilnehmerliste ändert (zum Versenden der Präsenz).
// Rückgabe: die Verbindung { clientId, userId, name, fokus, res }.
function verbinde(schluessel, { clientId, user, req, res, beiAenderung }) {
  res.status(200).set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    // Für Proxys, die sonst puffern (nginx-Konvention; Caddy erkennt den
    // Content-Type selbst).
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  res.write(`retry: ${RETRY_MS}\n\n`);

  const raum = raumVon(schluessel);
  // Derselbe Client verbindet sich neu, bevor die alte Verbindung abgebaut
  // ist: die alte schließen, die neue gilt.
  const alt = raum.verbindungen.get(clientId);
  if (alt) alt.res.end();

  const verbindung = { clientId, userId: user.id, name: user.name, fokus: null, res };
  raum.verbindungen.set(clientId, verbindung);
  starteHeartbeat();

  req.on('close', () => {
    if (raum.verbindungen.get(clientId) !== verbindung) return; // schon ersetzt
    raum.verbindungen.delete(clientId);
    if (raum.verbindungen.size === 0) raeume.delete(schluessel);
    else if (beiAenderung) beiAenderung();
  });
  return verbindung;
}

// Sendet ein Ereignis an alle Verbindungen eines Raums.
function sende(schluessel, ereignis, daten) {
  const raum = raeume.get(schluessel);
  if (!raum) return;
  for (const v of raum.verbindungen.values()) schreibe(v, ereignis, daten);
}

// Sendet ein Ereignis nur an die Verbindungen, für die `filter` zutrifft.
// Rückgabe: Anzahl der Empfänger.
function sendeGezielt(schluessel, filter, ereignis, daten) {
  const raum = raeume.get(schluessel);
  if (!raum) return 0;
  let anzahl = 0;
  for (const v of raum.verbindungen.values()) {
    if (!filter(v)) continue;
    schreibe(v, ereignis, daten);
    anzahl += 1;
  }
  return anzahl;
}

// Wer hat den Bogen offen, und wo steht der Cursor?
// Rückgabe: [{ clientId, userId, name, fokus }] – fokus ist null oder
// { zeile, feld } bzw. { kriterium, feld } (was der Client gemeldet hat).
function praesenz(schluessel) {
  const raum = raeume.get(schluessel);
  if (!raum) return [];
  return [...raum.verbindungen.values()].map((v) => ({
    clientId: v.clientId,
    userId: v.userId,
    name: v.name,
    fokus: v.fokus,
  }));
}

// Merkt sich, in welchem Feld ein Client gerade steht. Rückgabe: true, wenn
// sich etwas geändert hat.
function setzeFokus(schluessel, clientId, fokus) {
  const raum = raeume.get(schluessel);
  const v = raum && raum.verbindungen.get(clientId);
  if (!v) return false;
  if (JSON.stringify(v.fokus) === JSON.stringify(fokus)) return false;
  v.fokus = fokus;
  return true;
}

// Merkt sich den letzten Schreiber eines Feldes (`feldSchluessel` z. B.
// 'zeile:17:thema'). Nur solange der Raum besteht.
function merkeSchreiber(schluessel, feldSchluessel, wer) {
  const raum = raeume.get(schluessel);
  if (raum) raum.schreiber.set(feldSchluessel, wer);
}

function letzterSchreiber(schluessel, feldSchluessel) {
  const raum = raeume.get(schluessel);
  return (raum && raum.schreiber.get(feldSchluessel)) || null;
}

function vergissSchreiber(schluessel, feldSchluesselPraefix) {
  const raum = raeume.get(schluessel);
  if (!raum) return;
  for (const key of raum.schreiber.keys()) {
    if (key.startsWith(feldSchluesselPraefix)) raum.schreiber.delete(key);
  }
}

// Schließt alle Verbindungen (für Tests und einen geordneten Shutdown).
function schliesseAlle() {
  for (const raum of raeume.values()) {
    for (const v of raum.verbindungen.values()) v.res.end();
  }
  raeume.clear();
  if (heartbeat) {
    clearInterval(heartbeat);
    heartbeat = null;
  }
}

module.exports = {
  HEARTBEAT_MS,
  verbinde,
  sende,
  sendeGezielt,
  praesenz,
  setzeFokus,
  merkeSchreiber,
  letzterSchreiber,
  vergissSchreiber,
  schliesseAlle,
};
