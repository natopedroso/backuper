const assert = require("node:assert/strict");
const test = require("node:test");
const { getInstanceName } = require("./install");

test("separate installation directories get distinct, stable Supervisor names", () => {
  const first = getInstanceName("/var/backuper");
  const second = getInstanceName("/opt/backuper");

  assert.match(first, /^backuper-backuper-[a-f0-9]{12}$/);
  assert.notEqual(first, second);
  assert.equal(first, getInstanceName("/var/backuper"));
});

test("legacy instance is reused only for its own directory", () => {
  const legacyConfig = "[program:backuper]\ndirectory=/var/backuper\ncommand=node index.js\n";

  assert.equal(getInstanceName("/var/backuper", legacyConfig), "backuper");
  assert.notEqual(getInstanceName("/opt/backuper", legacyConfig), "backuper");
});
