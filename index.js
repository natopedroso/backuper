const { exec } = require("child_process");
const fs = require("fs");
const path = require("path");
const { promisify } = require("util");

const UPLOAD_MAX_ATTEMPTS = 3;
const UPLOAD_RETRY_DELAY_MS = 60 * 1000;
const execCommand = promisify(exec);
const backupsDirectory = path.join(__dirname, "backups");
const config = require("./config.js").config;
const ignoreFile = path.join(__dirname, ".ignore");

let runningBackup;

if (require.main === module) {
  const cron = require("node-cron");
  cron.schedule(config.cron, () => {
    if (runningBackup) {
      console.log("Skipping scheduled backup because the previous run is still active.");
      return;
    }

    runBackup().catch((error) => console.error("Error running backup:", error));
  });
}

function runBackup() {
  if (!runningBackup) {
    runningBackup = runBackupOnce().finally(() => {
      runningBackup = undefined;
    });
  }
  return runningBackup;
}

async function runBackupOnce() {
  console.log("Starting backup.");
  const slot = getBackupSlot();
  const failures = [];
  const createdFiles = new Set();

  try {
    for (const filePath of await foldersBackUps(slot, failures)) {
      createdFiles.add(filePath);
    }
  } catch (error) {
    failures.push(error);
  }

  try {
    createdFiles.add(await databaseBackUp(slot));
  } catch (error) {
    failures.push(error);
  }

  const upload = getUploadMethod();
  if (upload) {
    try {
      const pendingFiles = await collectPendingBackups(createdFiles, slot);
      await upload([...pendingFiles.keys()], async (filePath) => {
        for (const olderFile of pendingFiles.get(filePath)) {
          await removeLocalBackupFile(olderFile);
        }
        await removeLocalBackupFile(filePath);
      });
    } catch (error) {
      failures.push(error);
    }
  } else {
    console.log("Upload skipped (uploadMode=none or incomplete upload config).");
  }

  if (failures.length > 0) {
    throw new AggregateError(failures, "Backup finished with errors.");
  }
}

function getUploadMethod() {
  if (config.uploadMode === "rclone" && config.rclone?.name) {
    return rcloneSync;
  }
  if (config.uploadMode === "ftp-curl" && config.ftpCurl?.host && config.ftpCurl?.user) {
    return ftpCurlUpload;
  }
}

function getBackupSlot() {
  const now = new Date();
  if (config.loopMode === "DAILY") {
    return now.getDate();
  }
  if (config.loopMode === "WEEKLY") {
    return now.getDay() + 1;
  }
  return now.getMonth() + 1;
}

async function foldersBackUps(slot = getBackupSlot(), failures = []) {
  const ignorePatterns = buildZipIgnorePatterns(loadProjectIgnorePatterns());
  const ignoreArgs = ignorePatterns.map((pattern) => `-x ${shellQuote(pattern)}`).join(" ");
  const createdFiles = [];

  for (const folder of config.folders || []) {
    try {
      console.log(`Creating backup for folder: ${folder.path}`);
      const fileName = `${folder.name}_${slot}.zip`;
      const filePath = await createLocalBackup(fileName, async (tempFile) => {
        const command = `cd ${shellQuote(folder.path)} && zip -rq ${shellQuote(tempFile)} . ${ignoreArgs}`;
        await runCommand(command, `Folder backup ${fileName}`);
      });
      createdFiles.push(filePath);
    } catch (error) {
      failures.push(error);
      console.error("Error creating folder backup:", error);
    }
  }

  return createdFiles;
}

