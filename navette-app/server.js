
// server.js
// Minimal API for Navettes (dynamic) — Node.js + Express + better-sqlite3
// Run: npm init -y && npm i express cors better-sqlite3 && node server.js
// DB file: navettes.db (auto-created)

const express = require("express");
const cors = require("cors");
const Database = require("better-sqlite3");
const path = require("path");

const app = express();
app.use(cors());
app.use(express.json());

const DB_PATH = process.env.DB_PATH || path.join(process.cwd(), "navettes.db");
const db = new Database(DB_PATH);

// ---- DB init
db.exec(`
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
`);

// Helpers
function getNow() { return Date.now(); }
function cryptoId(len = 16) {
  const chars = "abcdef0123456789";
  let s = "";
  for (let i = 0; i < len; i++) s += chars[Math.floor(Math.random()*chars.length)];
  return s;
}
function readConfig() {
  const row = db.prepare("SELECT value FROM meta WHERE key = 'config_json'").get();
  if (!row) return null;
  try { return JSON.parse(row.value); } catch { return null; }
}
function writeConfig(cfg) {
  const value = JSON.stringify(cfg || {}, null, 2);
  db.prepare("INSERT INTO meta(key,value) VALUES('config_json', @value) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run({ value });
}

// Default config if empty
if (!readConfig()) {
  const defaultCfg = {
    lines: [{
      id:"L-MTP-CENTRE",
      name:"Montpellier Centre ↔ Millénaire",
      capacity:30,
      durationMin:20,
      days:[1,2,3,4,5],
      serviceWindows:[{start:"08:00",end:"11:00",everyMin:30},{start:"16:00",end:"20:00",everyMin:30}],
      stops:["Gare St-Roch","Comédie","Antigone","Millénaire"],
      vehicles:[{id:"BUS-01", name:"Navette 01", plate:"AB-123-CD"}],
      assignedDriverIds:["DRV001"]
    }],
    drivers: [
      {id:"DRV001", name:"Chauffeur Démo"},
      {id:"DRV002", name:"Chauffeur 2"}
    ]
  };
  writeConfig(defaultCfg);
}

// Utils used by server to compute slots
function timeToMinutes(t){ const [h,m] = t.split(":").map(Number); return h*60+m; }
function minutesToTime(min){ const hh = String(Math.floor(min/60)).padStart(2,"0"); const mm = String(min%60).padStart(2,"0"); return `${hh}:${mm}`; }
function dayOfWeekISO(dateISO){ const d=new Date(dateISO+"T00:00:00"); const js=d.getDay(); return js===0?7:js; }
function slotIdOf({dateISO,lineId,fromStop,toStop,time,vehicleId}){ return `${dateISO}_${lineId}_${vehicleId||'V'}_${fromStop}_${toStop}_${time}`.replace(/\s+/g,'-'); }

function genShuttlesForDate(dateISO, linesFilter = null) {
  const cfg = readConfig();
  const dow = dayOfWeekISO(dateISO);
  const out = [];
  const lines = linesFilter ? cfg.lines.filter(l => linesFilter.includes(l.id)) : cfg.lines;
  for (const line of lines) {
    if (!line.days.includes(dow)) continue;
    const vehicles = Array.isArray(line.vehicles)&&line.vehicles.length? line.vehicles : [{id:"VIRT", name:"Navette"}];
    for (const win of (line.serviceWindows||[])) {
      const startM = timeToMinutes(win.start), endM = timeToMinutes(win.end);
      for (let m = startM; m <= endM; m += (win.everyMin||30)) {
        const time = minutesToTime(m);
        for (let i=0; i<line.stops.length-1; i++) {
          const fromStop=line.stops[i], toStop=line.stops[i+1];
          for (const v of vehicles) {
            out.push({
              dateISO, lineId: line.id, lineName: line.name,
              fromStop, toStop, time, capacity: line.capacity, durationMin: line.durationMin,
              vehicleId: v.id, vehicleName: v.name
            });
          }
        }
      }
    }
  }
  return out;
}
function countForSlot(slotId){
  const r = db.prepare("SELECT COUNT(1) as c FROM bookings WHERE id LIKE @slotId || '%' OR slotId = @slotId").get({ slotId });
  // Legacy safeguard: old versions might save slotId as bookings.id prefix. We keep compatibility.
  return r?.c || 0;
}

// API

// Health
app.get("/api/health", (req,res)=> res.json({ ok:true }));

// Config (lines, drivers)
app.get("/api/config", (req,res)=>{
  const cfg = readConfig() || { lines: [], drivers: [] };
  res.json(cfg);
});
app.put("/api/config", (req,res)=>{
  const cfg = req.body;
  if (!cfg || !Array.isArray(cfg.lines) || !Array.isArray(cfg.drivers)) {
    return res.status(400).json({ error: "Invalid config payload" });
  }
  writeConfig(cfg);
  res.json({ ok: true });
});

// Shuttles for a date (computed from config)
app.get("/api/shuttles", (req,res)=>{
  const dateISO = req.query.date;
  if (!dateISO) return res.status(400).json({ error: "Missing date (YYYY-MM-DD)" });
  const linesFilter = req.query.lines ? String(req.query.lines).split(",") : null;
  const list = genShuttlesForDate(dateISO, linesFilter).map(it => {
    const slotId = slotIdOf({ dateISO: it.dateISO, lineId: it.lineId, fromStop: it.fromStop, toStop: it.toStop, time: it.time, vehicleId: it.vehicleId });
    const reserved = db.prepare("SELECT COUNT(1) as c FROM bookings WHERE dateISO=@d AND time=@t AND lineId=@l AND fromStop=@f AND toStop=@o AND vehicleId IS @v")
      .get({ d: it.dateISO, t: it.time, l: it.lineId, f: it.fromStop, o: it.toStop, v: it.vehicleId||null }).c;
    return { ...it, slotId, reserved };
  });
  res.json(list);
});

// Bookings
app.get("/api/bookings", (req,res)=>{
  const dateISO = req.query.date;
  let rows;
  if (dateISO) {
    rows = db.prepare("SELECT *, (dateISO||'_'||lineId||'_'||coalesce(vehicleId,'V')||'_'||fromStop||'_'||toStop||'_'||time) as slotId FROM bookings WHERE dateISO=@d ORDER BY time ASC").all({ d: dateISO });
  } else {
    rows = db.prepare("SELECT *, (dateISO||'_'||lineId||'_'||coalesce(vehicleId,'V')||'_'||fromStop||'_'||toStop||'_'||time) as slotId FROM bookings ORDER BY dateISO ASC, time ASC").all();
  }
  res.json(rows);
});
app.post("/api/bookings", (req,res)=>{
  const b = req.body;
  const required = ["dateISO","time","from","to","lineId","lineName","capacity","vehicleId","vehicleName","userName"];
  for (const k of required) if (!(k in b)) return res.status(400).json({ error:`Missing field: ${k}` });

  const slotId = `${b.dateISO}_${b.lineId}_${b.vehicleId||'V'}_${b.from}_${b.to}_${b.time}`.replace(/\s+/g,'-');

  // current reserved
  const reserved = db.prepare("SELECT COUNT(1) as c FROM bookings WHERE dateISO=@d AND time=@t AND lineId=@l AND fromStop=@f AND toStop=@o AND vehicleId IS @v")
    .get({ d: b.dateISO, t: b.time, l: b.lineId, f: b.from, o: b.to, v: b.vehicleId||null }).c;
  if (reserved >= Number(b.capacity||0)) return res.status(409).json({ error: "Slot full" });

  // prevent duplicate same user on same slot
  const dupe = db.prepare("SELECT 1 FROM bookings WHERE dateISO=@d AND time=@t AND lineId=@l AND fromStop=@f AND toStop=@o AND userName=@u AND vehicleId IS @v LIMIT 1")
    .get({ d: b.dateISO, t: b.time, l: b.lineId, f: b.from, o: b.to, u: b.userName, v: b.vehicleId||null });
  if (dupe) return res.status(409).json({ error: "Already booked" });

  const id = slotId + "_" + cryptoId(6);
  db.prepare(`INSERT INTO bookings (id,dateISO,time,lineId,lineName,fromStop,toStop,vehicleId,vehicleName,userName,createdAt)
              VALUES (@id,@dateISO,@time,@lineId,@lineName,@from,@to,@vehicleId,@vehicleName,@userName,@createdAt)`)
    .run({ id, dateISO:b.dateISO, time:b.time, lineId:b.lineId, lineName:b.lineName, from:b.from, to:b.to, vehicleId:b.vehicleId||null, vehicleName:b.vehicleName||null, userName:b.userName, createdAt: getNow() });

  res.json({ ok:true, id });
});
app.delete("/api/bookings/:id", (req,res)=>{
  const id = req.params.id;
  const r = db.prepare("DELETE FROM bookings WHERE id=@id").run({ id });
  res.json({ ok: true, deleted: r.changes });
});

// Drivers convenience endpoints
app.get("/api/drivers", (req,res)=>{
  const cfg = readConfig(); res.json(cfg.drivers || []);
});
app.post("/api/drivers", (req,res)=>{
  const { id, name } = req.body || {};
  if (!id || !name) return res.status(400).json({ error: "Missing id or name" });
  const cfg = readConfig(); cfg.drivers = cfg.drivers || [];
  if (cfg.drivers.find(d => d.id === id)) return res.status(409).json({ error: "Driver id exists" });
  cfg.drivers.push({ id, name }); writeConfig(cfg);
  res.json({ ok:true });
});
app.delete("/api/drivers/:id", (req,res)=>{
  const id = req.params.id;
  const cfg = readConfig(); cfg.drivers = (cfg.drivers||[]).filter(d => d.id !== id);
  // also remove assignments
  cfg.lines = (cfg.lines||[]).map(l => ({ ...l, assignedDriverIds: (l.assignedDriverIds||[]).filter(x => x !== id) }));
  writeConfig(cfg);
  res.json({ ok: true });
});

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => console.log(`Navettes API running on http://localhost:${PORT}`));
