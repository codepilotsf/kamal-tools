#!/usr/bin/env node

/**
 * bin/kamal-tools.js
 *
 * Entry point for the kamal-tools CLI.
 *
 * Invocation forms:
 *   kamal-tools root@myserver.com           – interactive TUI
 *   kamal-tools root@myserver.com <command> – run a single command non-interactively
 *   kamal-tools <command>                   – uses KAMAL_TOOLS_SSH env var for host
 *   KAMAL_TOOLS_SSH=root@myserver.com kamal-tools
 *
 * All actual work is delegated to the lib/ modules; this file is responsible
 * only for bootstrapping: resolving the host, checking SSH, and launching
 * either the interactive menu loop or a one-shot command.
 */

import { createCli }    from '../lib/cli.js';
import { sshCheck }     from '../lib/ssh.js';
import { sshSpawn }     from '../lib/ssh.js';
import {
  listApps,
  getAppInfo,
  removeApp,
  pruneDocker,
  getProxyStatus,
  getLatestContainer,
  getPruneCounts,
  getProxyServices,
  removeProxyService,
}                       from '../lib/docker.js';
import {
  showMenu,
  showMessage,
  showConfirm,
  showTextbox,
  showPrompt,
}                       from '../lib/menu.js';
import {
  fatal,
  warn,
  colors,
  formatAppList,
  formatAppInfo,
  formatRemoveResult,
  formatPruneResult,
  formatProxyStatus,
}                       from '../lib/utils.js';

// ---------------------------------------------------------------------------
// Host resolution
// ---------------------------------------------------------------------------

/**
 * Determine the target SSH destination from argv or the KAMAL_TOOLS_SSH
 * environment variable. Returns { host, remainingArgs } where remainingArgs
 * is argv after the SSH target has been consumed (or the full argv if it
 * came from the env var).
 *
 * The heuristic: if the first positional arg looks like a hostname or SSH
 * target (contains a dot or @, or is not a known command name) treat it as
 * the host. Otherwise fall back to KAMAL_TOOLS_SSH.
 */
function resolveHost(args) {
  const knownCommands = new Set(['list', 'remove', 'info', 'logs', 'prune', 'proxy']);
  const envHost = process.env.KAMAL_TOOLS_SSH;

  if (args.length === 0) {
    if (envHost) return { host: envHost, remainingArgs: [] };
    return { host: null, remainingArgs: [] };
  }

  const first = args[0];

  // If the first arg looks like a hostname or user@host (contains a dot or @,
  // or is not a known subcommand), treat it as the host.
  const looksLikeHost = first.includes('.') || first.includes('@') || !knownCommands.has(first);

  if (looksLikeHost) {
    return { host: first, remainingArgs: args.slice(1) };
  }

  // First arg is a command — use env var for host
  if (envHost) {
    return { host: envHost, remainingArgs: args };
  }

  return { host: null, remainingArgs: args };
}

// ---------------------------------------------------------------------------
// Command handlers
// ---------------------------------------------------------------------------

/**
 * Non-interactive version: print app list directly to stdout.
 */
async function handleListAppsNonInteractive(host) {
  const apps = await listApps(host);
  console.log(formatAppList(apps));
}

/**
 * Remove an app: confirm → remove → report.
 *
 * @param {string} host
 * @param {string} appName
 */
async function handleRemoveApp(host, appName) {
  if (!appName) return;

  const confirmed = await showConfirm(
    'Confirm Destroy',
    `Are you sure you want to destroy "${appName}"?\n\n` +
    'This will stop and delete all containers, images, and volumes\n' +
    'associated with this app. This cannot be undone.',
    { confirmLabel: 'Yes, destroy this app', cancelLabel: 'No, go back' },
  );

  if (!confirmed) return;

  // Show a progress message while we work
  // (whiptail --infobox would be ideal but it requires ncurses term support;
  //  we just let the terminal show the SSH activity)
  let result;
  try {
    result = await removeApp(host, appName);
  } catch (err) {
    await showMessage('Remove Failed', `An error occurred:\n${err.message}`);
    return;
  }

  await showMessage('Remove Complete', formatRemoveResult(result));

  // Check if kamal-proxy still has routes for this app
  let proxyServices = [];
  try {
    const all = await getProxyServices(host);
    proxyServices = all.filter((s) => {
      // Match service names that belong to this app, e.g.
      // "codepilot-production-web-production" → app "codepilot-production"
      const match = s.service.match(/^(.+?)(?:-web-|-worker-|-cron-)/);
      return match && match[1] === appName;
    });
  } catch {
    // Non-fatal — skip proxy cleanup offer if we can't query
  }

  if (proxyServices.length === 0) return;

  const serviceList = proxyServices.map((s) => `  • ${s.service}  (${s.hosts.join(', ')})`).join('\n');
  const proxyConfirmed = await showConfirm(
    'Clean Up Proxy?',
    `kamal-proxy still has ${proxyServices.length} route(s) for this app:\n\n${serviceList}`,
    { confirmLabel: 'Yes, remove from proxy', cancelLabel: 'No, skip' },
  );

  if (!proxyConfirmed) return;

  const errors = [];
  for (const s of proxyServices) {
    try {
      await removeProxyService(host, s.service);
    } catch (err) {
      errors.push(`${s.service}: ${err.message}`);
    }
  }

  const removed = proxyServices.length - errors.length;
  const summary = `Removed ${removed} of ${proxyServices.length} proxy route(s).` +
    (errors.length ? '\n\nErrors:\n' + errors.map((e) => `  • ${e}`).join('\n') : '');

  await showMessage('Proxy Cleanup', summary);
}

