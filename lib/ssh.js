/**
 * lib/ssh.js
 *
 * Low-level SSH helpers. All remote execution in kamal-tools goes through
 * these three functions so that SSH options are consistent and easy to change.
 *
 * All commands run as the current local user's default SSH identity unless
 * overridden by ~/.ssh/config for the given host.
 */

import { execFile, spawn } from 'node:child_process';

// ---------------------------------------------------------------------------
// Shared SSH flags
// ---------------------------------------------------------------------------

/**
 * Flags used for non-interactive SSH calls (sshExec, sshCheck).
 *
 * -o BatchMode=yes  — never prompt for passwords; fail immediately instead
 * -o ConnectTimeout=10  — don't hang forever if the host is unreachable
 * -o StrictHostKeyChecking=accept-new  — auto-accept new host keys but reject
 *     changed ones (a reasonable security/usability trade-off for a local tool)
 */
const BATCH_FLAGS = [
  '-o', 'BatchMode=yes',
  '-o', 'ConnectTimeout=10',
  '-o', 'StrictHostKeyChecking=accept-new',
];

// ---------------------------------------------------------------------------
// sshExec — run a command and capture its output
// ---------------------------------------------------------------------------

/**
 * Run a command on the remote server via SSH and return stdout as a string.
 *
 * Uses execFile (not exec) to avoid spawning a shell locally — the remote
 * command string is passed directly to the SSH client.
 *
 * @param {string} host     – hostname or user@host
 * @param {string} command  – shell command to run on the remote server
 * @returns {Promise<string>} stdout, trimmed
 * @throws {Error} if the SSH connection fails or the remote command exits non-zero
 */
export function sshExec(host, command) {
  return new Promise((resolve, reject) => {
    execFile(
      'ssh',
      [...BATCH_FLAGS, host, command],
      { maxBuffer: 10 * 1024 * 1024 }, // 10 MB — enough for large docker output
      (err, stdout, stderr) => {
        if (err) {
          // Attach stderr to the error so callers can surface useful context
          err.stderr = stderr;
          reject(err);
        } else {
          resolve(stdout.trim());
        }
      },
    );
  });
}

// ---------------------------------------------------------------------------
// sshSpawn — interactive TTY session
// ---------------------------------------------------------------------------

/**
 * Spawn an interactive SSH session with a pseudo-TTY allocated on the remote.
 *
 * The child process inherits the current process's stdin/stdout/stderr so that
 * whiptail can draw directly on the user's terminal. This is the key reason we
 * need two SSH helpers — execFile captures output, spawn passes through the TTY.
 *
 * The `-t` flag requests TTY allocation even when stdin isn't a TTY (needed
 * when piping or scripting). Pass `-tt` via the args array if you need to force
 * TTY allocation regardless.
 *
 * @param {string} host     – hostname or user@host
 * @param {string} command  – shell command to run on the remote server
 * @param {object} [opts]   – extra spawn options (e.g. { stdio: 'pipe' })
 * @returns {import('child_process').ChildProcess}
 */
export function sshSpawn(host, command, opts = {}) {
  const defaultOpts = {
    stdio: 'inherit', // pass TTY through to the user's terminal
  };

  return spawn(
    'ssh',
    [
      '-t',               // allocate pseudo-TTY
      ...BATCH_FLAGS,
      host,
      command,
    ],
    { ...defaultOpts, ...opts },
  );
}

// ---------------------------------------------------------------------------
// sshCheck — verify connectivity before doing anything
// ---------------------------------------------------------------------------

/**
 * Test SSH connectivity to the given host.
 *
 * Runs a trivial `true` command — if it succeeds we know SSH, auth, and the
 * remote shell are all working. Throws a descriptive error on failure so the
 * top-level handler can print a friendly message and exit cleanly.
 *
 * @param {string} host – hostname or user@host
 * @returns {Promise<void>}
 * @throws {Error} with a user-friendly message if connectivity fails
 */
export async function sshCheck(host) {
  try {
    await sshExec(host, 'true');
  } catch (err) {
    const detail = err.stderr?.trim() || err.message || 'unknown error';
    throw new Error(
      `Cannot connect to ${host} via SSH.\n` +
      `  Detail: ${detail}\n\n` +
      `  Things to check:\n` +
      `    • Is the hostname correct?\n` +
      `    • Is your SSH key added to the server's authorized_keys?\n` +
      `    • Is the SSH service running on the server?\n` +
      `    • Try: ssh ${host}`,
    );
  }
}
