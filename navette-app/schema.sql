
-- schema.sql (optional reference; server.js creates tables automatically)
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT
);
CREATE TABLE IF NOT EXISTS bookings (
  id TEXT PRIMARY KEY,
  dateISO TEXT NOT NULL,
  time TEXT NOT NULL,
  lineId TEXT NOT NULL,
  lineName TEXT NOT NULL,
  fromStop TEXT NOT NULL,
  toStop TEXT NOT NULL,
  vehicleId TEXT,
  vehicleName TEXT,
  userName TEXT NOT NULL,
  createdAt INTEGER NOT NULL
);