/**
 * Show detailed info for an app.
 *
 * @param {string} host
 * @param {string} appName
 */
async function handleAppInfo(host, appName) {
  if (!appName) return;

  let info;
  try {
    info = await getAppInfo(host, appName);
  } catch (err) {
    await showMessage('Error', `Failed to get app info:\n${err.message}`);
    return;
  }

  await showTextbox(`Info: ${appName}`, formatAppInfo(info));
}

/**
 * Tail logs for the most recently started container of an app.
 *
 * @param {string} host
 * @param {string} appName
 */
async function handleViewLogs(host, appName) {
  if (!appName) return;

  // Find the most recently started running container
  let containerName;
  try {
    containerName = await getLatestContainer(host, appName);
  } catch (err) {
    await showMessage('Error', `Failed to find container:\n${err.message}`);
    return;
  }

  if (!containerName) {
    await showMessage(
      'No Running Containers',
      `No running containers found for "${appName}".\n\nThe app may be stopped or crashed.`,
    );
    return;
  }

  // Clear the screen and drop into live log tailing
  process.stdout.write('\x1b[2J\x1b[H'); // clear screen
  console.log(colors.dim(`Tailing logs for ${containerName} — press Ctrl+C to return to menu\n`));

  await new Promise((resolve) => {
    const child = sshSpawn(host, `docker logs -f --tail 100 ${containerName}`);
    // Resolve when the user Ctrl+C's or the container exits
    child.on('close', resolve);
    child.on('error', (err) => {
      warn(`Log stream error: ${err.message}`);
      resolve();
    });
  });

  // Small pause so the user sees the final log lines before whiptail redraws
  await new Promise((r) => setTimeout(r, 800));
}

/**
 * Prune stopped containers and dangling images.
 */
async function handlePruneDocker(host) {
  // Show what will be removed before asking for confirmation
  let counts;
  try {
    counts = await getPruneCounts(host);
  } catch (err) {
    counts = { stoppedContainers: '?', danglingImages: '?' };
  }

  const confirmed = await showConfirm(
    'Confirm Prune',
    `This will remove:\n\n` +
    `  • ${counts.stoppedContainers} stopped container(s)\n` +
    `  • ${counts.danglingImages} dangling image(s)\n\n` +
    `Running containers and tagged images will not be affected.`,
    { confirmLabel: 'Yes, prune now', cancelLabel: 'No, go back' },
  );

  if (!confirmed) return;

  let result;
  try {
    result = await pruneDocker(host);
  } catch (err) {
    await showMessage('Prune Failed', `An error occurred:\n${err.message}`);
    return;
  }

  await showMessage('Prune Complete', formatPruneResult(result));
}

/**
 * Show kamal-proxy status.
 */
async function handleProxyStatus(host) {
  let status;
  try {
    status = await getProxyStatus(host);
  } catch (err) {
    await showMessage('Error', `Failed to get proxy status:\n${err.message}`);
    return;
  }

  await showMessage('Proxy Status', formatProxyStatus(status));
}

// ---------------------------------------------------------------------------
// Per-app action submenu
// ---------------------------------------------------------------------------

/**
 * Show an action submenu for a specific app. Loops until the user selects Back.
 *
 * @param {string} host
 * @param {string} appName
 */
