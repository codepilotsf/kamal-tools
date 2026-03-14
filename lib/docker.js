/**
 * lib/docker.js
 *
 * Docker command runners and output parsers for kamal-tools.
 *
 * All functions run docker commands on the remote server via SSH (sshExec).
 * Each function is responsible for quoting its own arguments to prevent
 * shell injection — any app name or user-supplied value must be shell-quoted
 * before interpolation into a command string.
 *
 * Kamal 2 container naming convention:
 *   <appname>-<env>-web-<env>-<hash>
 *   <appname>-<env>-worker-<env>-<hash>
 *
 * The logical "app identifier" is everything before "-web-" or "-worker-".
 * Examples:
 *   infernalpizza-production-web-production-1b7dce  → infernalpizza-production
 *   codepilot-staging-web-staging-6e0ea9            → codepilot-staging
 */

import { sshExec } from './ssh.js';
import { shellQuote } from './utils.js';

// ---------------------------------------------------------------------------
// App name parsing
// ---------------------------------------------------------------------------

/**
 * Extract the logical app identifier from a Kamal 2 container name.
 *
 * Strategy: split on "-web-" or "-worker-" or "-cron-" and take the left part.
 * This is robust to app names that contain hyphens.
 *
 * @param {string} containerName
 * @returns {string|null}  the app identifier, or null if pattern not recognised
 */
function parseAppName(containerName) {
  const match = containerName.match(/^(.+?)(?:-web-|-worker-|-cron-)/);
  return match ? match[1] : null;
}

// ---------------------------------------------------------------------------
// listApps
// ---------------------------------------------------------------------------

/**
 * List all Kamal-managed apps running on the host.
 *
 * We identify Kamal containers by looking for the label
 * "service" set by Kamal, or by matching the naming convention.
 * Using `docker ps -a` (not just `ps`) so we see stopped containers too —
 * useful for diagnosing apps that have crashed.
 *
 * @param {string} host
 * @returns {Promise<Array<{appName: string, containers: Array<{name: string, status: string, createdAt: string}>>}>}
 *   Sorted alphabetically by appName.
 */
export async function listApps(host) {
  // --format with Go templates gives us a stable, parseable output
  // Fields: Name, Status, CreatedAt — tab-separated for easy splitting
  const output = await sshExec(
    host,
    `docker ps -a --format '{{.Names}}\t{{.Status}}\t{{.CreatedAt}}'`,
  );

  if (!output) return [];

  // Group containers by logical app name
  const appMap = new Map();

  for (const line of output.split('\n')) {
    const parts = line.split('\t');
    if (parts.length < 3) continue;

    const [name, status, createdAt] = parts;
    const appName = parseAppName(name);

    // Skip containers that don't match the Kamal naming pattern
    if (!appName) continue;

    if (!appMap.has(appName)) {
      appMap.set(appName, []);
    }
    appMap.get(appName).push({ name, status, createdAt });
  }

  // Convert to sorted array
  return Array.from(appMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([appName, containers]) => ({ appName, containers }));
}

// ---------------------------------------------------------------------------
// getAppInfo
// ---------------------------------------------------------------------------

/**
 * Get detailed information about a single Kamal-managed app.
 *
 * @param {string} host
 * @param {string} appName  – the logical app identifier (e.g. "myapp-production")
 * @returns {Promise<{appName: string, containers: Array, images: Array<{id: string, size: string, createdAt: string}>, volumes: string[]}>}
 */
export async function getAppInfo(host, appName) {
  const quotedPrefix = shellQuote(appName);

  // Fetch containers, images, and volumes in parallel for speed
  const [containerOut, imageOut, volumeOut] = await Promise.all([
    // Containers: match any that start with appName followed by - (web/worker/etc.)
    sshExec(
      host,
      `docker ps -a --format '{{.Names}}\t{{.Status}}\t{{.CreatedAt}}' --filter name=${quotedPrefix}`,
    ),
    // Images: Kamal tags images with the app name as the repository
    sshExec(
      host,
      `docker images --format '{{.ID}}\t{{.Size}}\t{{.CreatedAt}}' --filter reference=${quotedPrefix} 2>/dev/null || true`,
    ),
    // Volumes: list volumes whose name contains the app name
    sshExec(
      host,
      `docker volume ls --format '{{.Name}}' --filter name=${quotedPrefix} 2>/dev/null || true`,
    ),
  ]);

  const containers = parseContainerLines(containerOut).filter(
    (c) => parseAppName(c.name) === appName,
  );

  const images = imageOut
    ? imageOut
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const [id, size, createdAt] = line.split('\t');
          return { id, size, createdAt };
        })
    : [];

  const volumes = volumeOut ? volumeOut.split('\n').filter(Boolean) : [];

  return { appName, containers, images, volumes };
}

