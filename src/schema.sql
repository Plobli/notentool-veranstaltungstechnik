CREATE TABLE IF NOT EXISTS user (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','pruefer')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS session (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL
);

-- Einladung zur Selbstregistrierung. Der Admin erzeugt einen Code; neue
-- Prüfer registrieren sich damit über /registrieren (Link mit Code oder
-- manuelle Eingabe, z.B. für eine WhatsApp-Gruppe). Nur der Hash des Codes
-- wird gespeichert (wie ein Passwort), Klartext existiert nur im Link.
-- Rolle kommt aus der Einladung (nicht vom Registrierenden wählbar).
-- Mehrfachnutzung bis max_nutzungen: genutzt_anzahl zählt hoch, die
-- Einladung gilt als verbraucht, sobald genutzt_anzahl = max_nutzungen.
CREATE TABLE IF NOT EXISTS einladung (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code_hash TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL CHECK (role IN ('admin','pruefer')),
  erstellt_von INTEGER REFERENCES user(id) ON DELETE SET NULL,
  erstellt_am TEXT NOT NULL DEFAULT (datetime('now')),
  ablauf_am TEXT NOT NULL,
  max_nutzungen INTEGER NOT NULL DEFAULT 1,
  genutzt_anzahl INTEGER NOT NULL DEFAULT 0,
  verbraucht_am TEXT
);

-- Passwort-Reset ohne E-Mail: Der Admin erzeugt einen einmaligen Token, der
-- dem Nutzer manuell übergeben wird. Nur der Hash wird gespeichert.
-- Einmalgebrauch + zeitlicher Ablauf.
CREATE TABLE IF NOT EXISTS passwort_reset (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  erstellt_am TEXT NOT NULL DEFAULT (datetime('now')),
  ablauf_am TEXT NOT NULL,
  verbraucht_am TEXT
);