async function handleAppMenu(host, appName) {
  const APP_MENU_ITEMS = [
    { tag: 'info',    description: 'Info' },
    { tag: 'logs',    description: 'Logs' },
    { tag: 'destroy', description: 'Destroy' },
  ];

  while (true) {
    const choice = await showMenu(appName, APP_MENU_ITEMS);

    if (!choice) return;

    try {
      switch (choice) {
        case 'info':    await handleAppInfo(host, appName);    break;
        case 'logs':    await handleViewLogs(host, appName);   break;
        case 'destroy':
          await handleRemoveApp(host, appName);
          // After destroy the app is gone — return to main menu
          return;
      }
    } catch (err) {
      try {
        await showMessage('Unexpected Error', err.message);
      } catch {
        warn(`Unhandled error: ${err.message}`);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Interactive main menu loop
// ---------------------------------------------------------------------------

/**
 * Run the interactive TUI. The main menu lists deployed apps; selecting one
 * opens a per-app action submenu. Global actions (Prune, Proxy, Exit) appear
 * at the bottom of the app list.
 *
 * @param {string} host
 */
async function runInteractiveMenu(host) {
  while (true) {
    // Fetch fresh app list on every return to the main menu
    let apps = [];
    try {
      apps = await listApps(host);
    } catch (err) {
      await showMessage('Error', `Failed to list apps:\n${err.message}`);
      break;
    }

    // Build menu: one item per app, then global actions
    const appItems = apps.map((app) => {
      const running = app.containers.find((c) => c.status.startsWith('Up'));
      const status  = running ? running.status : 'stopped';
      return { tag: app.appName, description: `${app.appName}  (${status})` };
    });

    const globalItems = [
      { separator: true },
      { tag: 'prune',  description: 'Prune stopped containers and dangling images' },
      { tag: 'proxy',  description: 'Show Kamal proxy status' },
    ];

    const items = [...appItems, ...globalItems];
    const choice = await showMenu(`KAMAL TOOLS — ${host}`, items, { footer: '↑/↓ to navigate  |  ENTER to select  |  ESC to quit' });

    if (!choice) break;

    try {
      if (choice === 'prune') {
        await handlePruneDocker(host);
      } else if (choice === 'proxy') {
        await handleProxyStatus(host);
      } else {
        // An app was selected — open its submenu
        await handleAppMenu(host, choice);
      }
    } catch (err) {
      try {
        await showMessage('Unexpected Error', err.message);
      } catch {
        warn(`Unhandled error: ${err.message}`);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// CLI setup
// ---------------------------------------------------------------------------

const cli = createCli({
  name: 'kamal-tools',
  description: 'Interactive TUI for managing Kamal 2 deployments',
});

cli.flag('help', 'Show help', false);

cli.command('list',          'List all deployed apps',               () => {});
cli.command('info <app>',    'Show detailed info for an app',        () => {});
cli.command('logs <app>',    'Tail live logs for an app',            () => {});
cli.command('remove <app>',  'Remove an app by name',               () => {});
cli.command('prune',         'Prune stopped containers and images',  () => {});
cli.command('proxy',         'Show Kamal proxy status',              () => {});

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const { args, flags } = cli.parse();

  if (flags.help && args.length === 0) {
    cli.printHelp();
    process.exit(0);
  }

  let { host, remainingArgs } = resolveHost(args);

  if (!host) {
    host = await showPrompt('SSH host (e.g. root@myserver.com): ');
    if (!host) fatal('No host provided.');
  }

  // Verify SSH connectivity before doing anything else
  try {
    await sshCheck(host);
  } catch (err) {
    fatal(err.message);
  }

  const [command, commandArg] = remainingArgs;

  // Non-interactive mode: run a single command and exit
  if (command) {
    try {
      switch (command) {
        case 'list':
          await handleListAppsNonInteractive(host);
          break;

        case 'info':
          if (!commandArg) fatal('Usage: kamal-tools <host> info <app>');
          console.log(formatAppInfo(await getAppInfo(host, commandArg)));
          break;

        case 'remove':
          if (!commandArg) fatal('Usage: kamal-tools <host> remove <app>');
          // Non-interactive remove skips confirmation — caller is responsible
          console.log(formatRemoveResult(await removeApp(host, commandArg)));
          break;

        case 'prune':
          console.log(formatPruneResult(await pruneDocker(host)));
          break;

        case 'proxy':
          console.log(formatProxyStatus(await getProxyStatus(host)));
          break;

        case 'logs':
          if (!commandArg) fatal('Usage: kamal-tools <host> logs <app>');
          await handleViewLogs(host, commandArg);
          break;

        default:
          fatal(`Unknown command: ${command}\nRun kamal-tools --help for available commands.`);
      }
    } catch (err) {
      fatal(err.message);
    }

    process.exit(0);
  }

  try {
    await runInteractiveMenu(host);
  } catch (err) {
    fatal(`Unexpected error: ${err.message}`);
  }
}

main();
