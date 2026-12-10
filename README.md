# Notentool Veranstaltungstechnik

Web-App zur Bewertung der IHK-Prüfungen für "Fachkraft für Veranstaltungstechnik"
(Abschluss- und Zwischenprüfung): schriftliche Prüfungen (unabhängige Korrektur durch
mehrere Prüfer mit automatischem Vergleich), Projekt-/Fachgesprächs-Bewertungsbogen,
automatische Gesamtergebnis-Berechnung.

## Lokale Entwicklung

```bash
npm install
cp .env.example .env
npm test
npm start
```

Ersten Admin-Nutzer anlegen:

```bash
node --env-file=.env scripts/create-admin.js "Dein Name" deine@email.de dein-passwort
```

Danach unter http://localhost:3000/login einloggen.

## Deployment (Docker)

1. In `Caddyfile` `:80` durch eure echte Domain ersetzen.
2. Starten:

```bash
docker compose up -d --build
```

3. Admin-Nutzer im laufenden Container anlegen:

```bash
docker compose exec app node scripts/create-admin.js "Dein Name" deine@email.de dein-passwort
```

## Backup

Die komplette Datenbank ist eine einzelne Datei im Docker-Volume `app-data`
(`/app/data/pruefung.sqlite`). Backup z.B. per Cronjob:

```bash
docker compose exec app sqlite3 /app/data/pruefung.sqlite ".backup /app/data/backup.sqlite"
docker cp $(docker compose ps -q app):/app/data/backup.sqlite ./backup-$(date +%F).sqlite
```

## Gleichzeitige Bearbeitung

Am Fachgesprächsbogen und am MEp-Bogen können mehrere Prüfer gleichzeitig
arbeiten. Jede Protokoll-Zeile hat eine eigene ID; gespeichert wird je Feld, und
Änderungen anderer erscheinen ohne Neuladen (Server-Sent Events).

- Ändern zwei Prüfer dasselbe Feld, gilt der spätere Eintrag. Wer dabei seinen
  Text verliert, bekommt ihn in einem Hinweis zum Kopieren zurück.
- Ohne Verbindung wartet der Browser mit dem Speichern und reicht die
  Änderungen nach, solange der Bogen geöffnet bleibt.
- Die Verteilung der Ereignisse liegt im Arbeitsspeicher des App-Prozesses:
  Die App muss als **ein** Prozess laufen (so wie in `docker-compose.yml`).
- Ein Reverse-Proxy darf den Ereignis-Strom (`…/events`,
  `Content-Type: text/event-stream`) nicht puffern. Caddy erkennt das von
  selbst, am `Caddyfile` ist dafür nichts einzustellen.
- Die frühere Ablage (`fachgespraech_bewertung.protokoll` und
  `mep_bewertung.protokoll`, JSON) wird bei jeder Änderung mitgeschrieben. Ein
  älterer Programmstand findet dort den aktuellen Stand; was er dort ändert,
  übernimmt der nächste Start des neuen Stands.

## Aufbau

- `src/lib/` – reine Berechnungsfunktionen (Divisor-Normierung, Gesamtergebnis,
  Sperrfach-Regel, MEP, Fachgespräch), dazu der Speicher der Protokoll-Zeilen
  (`protokoll-zeilen.js`) und die Live-Schicht (`protokoll-live.js`,
  `live-broker.js`)
- `src/routes/` – Express-Routen je Bereich
- `src/views/` – EJS-Templates
- `src/public/` – Skripte der Bögen (ohne Framework), `protokoll-live.js` für die
  gleichzeitige Bearbeitung
- `src/db.js` / `src/schema.sql` – SQLite-Anbindung und Datenbankschema
