const { runBackup } = require("./index.js");

runBackup().catch((error) => {
  console.error("Error running backup:", error);
  process.exitCode = 1;
});