function loadProjectIgnorePatterns() {
  if (!fs.existsSync(ignoreFile)) {
    return [];
  }

  return fs
    .readFileSync(ignoreFile, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
}

function buildZipIgnorePatterns(rawPatterns) {
  const unique = new Set();

  for (const rawPattern of rawPatterns) {
    const normalized = String(rawPattern || "")
      .replace(/\\/g, "/")
      .replace(/^\.\//, "")
      .trim();

    if (!normalized) {
      continue;
    }

    unique.add(normalized);
    unique.add(`*/${normalized}`);

    if (!normalized.endsWith("/*")) {
      unique.add(`${normalized}/*`);
      unique.add(`*/${normalized}/*`);
    }
  }

  return [...unique];
}

async function databaseBackUp(slot = getBackupSlot()) {
  const fileName = `${config.database}_${slot}.sql`;
  return createLocalBackup(fileName, async (tempFile) => {
    const command = [
      "mysqldump",
      `--user=${shellQuote(config.user)}`,
      `--password=${shellQuote(config.password)}`,
      `--host=${shellQuote(config.host)}`,
      `--port=${shellQuote(config.port)}`,
      shellQuote(config.database),
      ">",
      shellQuote(tempFile),
    ].join(" ");
    await runCommand(command, `Database backup ${fileName}`);
  });
}

async function createLocalBackup(fileName, generate) {
  if (path.basename(fileName) !== fileName) {
    throw new Error(`Invalid backup filename: ${fileName}`);
  }

  await fs.promises.mkdir(backupsDirectory, { recursive: true });
  const tempDirectory = await fs.promises.mkdtemp(path.join(backupsDirectory, ".backup-"));
  const tempFile = path.join(tempDirectory, fileName);
  const finalFile = path.join(backupsDirectory, fileName);

  try {
    await generate(tempFile);
    if ((await fs.promises.stat(tempFile)).size === 0) {
      throw new Error(`Backup file is empty: ${fileName}`);
    }
    await fs.promises.rename(tempFile, finalFile);
    console.log(`Backup created successfully: ${fileName}`);
    return finalFile;
  } finally {
    await fs.promises.rm(tempDirectory, { recursive: true, force: true }).catch((error) => {
      console.error(`Error removing temporary backup directory ${tempDirectory}:`, error);
    });
  }
}

async function collectPendingBackups(createdFiles, slot) {
  const entries = await fs.promises.readdir(backupsDirectory, { withFileTypes: true });
  const sources = [
    { name: config.database, extension: ".sql" },
    ...(config.folders || []).map(({ name }) => ({ name, extension: ".zip" })),
  ];
  const pendingFiles = new Map();

  for (const { name, extension } of sources) {
    const prefix = `${name}_`;
    const candidates = entries
      .filter((entry) => isBackupFile(entry, prefix, extension))
      .map((entry) => path.join(backupsDirectory, entry.name));
    const currentFile = path.join(backupsDirectory, `${prefix}${slot}${extension}`);

    if (createdFiles.has(currentFile)) {
      for (const olderFile of candidates) {
        if (olderFile !== currentFile) {
          await removeLocalBackupFile(olderFile);
        }
      }
      pendingFiles.set(currentFile, []);
    } else {
      const previousFile = await newestPendingBackup(candidates);
      if (previousFile) {
        console.log(`Retrying pending backup: ${path.basename(previousFile)}`);
        pendingFiles.set(previousFile, candidates.filter((filePath) => filePath !== previousFile));
      }
    }
  }

  return pendingFiles;
}

function isBackupFile(entry, prefix, extension) {
  if (!entry.isFile() || !entry.name.startsWith(prefix) || !entry.name.endsWith(extension)) {
    return false;
  }

  const slot = entry.name.slice(prefix.length, -extension.length);
  return /^(?:[1-9]|[12][0-9]|3[01])$/.test(slot);
}

async function newestPendingBackup(candidates) {
  let newest;
  for (const filePath of candidates) {
    try {
      const stat = await fs.promises.lstat(filePath);
      if (stat.isFile() && stat.size > 0 && (!newest || stat.mtimeMs > newest.mtimeMs)) {
        newest = { filePath, mtimeMs: stat.mtimeMs };
      }
    } catch (error) {
      if (error.code !== "ENOENT") {
        console.error(`Error reading pending backup ${filePath}:`, error);
      }
    }
  }

  return newest?.filePath;
}

async function rcloneSync(backupFiles = [], onUploaded) {
  const rclone = config.rclone;
  return uploadBackupFiles(backupFiles, "rclone", (localFile, fileName) => {
    const remotePath = joinRemotePath(rclone.path, fileName);
    const remoteTarget = `${rclone.name}:${remotePath}`;
    const command = `rclone copyto ${shellQuote(localFile)} ${shellQuote(remoteTarget)} --transfers=4 --checkers=8 --retries=1 --low-level-retries=1 --drive-chunk-size=64M`;
    return runCommand(command, `rclone copyto for ${fileName}`);
  }, onUploaded);
}

async function uploadBackupFiles(backupFiles, method, upload, onUploaded = removeLocalBackupFile) {
  const files = Array.isArray(backupFiles) ? backupFiles.filter(Boolean) : [];
  if (files.length === 0) {
    console.log(`No pending backups for ${method} upload.`);
    return;
  }

  const failures = [];
  for (const localFile of files) {
    const fileName = path.basename(localFile);
    try {
      await uploadWithRetry(fileName, method, () => upload(localFile, fileName));
      await onUploaded(localFile);
    } catch (error) {
      failures.push(error);
    }
  }

  if (failures.length > 0) {
    throw new AggregateError(failures, `${method} upload finished with errors.`);
  }
}

async function runCommand(command, description) {
  try {
    await execCommand(command);
  } catch (error) {
    const details = error.stderr?.trim() || error.stdout?.trim();
    throw new Error(`${description} failed (exit ${error.code ?? error.signal})${details ? `: ${details}` : ""}`);
  }
}

async function uploadWithRetry(fileName, uploadMethod, uploadFile) {
  for (let attempt = 1; attempt <= UPLOAD_MAX_ATTEMPTS; attempt += 1) {
    try {
      console.log(`Starting ${uploadMethod} upload for ${fileName} (attempt ${attempt}/${UPLOAD_MAX_ATTEMPTS})`);
      await uploadFile();
      console.log(`${uploadMethod} upload completed: ${fileName}`);
      return;
    } catch (error) {
      console.error(`${uploadMethod} upload failed for ${fileName} (attempt ${attempt}/${UPLOAD_MAX_ATTEMPTS}):`, error);

      if (attempt === UPLOAD_MAX_ATTEMPTS) {
        throw new Error(`${uploadMethod} upload failed for ${fileName} after ${UPLOAD_MAX_ATTEMPTS} attempts`, { cause: error });
      }

      console.log(`Waiting ${UPLOAD_RETRY_DELAY_MS / 1000} seconds before retrying ${fileName}...`);
      await wait(UPLOAD_RETRY_DELAY_MS);
    }
  }
}

function wait(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function shellQuote(value) {
  return `'${String(value || "").replace(/'/g, `'"'"'`)}'`;
}

function sanitizeRemotePath(remotePath) {
  const cleaned = String(remotePath || "/").trim();
  if (!cleaned) {
    return "/";
  }

  const startsWithSlash = cleaned.startsWith("/");
  const segments = cleaned
    .split("/")
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment));
  const normalized = `${startsWithSlash ? "/" : "/"}${segments.join("/")}`;

  return normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
}

/**
 * FTP UPLOAD WITH CURL
 */
async function ftpCurlUpload(backupFiles = [], onUploaded) {
  const ftp = config.ftpCurl;

  if (!ftp || !ftp.host || !ftp.user) {
    console.log("FTP config not found or incomplete. Skipping FTP upload.");
    return;
  }

  const remoteBasePath = sanitizeRemotePath(ftp.path || "/");
  const ftpPort = ftp.port || "21";

  return uploadBackupFiles(backupFiles, "FTP", (localFile, fileName) => {
    const encodedFileName = encodeURIComponent(fileName);
    const targetUrl = `ftp://${ftp.host}:${ftpPort}${remoteBasePath}/${encodedFileName}`;
    const command = [
      "curl",
      "--fail",
      "--silent",
      "--show-error",
      "--ftp-create-dirs",
      "--user",
      shellQuote(`${ftp.user}:${ftp.password || ""}`),
      "-T",
      shellQuote(localFile),
      shellQuote(targetUrl),
    ].join(" ");
    return runCommand(command, `curl upload for ${fileName}`);
  }, onUploaded);
}

async function removeLocalBackupFile(filePath) {
  const absolutePath = path.resolve(filePath);

  try {
    if (path.dirname(absolutePath) !== backupsDirectory) {
      console.log(`Skipping local removal outside backups/: ${absolutePath}`);
      return;
    }

    await fs.promises.unlink(absolutePath);
    console.log(`Local backup removed from backups/: ${absolutePath}`);
  } catch (error) {
    if (error.code !== "ENOENT") {
      console.error(`Error removing local backup file ${absolutePath}:`, error);
    }
  }
}

function joinRemotePath(basePath, fileName) {
  const cleanedBase = String(basePath || "")
    .replace(/\\/g, "/")
    .replace(/\/+$/, "");
  const cleanedFile = String(fileName || "")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "");

  if (!cleanedBase) {
    return cleanedFile;
  }

  return `${cleanedBase}/${cleanedFile}`;
}

/**
 * EXPORTS
 */
module.exports = {
  runBackup,
  foldersBackUps,
  databaseBackUp,
  rcloneSync,
  ftpCurlUpload,
};
