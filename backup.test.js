const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const completeDump = "SELECT 1;\n-- Dump completed on 2026-12-18 12:00:00\n";
const backupClock = `
  const RealDate = Date;
  global.Date = class extends RealDate {
    constructor(...args) {
      super(...(args.length ? args : [2026, 11, 18, 12]));
    }
  };

  const originalSetTimeout = setTimeout;
  global.setTimeout = (callback, delay, ...args) =>
    originalSetTimeout(callback, delay === 60_000 ? 0 : delay, ...args);

`;

function createFixture(t, uploadMode = "rclone") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "backuper-test-"));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));

  const backups = path.join(root, "backups");
  const binaries = path.join(root, "bin");
  const uploads = path.join(root, "uploads.jsonl");
  fs.mkdirSync(backups);
  fs.mkdirSync(binaries);
  fs.writeFileSync(uploads, "");
  fs.copyFileSync(path.join(__dirname, "index.js"), path.join(root, "index.js"));
  fs.copyFileSync(path.join(__dirname, "test.js"), path.join(root, "test.js"));
  fs.writeFileSync(path.join(root, "clock.js"), backupClock);

  const folders = ["reports", "media"].map((name) => {
    const source = path.join(root, `${name} source`);
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, "backup.txt"), name);
    return { name, path: source };
  });
  const config = {
    user: "user",
    password: "password",
    host: "localhost",
    port: "3306",
    database: "database",
    cron: "0 0 * * *",
    loopMode: "DAILY",
    uploadMode,
    rclone: { name: "drive", path: "sos-cape" },
    folders,
  };
  fs.writeFileSync(path.join(root, "config.js"), `module.exports = ${JSON.stringify({ config })};\n`);

  fs.writeFileSync(path.join(binaries, "mysqldump"), `#!/usr/bin/env node
    if (process.env.TEST_DUMP_FAILURE === '1') {
      process.stdout.write('partial dump\\n');
      process.exitCode = 1;
    } else {
      process.stdout.write(${JSON.stringify(completeDump)});
    }
  `, { mode: 0o755 });

  fs.writeFileSync(path.join(binaries, "rclone"), `#!/usr/bin/env node
    const fs = require('node:fs');
    const path = require('node:path');
    const [command, source, target] = process.argv.slice(2);
    const file = path.basename(source);
    const dump = file.endsWith('.sql');
    const contents = dump ? fs.readFileSync(source, 'utf8') : undefined;
    fs.appendFileSync(process.env.TEST_UPLOAD_LOG, JSON.stringify({ command, file, target, contents }) + '\\n');
    if (dump && process.env.TEST_DUMP_RATE_LIMIT === '1') {
      console.error('403 rateLimitExceeded');
      process.exitCode = 1;
    }
  `, { mode: 0o755 });

  return {
    backups,
    folders,
    run(options = {}) {
      const result = spawnSync(process.execPath, ["--require", "./clock.js", "test.js"], {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: [binaries, path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
          TEST_UPLOAD_LOG: uploads,
          TEST_DUMP_FAILURE: options.dumpFailure ? "1" : "0",
          TEST_DUMP_RATE_LIMIT: options.rateLimit ? "1" : "0",
        },
        timeout: 10_000,
      });
      if (result.error) {
        throw result.error;
      }
      return result;
    },
    uploads() {
      return fs.readFileSync(uploads, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    },
  };
}

test("a Drive rate limit keeps the newest dump while both ZIPs are still uploaded", (t) => {
  const fixture = createFixture(t);
  for (const file of ["database_17.sql", "reports_17.zip", "media_17.zip", "reports_extra_17.zip", "reports_99.zip"]) {
    fs.writeFileSync(path.join(fixture.backups, file), "previous backup");
  }

  const result = fixture.run({ rateLimit: true });

  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /403 rateLimitExceeded/);
  assert.deepEqual(fixture.uploads().map(({ command, target }) => [command, target]), [
    ["copyto", "drive:sos-cape/database_18.sql"],
    ["copyto", "drive:sos-cape/database_18.sql"],
    ["copyto", "drive:sos-cape/database_18.sql"],
    ["copyto", "drive:sos-cape/reports_18.zip"],
    ["copyto", "drive:sos-cape/media_18.zip"],
  ]);
  assert.deepEqual(fs.readdirSync(fixture.backups).sort(), ["database_18.sql", "reports_99.zip", "reports_extra_17.zip"]);
  assert.equal(fs.readFileSync(path.join(fixture.backups, "database_18.sql"), "utf8"), completeDump);
});

test("a failed dump preserves and queues the most recent pending dump by modification time", (t) => {
  const fixture = createFixture(t);
  const older = path.join(fixture.backups, "database_31.sql");
  const latest = path.join(fixture.backups, "database_18.sql");
  fs.writeFileSync(older, completeDump.replace("SELECT 1;", "SELECT 2;"));
  fs.writeFileSync(latest, completeDump);
  fs.utimesSync(older, 1_766_000_000, 1_766_000_000);
  fs.utimesSync(latest, 1_767_000_000, 1_767_000_000);

  const result = fixture.run({ dumpFailure: true, rateLimit: true });

  assert.equal(result.status, 1, result.stdout + result.stderr);
  const uploads = fixture.uploads();
  assert.deepEqual(uploads.map(({ file }) => file), [
    "database_18.sql", "database_18.sql", "database_18.sql", "reports_18.zip", "media_18.zip",
  ]);
  assert.equal(uploads[0].contents, completeDump);
  assert.equal(fs.readFileSync(latest, "utf8"), completeDump);

  const retry = fixture.run({ dumpFailure: true });
  assert.equal(retry.status, 1, retry.stdout + retry.stderr);
  assert.deepEqual(fixture.uploads().slice(uploads.length).map(({ file }) => file), [
    "database_18.sql", "reports_18.zip", "media_18.zip",
  ]);
  assert.deepEqual(fs.readdirSync(fixture.backups), []);
});

test("local-only backups retain previous slots and replace the ZIP in the current slot", (t) => {
  const fixture = createFixture(t, "none");
  const previous = path.join(fixture.backups, "reports_17.zip");
  const obsolete = path.join(fixture.folders[0].path, "obsolete.txt");
  const current = path.join(fixture.backups, "reports_18.zip");
  fs.writeFileSync(previous, "previous backup");
  fs.writeFileSync(obsolete, "old content");

  const first = fixture.run();
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.match(execFileSync("unzip", ["-Z1", current], { encoding: "utf8" }), /obsolete\.txt/);

  fs.unlinkSync(obsolete);
  const second = fixture.run();
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.equal(execFileSync("unzip", ["-Z1", current], { encoding: "utf8" }).trim(), "backup.txt");
  assert.equal(fs.readFileSync(previous, "utf8"), "previous backup");
  assert.deepEqual(fixture.uploads(), []);
});
