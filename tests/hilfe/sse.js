// tests/hilfe/sse.js
//
// Liest in den Integrationstests einen Ereignis-Strom (Server-Sent Events) so,
// wie es im Browser EventSource tut: Verbindung offen halten, Ereignisse
// mitschreiben. Die Tests warten damit gezielt auf ein Ereignis oder prüfen,
// dass eines ausbleibt.
//
//   const strom = await oeffneStrom(url, { cookie });
//   const e = await strom.warteAuf('zeile-neu', (d) => d.zeile.id === 3);
//   await strom.keins('konflikt');
//   strom.schliesse();

// Öffnet den Strom. Rückgabe, sobald die Antwort-Header da sind:
//   status, headers  der HTTP-Antwort
//   ereignisse       alle bisher empfangenen [{ name, daten }]
//   warteAuf(name, praedikat?, ms?)  nächstes passendes, noch nicht abgeholtes
//                    Ereignis (schlägt nach `ms` fehl)
//   keins(name, praedikat?, ms?)     wartet `ms` und schlägt fehl, wenn ein
//                    passendes, noch nicht abgeholtes Ereignis da ist
//   schliesse()      Verbindung beenden
async function oeffneStrom(url, { cookie } = {}) {
  const abbruch = new AbortController();
  const res = await fetch(url, {
    headers: { Accept: 'text/event-stream', ...(cookie ? { cookie } : {}) },
    redirect: 'manual',
    signal: abbruch.signal,
  });

  const ereignisse = [];
  // Wartende: { name, praedikat, erfuelle }
  const wartende = [];
  let beendet = false;

  function passt(e, name, praedikat) {
    return !e.abgeholt && e.name === name && praedikat(e.daten);
  }

  function verteile(e) {
    ereignisse.push(e);
    const i = wartende.findIndex((w) => passt(e, w.name, w.praedikat));
    if (i !== -1) {
      e.abgeholt = true;
      wartende.splice(i, 1)[0].erfuelle(e.daten);
    }
  }

  // Liest den Strom im Hintergrund und zerlegt ihn in Ereignisse (durch eine
  // Leerzeile getrennt; Zeilen "event: …" und "data: …").
  const lesen = (async () => {
    if (!res.body || !(res.headers.get('content-type') || '').includes('text/event-stream')) return;
    const dekoder = new TextDecoder();
    let puffer = '';
    try {
      for await (const stueck of res.body) {
        puffer += dekoder.decode(stueck, { stream: true });
        let ende;
        while ((ende = puffer.indexOf('\n\n')) !== -1) {
          const block = puffer.slice(0, ende);
          puffer = puffer.slice(ende + 2);
          let name = 'message';
          const daten = [];
          for (const zeile of block.split('\n')) {
            if (zeile.startsWith('event:')) name = zeile.slice(6).trim();
            else if (zeile.startsWith('data:')) daten.push(zeile.slice(5).trimStart());
          }
          if (daten.length) verteile({ name, daten: JSON.parse(daten.join('\n')), abgeholt: false });
        }
      }
    } catch {
      // abgebrochen (schliesse) oder Server beendet
    }
    beendet = true;
  })();

  function warteAuf(name, praedikat = () => true, ms = 3000) {
    const da = ereignisse.find((e) => passt(e, name, praedikat));
    if (da) {
      da.abgeholt = true;
      return Promise.resolve(da.daten);
    }
    return new Promise((erfuelle, lehneAb) => {
      const eintrag = {
        name,
        praedikat,
        erfuelle: (daten) => {
          clearTimeout(timer);
          erfuelle(daten);
        },
      };
      const timer = setTimeout(() => {
        const i = wartende.indexOf(eintrag);
        if (i !== -1) wartende.splice(i, 1);
        const gesehen = ereignisse.map((e) => e.name).join(', ') || '–';
        lehneAb(new Error(`Ereignis "${name}" kam nicht innerhalb von ${ms} ms (gesehen: ${gesehen}).`));
      }, ms);
      wartende.push(eintrag);
    });
  }

  async function keins(name, praedikat = () => true, ms = 250) {
    await new Promise((fertig) => setTimeout(fertig, ms));
    const da = ereignisse.find((e) => passt(e, name, praedikat));
    if (da) throw new Error(`Unerwartetes Ereignis "${name}": ${JSON.stringify(da.daten)}`);
  }

  async function schliesse() {
    abbruch.abort();
    await lesen;
  }

  return {
    status: res.status,
    headers: res.headers,
    ereignisse,
    warteAuf,
    keins,
    schliesse,
    get beendet() {
      return beendet;
    },
  };
}

module.exports = { oeffneStrom };