// ---------------------------------------------------------------------------
// removeApp
// ---------------------------------------------------------------------------

/**
 * Stop and remove all containers, images, and volumes associated with an app.
 *
 * Runs in stages: stop → remove containers → remove images → remove volumes.
 * Continues even if individual steps fail and collects errors for reporting.
 *
 * @param {string} host
 * @param {string} appName
 * @returns {Promise<{containersRemoved: number, imagesRemoved: number, volumesRemoved: number, errors: string[]}>}
 */
export async function removeApp(host, appName) {
  const quotedPrefix = shellQuote(appName);
  const result = {
    containersRemoved: 0,
    imagesRemoved: 0,
    volumesRemoved: 0,
    errors: [],
  };

  // Step 1: Find all matching container IDs
  let containerIds = [];
  try {
    const out = await sshExec(
      host,
      `docker ps -aq --filter name=${quotedPrefix}`,
    );
    containerIds = out ? out.split('\n').filter(Boolean) : [];
  } catch (err) {
    result.errors.push(`Failed to list containers: ${err.message}`);
  }

  // Step 2: Stop then remove each container
  for (const id of containerIds) {
    try {
      // Stop gracefully (10s timeout), then force-remove
      await sshExec(host, `docker stop -t 10 ${id} 2>/dev/null; docker rm -f ${id}`);
      result.containersRemoved++;
    } catch (err) {
      result.errors.push(`Failed to remove container ${id}: ${err.message}`);
    }
  }

  // Step 3: Remove images tagged with the app name
  try {
    const imageOut = await sshExec(
      host,
      `docker images --format '{{.Repository}}:{{.Tag}}\t{{.ID}}' --filter reference=${quotedPrefix} 2>/dev/null || true`,
    );
    const imageRefs = imageOut ? imageOut.split('\n').filter(Boolean) : [];

    for (const line of imageRefs) {
      const [ref] = line.split('\t');
      try {
        await sshExec(host, `docker rmi -f ${shellQuote(ref)}`);
        result.imagesRemoved++;
      } catch (err) {
        result.errors.push(`Failed to remove image ${ref}: ${err.message}`);
      }
    }
  } catch (err) {
    result.errors.push(`Failed to list images: ${err.message}`);
  }

  // Step 4: Remove volumes
  try {
    const volOut = await sshExec(
      host,
      `docker volume ls --format '{{.Name}}' --filter name=${quotedPrefix} 2>/dev/null || true`,
    );
    const volumes = volOut ? volOut.split('\n').filter(Boolean) : [];

    for (const vol of volumes) {
      try {
        await sshExec(host, `docker volume rm ${shellQuote(vol)}`);
        result.volumesRemoved++;
      } catch (err) {
        result.errors.push(`Failed to remove volume ${vol}: ${err.message}`);
      }
    }
  } catch (err) {
    result.errors.push(`Failed to list volumes: ${err.message}`);
  }

  return result;
}

// ---------------------------------------------------------------------------
// pruneDocker
// ---------------------------------------------------------------------------

/**
 * Remove all stopped containers and dangling (untagged) images.
 * This is safe to run at any time — it only affects stopped/unused resources.
 *
 * @param {string} host
 * @returns {Promise<{containersRemoved: number, imagesRemoved: number}>}
 */
export async function pruneDocker(host) {
  const result = { containersRemoved: 0, imagesRemoved: 0 };

  // Count stopped containers before pruning so we can report the delta
  try {
    const countOut = await sshExec(
      host,
      `docker ps -aq --filter status=exited --filter status=created | wc -l`,
    );
    result.containersRemoved = parseInt(countOut, 10) || 0;
  } catch {
    /* non-fatal — we'll still attempt the prune */
  }

  try {
    await sshExec(host, `docker container prune -f`);
  } catch (err) {
    throw new Error(`Container prune failed: ${err.message}`);
  }

  // Count dangling images before pruning
  try {
    const imgCount = await sshExec(
      host,
      `docker images -q --filter dangling=true | wc -l`,
    );
    result.imagesRemoved = parseInt(imgCount, 10) || 0;
  } catch {
    /* non-fatal */
  }

  try {
    await sshExec(host, `docker image prune -f`);
  } catch (err) {
    throw new Error(`Image prune failed: ${err.message}`);
  }

  return result;
}

