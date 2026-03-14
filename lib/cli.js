/**
 * lib/cli.js
 *
 * A minimal, zero-dependency CLI argument and flag parser.
 *
 * Design goals:
 *   - No third-party dependencies — only Node built-ins (process)
 *   - Clean separation of positional args vs --flags
 *   - Simple command registration with handler callbacks
 *   - Built-in --help output
 *   - Support for required positional parameters declared in command names
 *     e.g. "remove <app>" means the command takes one required positional arg
 *
 * Usage:
 *   const cli = createCli({ name: 'mytool', description: 'My tool' });
 *   cli.flag('verbose', 'Enable verbose output', false);
 *   cli.command('list', 'List all things', handler);
 *   cli.command('remove <name>', 'Remove a thing by name', handler);
 *   cli.run();
 *
 * The handler is called with:
 *   handler(args, flags)
 *   where args is an array of positional args matched to the command's params
 *   and flags is an object of { flagName: value }
 */

/**
 * Create a new CLI instance.
 *
 * @param {{ name: string, description: string }} config
 * @returns {CliInstance}
 */
export function createCli({ name, description }) {
  /** @type {Array<{pattern: string, params: string[], description: string, handler: Function}>} */
  const commands = [];

  /** @type {Array<{name: string, description: string, default: any}>} */
  const flags = [];

  // ---------------------------------------------------------------------------
  // Flag registration
  // ---------------------------------------------------------------------------

  /**
   * Register a --flag.
   *
   * @param {string} flagName         – the flag name (without --)
   * @param {string} flagDescription  – shown in --help output
   * @param {any}    defaultValue     – value if flag is not provided
   */
  function flag(flagName, flagDescription, defaultValue = false) {
    flags.push({ name: flagName, description: flagDescription, default: defaultValue });
  }

  // ---------------------------------------------------------------------------
  // Command registration
  // ---------------------------------------------------------------------------

  /**
   * Register a command.
   *
   * The pattern can include required positional parameters in angle brackets:
   *   'list'           – no parameters
   *   'remove <app>'   – one required parameter named "app"
   *   'copy <src> <dst>' – two required parameters
   *
   * The handler is called as: handler(params, flags)
   *   params – object mapping parameter names to their values, e.g. { app: 'myapp' }
   *   flags  – object of resolved flag values, e.g. { verbose: true }
   *
   * @param {string}   pattern      – command name and optional <param> placeholders
   * @param {string}   cmdDescription
   * @param {Function} handler
   */
  function command(pattern, cmdDescription, handler) {
    // Extract parameter names from <param> placeholders in the pattern
    const params = [];
    const paramRegex = /<([^>]+)>/g;
    let m;
    while ((m = paramRegex.exec(pattern)) !== null) {
      params.push(m[1]);
    }

    // The command "name" is the first word in the pattern (before any <param>)
    const commandName = pattern.split(/\s+/)[0];

    commands.push({ name: commandName, pattern, params, description: cmdDescription, handler });
  }

  // ---------------------------------------------------------------------------
  // Argument parsing
  // ---------------------------------------------------------------------------

  /**
   * Parse process.argv into positional args and flags.
   *
   * Supports:
   *   --flag           → { flag: true }
   *   --flag=value     → { flag: 'value' }
   *   --flag value     → { flag: 'value' }  (if value doesn't start with --)
   *   --no-flag        → { flag: false }
   *
   * @param {string[]} argv  – raw process.argv (will skip first two entries)
   * @returns {{ args: string[], flags: Object }}
   */
  function parseArgv(argv) {
    const rawArgs = argv.slice(2); // drop 'node' and script path
    const parsedArgs = [];
    const parsedFlags = {};

    // Seed with registered default values
    for (const f of flags) {
      parsedFlags[f.name] = f.default;
    }

    let i = 0;
    while (i < rawArgs.length) {
      const token = rawArgs[i];

      if (token.startsWith('--')) {
        if (token.startsWith('--no-')) {
          // --no-flag → false
          const flagName = token.slice(5);
          parsedFlags[flagName] = false;
        } else if (token.includes('=')) {
          // --flag=value
          const eqIdx = token.indexOf('=');
          const flagName  = token.slice(2, eqIdx);
          const flagValue = token.slice(eqIdx + 1);
          parsedFlags[flagName] = flagValue;
        } else {
          const flagName = token.slice(2);
          const nextToken = rawArgs[i + 1];
          // Find the registered flag to check if it expects a non-boolean value
          const registeredFlag = flags.find((f) => f.name === flagName);
          const isBoolFlag = !registeredFlag || typeof registeredFlag.default === 'boolean';
          // Only consume the next token as the value if:
          //   a) this flag takes a non-boolean value, AND
          //   b) the next token exists and doesn't start with --
          if (!isBoolFlag && nextToken !== undefined && !nextToken.startsWith('--')) {
            parsedFlags[flagName] = nextToken;
            i++; // consume the next token
          } else {
            parsedFlags[flagName] = true;
          }
        }
      } else {
        parsedArgs.push(token);
      }

      i++;
    }

    return { args: parsedArgs, flags: parsedFlags };
  }

  // ---------------------------------------------------------------------------
  // Help output
  // ---------------------------------------------------------------------------

  /**
   * Print usage information to stdout.
   */
  function printHelp() {
    console.log(`\n${name} — ${description}\n`);
    console.log(`Usage: ${name} [options] <command> [args...]\n`);

    if (commands.length > 0) {
      console.log('Commands:');
      const maxLen = Math.max(...commands.map((c) => c.pattern.length));
      for (const cmd of commands) {
        console.log(`  ${cmd.pattern.padEnd(maxLen + 2)}${cmd.description}`);
      }
      console.log('');
    }

    if (flags.length > 0) {
      console.log('Options:');
      const maxLen = Math.max(...flags.map((f) => f.name.length));
      for (const f of flags) {
        const defaultNote = f.default !== false ? ` (default: ${f.default})` : '';
        console.log(`  --${f.name.padEnd(maxLen + 2)}${f.description}${defaultNote}`);
      }
      console.log('');
    }

    console.log(`  --help    Show this help message\n`);
  }

  // ---------------------------------------------------------------------------
  // run — match argv to a command and execute its handler
  // ---------------------------------------------------------------------------

  /**
   * Parse process.argv, match to a registered command, and call its handler.
   *
   * If --help is passed, prints help and exits.
   * If no command matches, prints help and exits with code 1.
   *
   * @returns {Promise<void>}
   */
  async function run() {
    const { args, flags: parsedFlags } = parseArgv(process.argv);

    if (parsedFlags.help) {
      printHelp();
      process.exit(0);
    }

    // The first positional arg is the command name
    const commandName = args[0];
    const commandArgs = args.slice(1);

    if (!commandName) {
      // No command → show help (or let the caller handle it as the default action)
      return { args, flags: parsedFlags, command: null };
    }

    const matched = commands.find((c) => c.name === commandName);

    if (!matched) {
      console.error(`Unknown command: ${commandName}\n`);
      printHelp();
      process.exit(1);
    }

    // Map positional args to named parameters
    const namedParams = {};
    for (let i = 0; i < matched.params.length; i++) {
      const paramName = matched.params[i];
      if (commandArgs[i] === undefined) {
        console.error(`Missing required argument <${paramName}> for command "${matched.name}"\n`);
        printHelp();
        process.exit(1);
      }
      namedParams[paramName] = commandArgs[i];
    }

    await matched.handler(namedParams, parsedFlags);
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  return {
    command,
    flag,
    run,
    printHelp,
    /** Parse argv and return { args, flags } without running a command */
    parse: () => parseArgv(process.argv),
  };
}