CREATE TABLE IF NOT EXISTS pruefungstermin (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  art TEXT NOT NULL DEFAULT 'abschluss' CHECK (art IN ('abschluss','zwischen')),
  slug TEXT UNIQUE,
  ist_aktiv INTEGER NOT NULL DEFAULT 1,
  -- Dürfen Prüfer bei der schriftlichen Einzelkorrektur die Bewertungen der
  -- anderen einsehen? 0 = nein (nur eigener Bogen), 1 = ja (read-only sichtbar).
  einsicht_fremd INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS pruefling (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pruefungstermin_id INTEGER NOT NULL REFERENCES pruefungstermin(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  betrieb TEXT,
  -- Schriftliche Prüfung finalisiert? Dann sind die Einzelbögen gesperrt und
  -- nur noch der finale Bogen (schriftlich_punkt.pruefer_id IS NULL) zählt.
  schriftlich_finalisiert INTEGER NOT NULL DEFAULT 0,
  -- Wiederholer: Verweis auf den Ursprungs-Prüfling im Vortermin. Bestandene
  -- Teile (schriftliche Bereiche >=50, Fachgespräch >=50) werden von dort
  -- referenziert und nicht erneut geprüft; NULL = kein Wiederholer.
  wiederholt_von INTEGER REFERENCES pruefling(id) ON DELETE SET NULL,
  -- Schriftliche Prüfung als bestanden übernommen, Punkte unbekannt (z.B. aus
  -- einer älteren Prüfung, die nicht im Tool ist). Intern stehen Platzhalter-
  -- punkte im finalen Bogen, damit die Bestehenslogik greift; angezeigt wird
  -- statt der Punkte nur "bestanden". Gilt auch für Wiederholer, die von
  -- diesem Prüfling übernehmen.
  schriftlich_ohne_punkte INTEGER NOT NULL DEFAULT 0
);

-- Schriftliche Prüfung als feste Tabelle (Auswertungsbogen).
-- Struktur (Teilgebiete/Felder/Faktoren) ist im Code verankert
-- (src/lib/schriftlich-struktur.js); hier werden nur die Rohpunkte je Prüfling
-- gespeichert.
--
-- Prüfer-getrennt: jeder Prüfer hat seinen eigenen Satz Punkte (pruefer_id).
-- pruefer_id IS NULL kennzeichnet den FINALEN Bogen – das maßgebliche Ergebnis,
-- das beim gemeinsamen Besprechungstermin festgelegt wird und in Dashboard/§20
-- einfließt.
CREATE TABLE IF NOT EXISTS schriftlich_punkt (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pruefling_id INTEGER NOT NULL REFERENCES pruefling(id) ON DELETE CASCADE,
  pruefer_id INTEGER REFERENCES user(id) ON DELETE CASCADE,  -- NULL = finaler Bogen
  teilgebiet TEXT NOT NULL,        -- 'wiso' | 'planung' | 'durchfuehrung' | 'energie'
  feld TEXT NOT NULL,              -- 'gebunden' | 'u1' … 'u11'
  punkte REAL,                     -- Rohpunkte; NULL = noch nicht eingetragen
  gestrichen INTEGER NOT NULL DEFAULT 0,  -- nur WISO: markiert die gestrichene Aufgabe
  UNIQUE(pruefling_id, pruefer_id, teilgebiet, feld)
);

CREATE TABLE IF NOT EXISTS schriftlich_config (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pruefungstermin_id INTEGER NOT NULL REFERENCES pruefungstermin(id) ON DELETE CASCADE,
  teilgebiet TEXT NOT NULL,          -- 'planung' | 'durchfuehrung' | 'energie'
  anzahl_fragen INTEGER NOT NULL,
  UNIQUE(pruefungstermin_id, teilgebiet)
);

-- Fachgespräch-Bewertung. Kriterien sind fest im Code
-- (src/lib/fachgespraech-struktur.js); hier steht je Prüfling und Kriterium der
-- manuelle Punkte-Override. Die Protokoll-Zeilen selbst liegen in
-- fachgespraech_zeile (siehe unten).
--
-- `protokoll` ist die alte Ablage der Zeilen (JSON-Liste). Die Spalte bleibt
-- als Rückfalloption erhalten und wird bei jeder Änderung der Zeilen
-- mitgeschrieben (Spiegel, siehe src/lib/protokoll-zeilen.js) – ein älterer
-- Programmstand findet dort also immer den aktuellen Stand. Gelesen wird sie
-- nur noch beim Start zum Abgleich.
CREATE TABLE IF NOT EXISTS fachgespraech_bewertung (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pruefling_id INTEGER NOT NULL REFERENCES pruefling(id) ON DELETE CASCADE,
  kriterium_key TEXT NOT NULL,       -- 'anforderungen' | 'planung' | 'energie' | 'ablaeufe' | 'unterlagen'
  protokoll TEXT,                    -- Spiegel der Zeilen als JSON (Rückfalloption)
  punkte REAL,                       -- manueller Bereichspunkte-Override 0–100;
                                     -- NULL = aus Protokoll-Zeilen errechnen
  punkte_version INTEGER NOT NULL DEFAULT 0,  -- zählt jede Änderung des Overrides
  UNIQUE(pruefling_id, kriterium_key)
);

-- Protokoll-Zeilen des Fachgesprächs: je Prüfling und Kriterium eine geordnete
-- Liste von Zeilen (Thema, Begründung, Skalenwert). Jede Zeile hat eine stabile
-- ID, damit mehrere Prüfer gleichzeitig am selben Bogen arbeiten können: jede
-- Änderung betrifft genau ein Feld einer Zeile statt der ganzen Liste.
--
-- `version` zählt jede Änderung der Zeile. `thema_version`,
-- `begruendung_version` und `skala_version` halten fest, bei welcher
-- Zeilenversion das jeweilige Feld zuletzt geändert wurde. Daran erkennt der
-- Server, ob jemand ein Feld überschreibt, dessen letzten Stand er noch nicht
-- kannte – nur dann ist es ein Konflikt; verschiedene Felder derselben Zeile
-- kollidieren nie.
--
-- Leere Zeilen (ohne Text und ohne Skalenwert) dürfen existieren: eine neue
-- Zeile bekommt ihre ID mit dem ersten Tastendruck, und eine Zeile kann wieder
-- geleert werden. In die Berechnung gehen nur Zeilen mit Skalenwert ein.
CREATE TABLE IF NOT EXISTS fachgespraech_zeile (
  id INTEGER PRIMARY KEY AUTOINCREMENT,   -- AUTOINCREMENT: IDs werden nie neu vergeben
  pruefling_id INTEGER NOT NULL REFERENCES pruefling(id) ON DELETE CASCADE,
  kriterium_key TEXT NOT NULL,
  position INTEGER NOT NULL,              -- Reihenfolge innerhalb des Kriteriums (1, 2, 3 …)
  thema TEXT NOT NULL DEFAULT '',
  begruendung TEXT NOT NULL DEFAULT '',
  skala TEXT NOT NULL DEFAULT '',         -- Skala-Key ('pp' | 'p' | 'null' | 'm' | 'mm') oder ''
  version INTEGER NOT NULL DEFAULT 1,
  thema_version INTEGER NOT NULL DEFAULT 1,
  begruendung_version INTEGER NOT NULL DEFAULT 1,
  skala_version INTEGER NOT NULL DEFAULT 1,
  geaendert_von INTEGER REFERENCES user(id) ON DELETE SET NULL,
  geaendert_am TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_fachgespraech_zeile_bereich
  ON fachgespraech_zeile(pruefling_id, kriterium_key, position, id);

-- Mündliche Ergänzungsprüfung (§20 Abs. 3 VfAusbV). Auf Antrag des Prüflings
-- kann GENAU EIN schriftlicher Prüfungsbereich (< ausreichend), in dem die MEP
-- den Ausschlag geben kann, mündlich ergänzt werden. Bewertet wird – wie beim
-- Fachgespräch – über eine Liste von Protokoll-Zeilen (Tabelle mep_zeile);
-- die mündlichen Punkte (0–100) gehen mit dem schriftlichen Ergebnis dieses
-- Bereichs im Verhältnis 2:1 in einen neuen Bereichswert ein.
--
-- `teilgebiet` ist einer der vier schriftlichen Bereiche
-- ('wiso' | 'planung' | 'durchfuehrung' | 'energie'). UNIQUE(pruefling_id)
-- erzwingt technisch, dass pro Prüfling höchstens eine MEP existiert.
--
-- `ihk_veranlasst` = 1: Die MEP wurde auf Veranlassung der IHK angesetzt,
-- obwohl sie für das Bestehen in diesem Termin NICHT den Ausschlag geben kann.
-- Sie dient der Anrechnung des Bereichs bei einer späteren Wiederholung; dann
-- ist jeder schriftliche Bereich < ausreichend wählbar. 0 = reguläre MEP.
--
-- `protokoll` ist die alte Ablage der Protokoll-Zeilen (JSON-Liste). Die Zeilen
-- liegen jetzt in mep_zeile; die Spalte bleibt als Rückfalloption erhalten und
-- wird bei jeder Änderung mitgeschrieben (wie beim Fachgespräch).
CREATE TABLE IF NOT EXISTS mep_bewertung (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pruefling_id INTEGER NOT NULL REFERENCES pruefling(id) ON DELETE CASCADE,
  teilgebiet TEXT NOT NULL,
  protokoll TEXT,                    -- Spiegel der Zeilen als JSON (Rückfalloption)
  ihk_veranlasst INTEGER NOT NULL DEFAULT 0,
  UNIQUE(pruefling_id)
);

-- Protokoll-Zeilen der MEp: Aufbau und Bedeutung der Spalten wie
-- fachgespraech_zeile. Eine MEp hat nur eine Zeilenliste; `kriterium_key` ist
-- deshalb immer 'mep'. Zeilen gibt es nur, solange der Prüfling einen
-- Datensatz in mep_bewertung hat (er trägt den gewählten Bereich).
CREATE TABLE IF NOT EXISTS mep_zeile (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pruefling_id INTEGER NOT NULL REFERENCES pruefling(id) ON DELETE CASCADE,
  kriterium_key TEXT NOT NULL DEFAULT 'mep',
  position INTEGER NOT NULL,
  thema TEXT NOT NULL DEFAULT '',
  begruendung TEXT NOT NULL DEFAULT '',
  skala TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1,
  thema_version INTEGER NOT NULL DEFAULT 1,
  begruendung_version INTEGER NOT NULL DEFAULT 1,
  skala_version INTEGER NOT NULL DEFAULT 1,
  geaendert_von INTEGER REFERENCES user(id) ON DELETE SET NULL,
  geaendert_am TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_mep_zeile_bereich
  ON mep_zeile(pruefling_id, kriterium_key, position, id);
