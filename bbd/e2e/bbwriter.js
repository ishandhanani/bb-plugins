// Writes to a bb.db the way bb-app 0.46 does: better-sqlite3 with bb's
// connection pragmas, small frequent transactions, the incremental vacuum
// and, halfway through, bb's compactDatabase (TRUNCATE checkpoint, VACUUM,
// TRUNCATE) with bb's 100 ms maintenance busy timeout.
//   BETTER_SQLITE3=/path/to/node_modules/better-sqlite3 node bbwriter.js DB SECONDS
const Database = require(process.env.BETTER_SQLITE3);
const [path, seconds] = process.argv.slice(2);
const db = new Database(path);
db.pragma("auto_vacuum = INCREMENTAL");
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");
db.pragma("synchronous = NORMAL");
db.pragma("busy_timeout = 5000");
db.exec("CREATE TABLE IF NOT EXISTS lt_test(id INTEGER PRIMARY KEY, payload BLOB, ts INTEGER)");

// Roughly an agent turn streaming events: a few KB per transaction.
const ins = db.prepare("INSERT INTO lt_test(payload, ts) VALUES (randomblob(2000), ?)");
const upd = db.prepare("UPDATE lt_test SET ts = ts + 1 WHERE id = (SELECT max(id) FROM lt_test) - (? % 50)");
const del = db.prepare("DELETE FROM lt_test WHERE id % 13 = 0 AND ts < ? - 200");
const touch = db.prepare("UPDATE threads SET updated_at = updated_at + 1 WHERE rowid IN (SELECT rowid FROM threads ORDER BY random() LIMIT 5)");
const tx = db.transaction((i) => {
  for (let k = 0; k < 5; k++) ins.run(i);
  upd.run(i);
  del.run(i);
  touch.run();
});
const maintenance = (fn) => {
  db.pragma("busy_timeout = 100");
  try { return fn(); } finally { db.pragma("busy_timeout = 5000"); }
};
const walSize = () => { try { return require("fs").statSync(path + "-wal").size; } catch { return 0; } };

const end = Date.now() + seconds * 1000;
const half = Date.now() + (seconds * 1000) / 2;
let i = 0, compacted = false, busy = 0, worst = 0;
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
while (Date.now() < end) {
  i++;
  const t = Date.now();
  try {
    tx(i);
  } catch (e) {
    // bb would surface this as a failed write; count it and go on.
    if (e.code !== "SQLITE_BUSY") throw e;
    busy++;
    console.log(`write ${i} failed after ${Date.now() - t} ms: ${e.message}; wal ${walSize()} bytes`);
  }
  worst = Math.max(worst, Date.now() - t);
  if (i % 10 === 0) {
    maintenance(() => {
      // bb's incremental vacuum; with a 100 ms busy timeout it may lose to
      // the read snapshot bbd holds during its sqlite_dbpage scan, which
      // bb tolerates.
      try {
        db.pragma("wal_checkpoint(PASSIVE)");
        db.pragma("incremental_vacuum(200)");
        db.pragma("wal_checkpoint(PASSIVE)");
      } catch (e) {
        if (e.code !== "SQLITE_BUSY") throw e;
      }
    });
  }
  if (!compacted && Date.now() >= half) {
    compacted = true;
    const t0 = Date.now();
    console.log(`compacting at write ${i}; wal ${walSize()} bytes`);
    try {
      maintenance(() => {
        db.exec("PRAGMA auto_vacuum = INCREMENTAL");
        console.log("checkpoint(TRUNCATE) ->", JSON.stringify(db.pragma("wal_checkpoint(TRUNCATE)")));
        db.exec("VACUUM");
        console.log("checkpoint(TRUNCATE) ->", JSON.stringify(db.pragma("wal_checkpoint(TRUNCATE)")));
      });
      console.log(`compaction ok in ${Date.now() - t0} ms; wal ${walSize()} bytes`);
    } catch (e) {
      // bb catches and logs this too.
      console.log(`compaction failed after ${Date.now() - t0} ms: ${e.message}`);
    }
  }
  sleep(20);
}
console.log(`wrote ${i} transactions, ${busy} failed with SQLITE_BUSY, slowest ${worst} ms; lt_test rows ${db.prepare("SELECT count(*) AS n FROM lt_test").get().n}; wal ${walSize()} bytes`);
db.close();
