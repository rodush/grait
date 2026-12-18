import {
  mkdir,
  open,
  readFile,
  rename,
  unlink,
  lstat,
  chmod,
  readdir,
  realpath,
  rmdir,
  writeFile,
} from "node:fs/promises";
import { constants, lstatSync, readFileSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { command } from "./setup-process.mjs";
import {
  PUBLISHING_IDENTITIES,
  ROLES,
  RULESET_ENFORCEMENT_STATES,
  SETUP_DIRECTORIES,
  SETUP_STATE_VERSION,
} from "./constants.mjs";
import { issueDirectory } from "./naming.mjs";

/** Directory under the setup state that holds one reservation folder per issue. */
const ISSUE_RESERVATIONS_DIRECTORY = "issue-reservations";
/** Pattern that extracts the issue number from an issue directory name. */
const ISSUE_DIRECTORY_PATTERN = /^issue-(\d+)$/;
const roles = new Set([...PUBLISHING_IDENTITIES, ROLES.RELEASE]);
const reservations = new Map();

/**
 * Releases the process's owned local issue reservation files at exit.
 * @returns {void}
 */
function releaseIssueReservations() {
  for (const { path, owner } of reservations.values()) {
    try {
      const info = lstatSync(path);
      if (
        info.isFile() &&
        info.size === owner.length &&
        readFileSync(path, {
          encoding: "utf8",
          flag: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        }) === owner
      )
        unlinkSync(path);
    } catch (error) {
      if (error.code !== "ENOENT")
        console.error(`Could not release issue reservation at ${path}: ${error.message}`);
    }
  }
  reservations.clear();
}

/**
 * Reads filesystem metadata without following symlinks.
 * @param {string} path Filesystem path to inspect.
 * @returns {Promise<module:node:fs.Stats|null>} File metadata, or null when absent.
 */
async function localInfo(path) {
  return lstat(path).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
}

/**
 * Creates or validates the private directory used to stage artifacts.
 * @param {string} path Directory path to inspect or create.
 * @param {boolean} create Whether to create the directory when absent.
 * @param {boolean} [restricted=true] Whether to prohibit group and other access.
 * @returns {Promise<boolean>} Whether the directory exists and passed validation.
 */
async function artifactDirectory(path, create, restricted = true) {
  if (create)
    await mkdir(path, { mode: 0o700 }).catch((error) => {
      if (error.code !== "EEXIST") throw error;
    });
  const info = await localInfo(path);
  if (!info) return false;
  if (
    !info.isDirectory() ||
    info.mode & (restricted ? 0o077 : 0o022) ||
    (process.getuid && info.uid !== process.getuid()) ||
    (await realpath(path)) !== path
  )
    throw new Error(`Unsafe issue artifact directory at ${path}`);
  return true;
}

/**
 * Validates the supplied input before it is used.
 * @param {object} state Persisted setup state.
 * @param {string} [repo] Expected repository name in owner/name form.
 * @returns {object} Validated setup state.
 * @throws {Error} If the state is malformed, unsafe, or belongs to another repository.
 */
function validate(state, repo) {
  if (
    state.version !== SETUP_STATE_VERSION ||
    typeof state.repo !== "string" ||
    !/^[\w.-]+\/[\w.-]+$/.test(state.repo) ||
    (repo !== undefined && state.repo.toLowerCase() !== repo.toLowerCase()) ||
    !state.apps ||
    typeof state.apps !== "object" ||
    Array.isArray(state.apps)
  )
    throw new Error(
      "Setup recovery state is malformed or belongs to another target; inspect Git metadata before continuing",
    );
  if (
    state.setupPublishingBindingsPending !== undefined &&
    typeof state.setupPublishingBindingsPending !== "boolean"
  )
    throw new Error("Invalid initial publishing identity checkpoint");
  if (state.initAnswers !== undefined) {
    const answers = state.initAnswers;
    if (
      !answers ||
      typeof answers !== "object" ||
      Array.isArray(answers) ||
      (answers.revision !== undefined && !/^[a-f0-9]{40}$/.test(answers.revision)) ||
      (answers.maintainers !== undefined && !Array.isArray(answers.maintainers))
    )
      throw new Error("Invalid saved setup answers; inspect the private setup checkpoint");
  }
  if (
    state.activation !== undefined &&
    (!/^[a-f0-9]{64}$/.test(state.activation?.fingerprint ?? "") ||
      ![RULESET_ENFORCEMENT_STATES.ACTIVE, RULESET_ENFORCEMENT_STATES.UNENFORCED].includes(
        state.activation?.enforcement,
      ))
  )
    throw new Error("Invalid activation recovery checkpoint");
  if (state.enabled !== undefined && typeof state.enabled !== "boolean")
    throw new Error("Local activation state must be boolean");
  if (
    state.port !== undefined &&
    (!Number.isInteger(state.port) || state.port < 1024 || state.port > 65535)
  )
    throw new Error("Invalid setup callback port in recovery state");
  for (const [role, app] of Object.entries(state.apps)) {
    if (
      !roles.has(role) ||
      !app ||
      typeof app !== "object" ||
      !/^[a-zA-Z0-9-]{1,100}$/.test(app.name || "")
    )
      throw new Error("Invalid App recovery state; refusing to provision replacements");
    if (
      app.id !== undefined &&
      (!Number.isSafeInteger(app.id) ||
        app.id < 1 ||
        !/^[a-z0-9-]+$/.test(app.slug || "") ||
        typeof app.clientId !== "string")
    )
      throw new Error("Invalid App identity in setup recovery state");
    if (
      app.botUserId !== undefined &&
      (!Number.isSafeInteger(app.botUserId) || app.botUserId < 1 || app.id === undefined)
    )
      throw new Error("Invalid bot user ID in setup recovery state");
    if (
      app.pem !== undefined &&
      (typeof app.pem !== "string" || !app.pem.startsWith("-----BEGIN ") || app.pem.length > 20000)
    )
      throw new Error("Invalid private credential in setup recovery state");
    if (app.state !== undefined && !/^[a-f0-9]{64}$/.test(app.state))
      throw new Error("Invalid browser state in setup checkpoint");
  }
  return state;
}

export class SetupState {
  /**
   * Resolves the target location for the requested artifact.
   * @param {string} [cwd=process.cwd()] Repository working directory.
   * @returns {Promise<string>} Private setup-state directory.
   */
  static async location(cwd = process.cwd()) {
    const result = await command("git", ["rev-parse", "--git-common-dir"], { cwd });
    return join(resolve(cwd, result.stdout.trim()), SETUP_DIRECTORIES.SETUP_ROOT);
  }

  /**
   * Reads the requested file or persisted state.
   * @param {string} repo Expected repository name in owner/name form.
   * @param {string} [cwd=process.cwd()] Repository working directory.
   * @returns {Promise<{directory: string, state: object}>} Setup directory and validated state.
   */
  static async read(repo, cwd = process.cwd()) {
    const directory = await SetupState.location(cwd);
    const path = join(directory, "session.json");
    try {
      const directoryInfo = await lstat(directory);
      const info = await lstat(path);
      if (
        !directoryInfo.isDirectory() ||
        directoryInfo.isSymbolicLink() ||
        !info.isFile() ||
        info.isSymbolicLink() ||
        directoryInfo.mode & 0o077 ||
        info.mode & 0o077 ||
        (directoryInfo.uid !== undefined &&
          process.getuid &&
          directoryInfo.uid !== process.getuid()) ||
        (info.uid !== undefined && process.getuid && info.uid !== process.getuid())
      )
        throw new Error(
          "Setup recovery files must be private, owned by you, and not symbolic links",
        );
      if (info.size > 200000) throw new Error("Setup recovery state exceeds the supported size");
      return { directory, state: validate(JSON.parse(await readFile(path, "utf8")), repo) };
    } catch (error) {
      if (error.code === "ENOENT")
        return { directory, state: { version: SETUP_STATE_VERSION, repo, apps: {} } };
      if (error instanceof SyntaxError)
        throw new Error(
          "Setup recovery state is malformed; inspect Git metadata before continuing",
        );
      throw error;
    }
  }

  /**
   * Creates a store for local setup state and its lock.
   * @param {string} directory Private setup-state directory.
   * @param {object} state Validated persisted state.
   * @returns {SetupState} Initialized setup-state store.
   */
  constructor(directory, state) {
    this.directory = directory;
    this.state = state;
    this.lock = null;
  }

  /**
   * Recovers a setup lock left behind by a stopped process.
   * @param {string} path Setup lock path.
   * @param {function(number):void} [onStale] Optional callback for the stale process ID.
   * @returns {Promise<void>}
   */
  async recoverStaleLock(path, onStale) {
    const guardPath = join(this.directory, "lock-recovery");
    let guard;
    try {
      guard = await open(
        guardPath,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
        0o600,
      );
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      throw new Error(
        "Another process is checking the setup lock. If recovery was interrupted, verify its owner has stopped before removing lock-recovery.",
      );
    }
    let owner;
    try {
      await guard.writeFile(String(process.pid));
      try {
        owner = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      } catch (error) {
        if (error.code === "ENOENT") return;
        throw error;
      }
      const original = await owner.stat();
      if (
        !original.isFile() ||
        original.mode & 0o077 ||
        original.size < 1 ||
        original.size > 12 ||
        (process.getuid && original.uid !== process.getuid())
      )
        throw new Error(
          "Cannot safely identify the setup lock owner. Inspect the private setup lock before retrying.",
        );
      const pid = Number((await owner.readFile("utf8")).trim());
      if (!Number.isSafeInteger(pid) || pid < 1 || pid > 2147483647)
        throw new Error(
          "Cannot safely identify the setup lock owner. Inspect the private setup lock before retrying.",
        );
      try {
        process.kill(pid, 0);
        throw new Error(
          "Setup/orchestrator lock already exists and is held by a live process (PID " +
            pid +
            "). Wait for it or stop it normally before retrying.",
        );
      } catch (error) {
        if (error.code === "EPERM")
          throw new Error(
            "Setup/orchestrator lock already exists and is held by a live process (PID " +
              pid +
              "). Wait for it to finish before retrying.",
          );
        if (error.code !== "ESRCH") throw error;
      }
      const current = await localInfo(path);
      if (!current || current.dev !== original.dev || current.ino !== original.ino) return;
      await unlink(path);
      onStale?.(pid);
    } finally {
      await owner?.close();
      await guard.close();
      await unlink(guardPath);
    }
  }

  /**
   * Acquires the exclusive setup lock.
   * @param {{recoverStale: boolean=, onStale: (function(number):void)=}} [options] Stale-lock recovery controls.
   * @returns {Promise<void>}
   */
  async acquire({ recoverStale = false, onStale } = {}) {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const info = await lstat(this.directory);
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      info.mode & 0o077 ||
      (process.getuid && info.uid !== process.getuid())
    )
      throw new Error("Setup metadata directory must be private and not a symbolic link");
    const path = join(this.directory, "lock");
    try {
      /**
       * Creates the setup lock file exclusively without following a symbolic link.
       * @returns {Promise<module:node:fs/promises.FileHandle>} Open handle to the new lock file.
       */
      const openLock = () =>
        open(
          path,
          constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
          0o600,
        );
      try {
        this.lock = await openLock();
      } catch (error) {
        if (error.code !== "EEXIST" || !recoverStale) throw error;
        await this.recoverStaleLock(path, onStale);
        this.lock = await openLock();
      }
      await this.lock.writeFile(String(process.pid));
    } catch (error) {
      if (this.lock) {
        await this.lock.close();
        this.lock = null;
        await unlink(path);
      }
      if (error.code !== "EEXIST") throw error;
      throw new Error(
        "Setup/orchestrator lock already exists. Stop the owning process first; inspect and remove a stale lock manually before retrying.",
      );
    }
    try {
      try {
        const info = await lstat(join(this.directory, "session.json"));
        if (
          !info.isFile() ||
          info.isSymbolicLink() ||
          info.mode & 0o077 ||
          (process.getuid && info.uid !== process.getuid())
        )
          throw new Error("Unsafe setup checkpoint path");
        const current = validate(
          JSON.parse(await readFile(join(this.directory, "session.json"), "utf8")),
          this.state.repo,
        );
        if (JSON.stringify(current) !== JSON.stringify(this.state))
          throw new Error(
            "Setup state changed before the lock was acquired; reload and retry instead of overwriting another session",
          );
      } catch (error) {
        if (error instanceof SyntaxError)
          throw new Error(
            "Setup recovery state is malformed; inspect Git metadata before continuing",
          );
        if (error.code !== "ENOENT") throw error;
      }
      await this.save();
    } catch (error) {
      await this.release();
      throw error;
    }
  }

  /**
   * Persists the validated setup state to the session file.
   * @returns {Promise<void>}
   */
  async save() {
    validate(this.state, this.state.repo);
    const path = join(this.directory, "session.json");
    try {
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink()) throw new Error("Unsafe setup checkpoint path");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const temporary = join(this.directory, `session-${randomBytes(12).toString("hex")}.tmp`);
    const file = await open(
      temporary,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      await file.writeFile(`${JSON.stringify(this.state, null, 2)}\n`);
      await file.sync();
      await file.close();
      await rename(temporary, path);
      await chmod(path, 0o600);
    } finally {
      await file.close();
      await unlink(temporary).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
  }

  /**
   * Releases the setup lock and closes its file handle.
   * @returns {Promise<void>}
   */
  async release() {
    if (!this.lock) return;
    const path = join(this.directory, "lock");
    const owned = await this.lock.stat();
    try {
      const current = await localInfo(path);
      if (current?.dev === owned.dev && current.ino === owned.ino) await unlink(path);
    } finally {
      await this.lock.close();
      this.lock = null;
    }
  }

  /**
   * Resolves the artifact path associated with the issue.
   * @param {number} issue Issue number.
   * @param {string} kind Artifact directory name.
   * @param {boolean} [create=false] Whether to create the artifact directory.
   * @returns {Promise<string|null>} Issue artifact path, or null when the directory is absent.
   */
  async issueArtifactPath(issue, kind, create = false) {
    if (!Number.isSafeInteger(issue) || issue < 1)
      throw new Error("Issue artifacts require a positive issue number");
    if (!(await artifactDirectory(this.directory))) {
      if (create) throw new Error(`Setup metadata directory is missing at ${this.directory}`);
      return null;
    }
    const directory = join(this.directory, kind);
    if (!(await artifactDirectory(directory, create, kind !== SETUP_DIRECTORIES.ISSUE_SCRATCH)))
      return null;
    return join(directory, issueDirectory(issue));
  }

  /**
   * Reserves the local artifact workspace for the issue.
   * @param {number} issue Issue number.
   * @returns {Promise<void>}
   */
  async reserveIssue(issue) {
    const directory = await this.issueArtifactPath(issue, ISSUE_RESERVATIONS_DIRECTORY, true);
    await artifactDirectory(directory, true);
    const existing = reservations.get(directory);
    const info = existing && (await localInfo(existing.path));
    if (
      info?.isFile() &&
      info.size === existing.owner.length &&
      (await readFile(existing.path, {
        encoding: "utf8",
        flag: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      })) === existing.owner
    )
      return;
    const token = randomBytes(16).toString("hex");
    const path = join(directory, `${process.pid}-${token}`);
    const owner = `PID ${process.pid}\n${token}\n`;
    // Exclusive creation also blocks cleanup if recording the PID is interrupted.
    await writeFile(path, owner, { flag: "wx", mode: 0o600 });
    // The worker command releases the setup lock before awaiting the native session.
    // Drain on normal shutdown only so interruption leaves a reservation to reconcile.
    if (!reservations.size) process.once("beforeExit", releaseIssueReservations);
    reservations.set(directory, { path, owner });
  }

  /**
   * Checks whether the issue owns the local artifact reservation.
   * @param {number} issue Issue number.
   * @returns {Promise<boolean>} Whether an artifact reservation exists.
   */
  async hasIssueReservation(issue) {
    const directory = await this.issueArtifactPath(issue, ISSUE_RESERVATIONS_DIRECTORY);
    const info = directory && (await localInfo(directory));
    if (!info) return false;
    // A marker from the old single-file layout still protects the issue.
    if (!info.isDirectory()) return true;
    return (await artifactDirectory(directory)) && (await readdir(directory)).length > 0;
  }

  /**
   * Lists the issues that currently hold a local worker or reviewer reservation.
   * @returns {Promise<number[]>} Reserved issue numbers in ascending order.
   */
  async reservedIssues() {
    const directory = join(this.directory, ISSUE_RESERVATIONS_DIRECTORY);
    const names = await readdir(directory).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const issues = names
      .map((name) => Number(name.match(ISSUE_DIRECTORY_PATTERN)?.[1]))
      .filter(Number.isSafeInteger);
    const reserved = [];
    for (const issue of issues) if (await this.hasIssueReservation(issue)) reserved.push(issue);
    return reserved.sort((first, second) => first - second);
  }

  /**
   * Removes the issue reservation when no artifacts remain.
   * @param {number} issue Issue number.
   * @returns {Promise<string|null>} Removed reservation directory, or null when absent.
   */
  async clearEmptyIssueReservation(issue) {
    if (!this.lock)
      throw new Error("Acquire the setup/orchestrator lock before clearing an issue reservation");
    const directory = await this.issueArtifactPath(issue, ISSUE_RESERVATIONS_DIRECTORY);
    if (!directory || !(await artifactDirectory(directory))) return null;
    try {
      await rmdir(directory);
      return directory;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return null;
    }
  }

  /**
   * Stages the artifacts assigned to the claimed issue.
   * @param {number} issue Issue number.
   * @returns {Promise<void>}
   */
  async prepareIssueArtifacts(issue) {
    if (!this.lock)
      throw new Error("Acquire the setup/orchestrator lock before preparing artifacts");
    await this.reserveIssue(issue);
    const scratch = await this.issueArtifactPath(issue, SETUP_DIRECTORIES.ISSUE_SCRATCH, true);
    const record = await this.issueArtifactPath(issue, "issue-scratch-owners", true);
    // A surviving record may belong to a missing or replaced directory.
    if (await localInfo(record)) return;
    try {
      await mkdir(scratch, { mode: 0o700 });
    } catch (error) {
      if (error.code === "EEXIST") return;
      throw error;
    }
    const info = await lstat(scratch);
    if (!info.isDirectory()) throw new Error(`Task scratch changed during creation at ${scratch}`);
    const { dev, ino } = info;
    await writeFile(record, `${JSON.stringify({ dev, ino })}\n`, { flag: "wx", mode: 0o600 });
  }

  /**
   * Creates the stable identity for the issue scratch workspace.
   * @param {number} issue Issue number.
   * @returns {Promise<{dev: number, ino: number}|null>} Scratch identity, or null when absent.
   */
  async issueScratchIdentity(issue) {
    const path = await this.issueArtifactPath(issue, "issue-scratch-owners");
    const info = path && (await localInfo(path));
    if (!info) return null;
    if (
      !info.isFile() ||
      info.mode & 0o077 ||
      info.size > 1024 ||
      (process.getuid && info.uid !== process.getuid())
    )
      throw new Error(`Unsafe scratch ownership record at ${path}`);
    const identity = JSON.parse(
      await readFile(path, {
        encoding: "utf8",
        flag: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      }),
    );
    if (!Number.isSafeInteger(identity?.dev) || !Number.isSafeInteger(identity?.ino))
      throw new Error(`Invalid scratch ownership record at ${path}`);
    return identity;
  }

  /**
   * Removes the scratch identity after issue cleanup.
   * @param {number} issue Issue number.
   * @returns {Promise<void>}
   */
  async clearIssueScratchIdentity(issue) {
    const path = await this.issueArtifactPath(issue, "issue-scratch-owners");
    if (path)
      await unlink(path).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
  }
}
