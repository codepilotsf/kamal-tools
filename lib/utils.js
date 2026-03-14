/**
 * lib/utils.js
 *
 * Shared helpers used across the kamal-tools CLI: logging, formatting, and
 * ANSI color utilities. Centralising these avoids duplication and makes it
 * easy to swap out the presentation layer later.
 */

// ---------------------------------------------------------------------------
// ANSI color helpers
// Each function wraps a string in the relevant escape codes and resets after.
// ---------------------------------------------------------------------------

export const colors = {
  red:    (s) => `\x1b[31m${s}\x1b[0m`,
  green:  (s) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
  bold:   (s) => `\x1b[1m${s}\x1b[0m`,
  dim:    (s) => `\x1b[2m${s}\x1b[0m`,
};

// ---------------------------------------------------------------------------
// Logging helpers
// ---------------------------------------------------------------------------

/**
 * Print a styled error message to stderr and exit with code 1.
 * Use this for unrecoverable errors — SSH failures, missing host, etc.
 */
export function fatal(message) {
  process.stderr.write(colors.red(`✗ ${message}`) + '\n');
  process.exit(1);
}

/**
 * Print a styled warning to stderr without exiting.
 * Use this for non-fatal issues like partial failures.
 */
export function warn(message) {
  process.stderr.write(colors.yellow(`⚠ ${message}`) + '\n');
}

// ---------------------------------------------------------------------------
// Formatting helpers
// These convert the structured data returned by docker.js into human-readable
// strings suitable for display in whiptail textboxes or terminal output.
// ---------------------------------------------------------------------------

/**
 * Format a list of apps with their container counts into a readable string.
 *
 * @param {Array<{appName: string, containers: Array}>} apps
 * @returns {string}
 */
export function formatAppList(apps) {
  if (!apps.length) {
    return 'No Kamal-managed apps found on this server.';
  }

  const lines = apps.map((app) => {
    const running = app.containers.find((c) => c.status.startsWith('Up'));
    const status  = running ? running.status : 'stopped';
    return `\x1b[1m${app.appName}\x1b[0m (${status})`;
  });

  return lines.join('\n');
}

/**
 * Format a single app's detailed info object into a readable string.
 *
 * @param {{ appName: string, containers: Array, images: Array, volumes: Array }} info
 * @returns {string}
 */
export function formatAppInfo(info) {
  const lines = [
    `App: ${info.appName}`,
    '',
    '── Containers ──────────────────────────────',
  ];

  if (info.containers.length === 0) {
    lines.push('  (none)');
  } else {
    for (const c of info.containers) {
      // Extract role (web/worker/cron) and short hash from container name
      // e.g. "myapp-production-web-production-1b7dce" → role=web, hash=1b7dce
      const roleMatch = c.name.match(/-(?:web|worker|cron)-[^-]+-([^-]+)$/);
      const roleType  = c.name.match(/-(web|worker|cron)-/);
      const label = roleMatch
        ? `${roleType ? roleType[1] : 'container'}  ${roleMatch[1]}`
        : c.name.slice(-20);
      lines.push(`  ${label}  —  ${c.status}`);
    }
  }

  lines.push('');
  lines.push('── Images ──────────────────────────────────');

  if (info.images.length === 0) {
    lines.push('  (none)');
  } else {
    for (const img of info.images) {
      lines.push(`  ${img.id}  ${img.size}  ${img.createdAt}`);
    }
  }

  lines.push('');
  lines.push('── Volumes ─────────────────────────────────');

  if (info.volumes.length === 0) {
    lines.push('  (none)');
  } else {
    for (const v of info.volumes) {
      lines.push(`  ${v}`);
    }
  }

  return lines.join('\n');
}

/**
 * Format the result of a removeApp() call into a human-readable summary.
 *
 * @param {{ containersRemoved: number, imagesRemoved: number, volumesRemoved: number, errors: string[] }} result
 * @returns {string}
 */
export function formatRemoveResult(result) {
  const lines = [
    'Remove complete:',
    '',
    `  Containers removed: ${result.containersRemoved}`,
    `  Images removed:     ${result.imagesRemoved}`,
    `  Volumes removed:    ${result.volumesRemoved}`,
  ];

  if (result.errors.length > 0) {
    lines.push('');
    lines.push('Errors encountered:');
    for (const e of result.errors) {
      lines.push(`  • ${e}`);
    }
  }

  return lines.join('\n');
}

/**
 * Format prune results into a readable string.
 *
 * @param {{ containersRemoved: number, imagesRemoved: number }} result
 * @returns {string}
 */
export function formatPruneResult(result) {
  return [
    'Prune complete:',
    '',
    `  Stopped containers removed: ${result.containersRemoved}`,
    `  Dangling images removed:    ${result.imagesRemoved}`,
  ].join('\n');
}

/**
 * Format proxy status into a readable string.
 *
 * @param {{ running: boolean, routedApps: string[] }} status
 * @returns {string}
 */
export function formatProxyStatus(status) {
  const lines = [
    `Kamal Proxy status: ${status.running ? 'RUNNING' : 'NOT RUNNING'}`,
    '',
  ];

  if (status.routedApps.length === 0) {
    lines.push('No apps currently routed through proxy.');
  } else {
    lines.push('Routed apps:');
    for (const app of status.routedApps) {
      lines.push(`  • ${app}`);
    }
  }

  return lines.join('\n');
}

/**
 * Escape a string for safe inclusion as a single-quoted shell argument.
 * Replaces any single-quote chars with '"'"' (close-quote, literal-quote, reopen).
 *
 * @param {string} str
 * @returns {string}  the value wrapped in single quotes
 */
export function shellQuote(str) {
  return `'${str.replace(/'/g, "'\"'\"'")}'`;
}
