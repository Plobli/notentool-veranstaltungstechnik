const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { slugify, eindeutigerSlug } = require('./lib/slug');
const { fachgespraechZeilen, mepZeilen } = require('./lib/protokoll-zeilen');

let dbInstance = null;

function getDb() {
  if (dbInstance) return dbInstance;
  const dbPath = process.env.DB_PATH || './data/pruefung.sqlite';
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  dbInstance = new Database(dbPath);
  dbInstance.pragma('journal_mode = WAL');
  dbInstance.pragma('foreign_keys = ON');
  const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  dbInstance.exec(schema);
  migriere(dbInstance);
  return dbInstance;
}

// Ergänzt Spalten, die per CREATE TABLE IF NOT EXISTS nicht mehr an bestehende
// Tabellen kommen, und füllt sie für Alt-Zeilen. Idempotent.
function migriere(db) {
  const spalten = db.prepare('PRAGMA table_info(pruefungstermin)').all().map((c) => c.name);
  if (!spalten.includes('art')) {
    db.exec("ALTER TABLE pruefungstermin ADD COLUMN art TEXT NOT NULL DEFAULT 'abschluss'");
  }
  if (!spalten.includes('slug')) {
    db.exec('ALTER TABLE pruefungstermin ADD COLUMN slug TEXT');
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_pruefungstermin_slug ON pruefungstermin(slug)');
  }
  // Slugs für Zeilen ohne Slug nachtragen.
  const ohneSlug = db.prepare('SELECT id, name FROM pruefungstermin WHERE slug IS NULL OR slug = ?').all('');
  if (ohneSlug.length) {
    const vergebene = new Set(
      db.prepare('SELECT slug FROM pruefungstermin WHERE slug IS NOT NULL AND slug != ?').all('').map((r) => r.slug)
    );
    const setzeSlug = db.prepare('UPDATE pruefungstermin SET slug = ? WHERE id = ?');
    for (const t of ohneSlug) {
      const slug = eindeutigerSlug(slugify(t.name), vergebene);
      vergebene.add(slug);
      setzeSlug.run(slug, t.id);
    }
  }

  // Sichtbarkeits-Schalter für fremde Einzelbewertungen.
  if (!spalten.includes('einsicht_fremd')) {
    db.exec('ALTER TABLE pruefungstermin ADD COLUMN einsicht_fremd INTEGER NOT NULL DEFAULT 0');
  }

  // Finalisierungs-Flag je Prüfling.
  const prSpalten = db.prepare('PRAGMA table_info(pruefling)').all().map((c) => c.name);
  if (!prSpalten.includes('schriftlich_finalisiert')) {
    db.exec('ALTER TABLE pruefling ADD COLUMN schriftlich_finalisiert INTEGER NOT NULL DEFAULT 0');
  }
  // Wiederholer: Verweis auf den Ursprungs-Prüfling im Vortermin.
  if (!prSpalten.includes('wiederholt_von')) {
    db.exec('ALTER TABLE pruefling ADD COLUMN wiederholt_von INTEGER REFERENCES pruefling(id) ON DELETE SET NULL');
  }
  // Schriftlich bestanden ohne bekannte Punkte (siehe schema.sql).
  if (!prSpalten.includes('schriftlich_ohne_punkte')) {
    db.exec('ALTER TABLE pruefling ADD COLUMN schriftlich_ohne_punkte INTEGER NOT NULL DEFAULT 0');
  }

  // schriftlich_punkt prüfer-getrennt machen: alte Zeilen (gemeinsamer Bogen)
  // werden zum finalen Bogen (pruefer_id = NULL). Nur nötig, solange die
  // pruefer_id-Spalte fehlt.
  const spSpalten = db.prepare('PRAGMA table_info(schriftlich_punkt)').all().map((c) => c.name);
  if (spSpalten.length && !spSpalten.includes('pruefer_id')) {
    db.exec(`
      CREATE TABLE schriftlich_punkt_neu (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        pruefling_id INTEGER NOT NULL REFERENCES pruefling(id) ON DELETE CASCADE,
        pruefer_id INTEGER REFERENCES user(id) ON DELETE CASCADE,
        teilgebiet TEXT NOT NULL,
        feld TEXT NOT NULL,
        punkte REAL,
        gestrichen INTEGER NOT NULL DEFAULT 0,
        UNIQUE(pruefling_id, pruefer_id, teilgebiet, feld)
      );
      INSERT INTO schriftlich_punkt_neu (id, pruefling_id, pruefer_id, teilgebiet, feld, punkte, gestrichen)
        SELECT id, pruefling_id, NULL, teilgebiet, feld, punkte, gestrichen FROM schriftlich_punkt;
      DROP TABLE schriftlich_punkt;
      ALTER TABLE schriftlich_punkt_neu RENAME TO schriftlich_punkt;
    `);
  }

  // Mehrfachnutzbare Einladungscodes (z.B. für eine WhatsApp-Gruppe): Limit
  // statt starrem Einmalgebrauch. Alt-Zeilen sind bereits einmal genutzt,
  // wenn verbraucht_am gesetzt ist – dafür genutzt_anzahl entsprechend füllen.
  const eiSpalten = db.prepare('PRAGMA table_info(einladung)').all().map((c) => c.name);
  if (!eiSpalten.includes('max_nutzungen')) {
    db.exec('ALTER TABLE einladung ADD COLUMN max_nutzungen INTEGER NOT NULL DEFAULT 1');
  }
  if (!eiSpalten.includes('genutzt_anzahl')) {
    db.exec('ALTER TABLE einladung ADD COLUMN genutzt_anzahl INTEGER NOT NULL DEFAULT 0');
    db.exec("UPDATE einladung SET genutzt_anzahl = 1 WHERE verbraucht_am IS NOT NULL");
  }

  // MEP auf Veranlassung der IHK (siehe schema.sql). Alt-Zeilen sind reguläre
  // MEPs und behalten durch den Default 0 ihre Bedeutung.
  const mepSpalten = db.prepare('PRAGMA table_info(mep_bewertung)').all().map((c) => c.name);
  if (mepSpalten.length && !mepSpalten.includes('ihk_veranlasst')) {
    db.exec('ALTER TABLE mep_bewertung ADD COLUMN ihk_veranlasst INTEGER NOT NULL DEFAULT 0');
  }

  // Versionszähler des manuellen Punkte-Overrides (für die gleichzeitige
  // Bearbeitung des Fachgesprächsbogens). Alt-Zeilen starten bei 0.
  const fgSpalten = db.prepare('PRAGMA table_info(fachgespraech_bewertung)').all().map((c) => c.name);
  if (fgSpalten.length && !fgSpalten.includes('punkte_version')) {
    db.exec('ALTER TABLE fachgespraech_bewertung ADD COLUMN punkte_version INTEGER NOT NULL DEFAULT 0');
  }

  // Protokoll-Zeilen: aus der alten JSON-Spalte in die Zeilentabelle
  // übernehmen, wo beide voneinander abweichen (erster Start nach der
  // Umstellung oder nach einem Zurückrollen). Die JSON-Spalte bleibt erhalten.
  meldeUebernahme('Fachgespräch', fachgespraechZeilen.gleicheAb(db));
  meldeUebernahme('MEp', mepZeilen.gleicheAb(db));

  // Partieller Unique-Index für den finalen Bogen: garantiert genau eine
  // finale Zeile je (Prüfling, Teilgebiet, Feld) trotz NULL-Semantik von UNIQUE,
  // und macht ON CONFLICT beim finalen Upsert nutzbar.
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_schriftlich_final
           ON schriftlich_punkt(pruefling_id, teilgebiet, feld)
           WHERE pruefer_id IS NULL`);
  // Analog für Einzelbögen (pruefer_id gesetzt).
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_schriftlich_pruefer
           ON schriftlich_punkt(pruefling_id, pruefer_id, teilgebiet, feld)
           WHERE pruefer_id IS NOT NULL`);
}

// Protokolliert, wenn beim Start Protokoll-Zeilen aus der alten JSON-Spalte
// übernommen wurden – das soll nachvollziehbar sein (echte Prüfungsdaten).
function meldeUebernahme(bogen, uebernommen) {
  if (!uebernommen.length) return;
  const zeilen = uebernommen.reduce((summe, u) => summe + u.nachher, 0);
  console.log(
    `Protokoll-Zeilen (${bogen}): ${uebernommen.length} Bereich(e) mit ${zeilen} Zeile(n) ` +
      'aus der alten JSON-Spalte übernommen.'
  );
}

function closeDb() {
  if (dbInstance) {
    dbInstance.close();
    dbInstance = null;
  }
}

module.exports = { getDb, closeDb };