// ---------------------------------------------------------------------------
// getProxyStatus
// ---------------------------------------------------------------------------

/**
 * Get the status of the Kamal proxy (kamal-proxy container).
 *
 * Kamal 2 uses a dedicated kamal-proxy container as a reverse proxy in front
 * of all deployed apps. We check if it's running and inspect its labels to
 * find the apps it's currently routing.
 *
 * @param {string} host
 * @returns {Promise<{running: boolean, routedApps: string[]}>}
 */
export async function getProxyStatus(host) {
  let running = false;
  let routedApps = [];

  try {
    // Check if the kamal-proxy container is running
    const statusOut = await sshExec(
      host,
      `docker inspect kamal-proxy --format '{{.State.Status}}' 2>/dev/null || echo 'not_found'`,
    );
    running = statusOut.trim() === 'running';
  } catch {
    running = false;
  }

  if (running) {
    try {
      // Look for containers with a "kamal.role" label — these are routed through proxy
      const labelOut = await sshExec(
        host,
        `docker ps --format '{{.Names}}\t{{.Labels}}' --filter label=kamal.role 2>/dev/null || true`,
      );

      if (labelOut) {
        // Extract unique app names from the running routed containers
        const names = labelOut
          .split('\n')
          .filter(Boolean)
          .map((line) => line.split('\t')[0])
          .map(parseAppName)
          .filter(Boolean);

        routedApps = [...new Set(names)].sort();
      }
    } catch {
      /* proxy is running but we couldn't inspect routes — non-fatal */
    }
  }

  return { running, routedApps };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Get the name of the most recently started running container for an app.
 * Used by the View Logs command to pick the right container.
 *
 * @param {string} host
 * @param {string} appName
 * @returns {Promise<string|null>}  container name, or null if none running
 */
export async function getLatestContainer(host, appName) {
  const quotedPrefix = shellQuote(appName);
  try {
    const out = await sshExec(
      host,
      // Sort by creation time descending, take the first running container
      `docker ps --format '{{.Names}}' --filter name=${quotedPrefix} --filter status=running --latest`,
    );
    return out || null;
  } catch {
    return null;
  }
}

/**
 * Get counts of stopped containers and dangling images (for prune confirmation).
 *
 * @param {string} host
 * @returns {Promise<{stoppedContainers: number, danglingImages: number}>}
 */
export async function getPruneCounts(host) {
  const [containerCount, imageCount] = await Promise.all([
    sshExec(host, `docker ps -aq --filter status=exited --filter status=created | wc -l`).catch(() => '0'),
    sshExec(host, `docker images -q --filter dangling=true | wc -l`).catch(() => '0'),
  ]);

  return {
    stoppedContainers: parseInt(containerCount, 10) || 0,
    danglingImages: parseInt(imageCount, 10) || 0,
  };
}

// ---------------------------------------------------------------------------
// kamal-proxy management
// ---------------------------------------------------------------------------

/**
 * List all services currently registered with kamal-proxy.
 *
 * @param {string} host
 * @returns {Promise<Array<{service: string, hosts: string[], state: string, tls: boolean}>>}
 */
export async function getProxyServices(host) {
  const out = await sshExec(
    host,
    `docker exec kamal-proxy kamal-proxy list 2>/dev/null || true`,
  );

  if (!out) return [];

  return out
    .split('\n')
    .filter(Boolean)
    .slice(1) // skip header row
    .map((line) => {
      const cols = line.trim().split(/\s{2,}/);
      return {
        service: cols[0] ?? '',
        hosts:   (cols[1] ?? '').split(',').map((h) => h.trim()).filter(Boolean),
        state:   cols[4] ?? '',
        tls:     cols[5] === 'yes',
      };
    })
    .filter((r) => r.service);
}

/**
 * Remove a service from kamal-proxy by service name.
 *
 * @param {string} host
 * @param {string} serviceName
 * @returns {Promise<void>}
 */
export async function removeProxyService(host, serviceName) {
  await sshExec(
    host,
    `docker exec kamal-proxy kamal-proxy remove ${shellQuote(serviceName)}`,
  );
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Parse the tab-separated container list format used by several commands.
 *
 * @param {string} output
 * @returns {Array<{name: string, status: string, createdAt: string}>}
 */
function parseContainerLines(output) {
  if (!output) return [];
  return output
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const parts = line.split('\t');
      return {
        name:      parts[0] ?? '',
        status:    parts[1] ?? '',
        createdAt: parts[2] ?? '',
      };
    });
}
