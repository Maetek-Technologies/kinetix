import { readFileSync } from 'node:fs';
import path from 'node:path';
import { type KinetikUiTarget, renderAnsiBadge } from '@maetek/kinetik-tokens';
import { runChaosSimulation } from './commands/chaos';
import { runGenerateScreenCommand } from './commands/generate';
import { runInitCommand } from './commands/init';
import { runReconcileCommand } from './commands/reconcile';
import { runReplayCommand } from './commands/replay';
import { runSimulateCommand } from './commands/simulate';
import {
  DEFAULT_TOKEN_TARGETS,
  type TokenEmitTarget,
  runTokensBuildCommand,
} from './commands/tokens';
import { type ValidationKind, runValidateCommand } from './commands/validate';
import { MCP_SERVER_VERSION, type McpRuntimeConfig, startMcpStdioServer } from './mcp';

export interface CliIo {
  cwd?: string;
  env?: Record<string, string | undefined>;
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
  fetch?: typeof globalThis.fetch;
  startMcp?: (config?: McpRuntimeConfig) => Promise<void>;
}

interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

const VALUE_FLAGS = new Set([
  'name',
  'out',
  'screens-dir',
  'targets',
  'config',
  'file',
  'kind',
  'input',
  'url',
  'api-url',
  'token',
  'tenant',
  'max-age-hours',
  'hold-warning-hours',
  'limit',
  'session',
  'candidate',
  'max-delta-minor',
  'max-delta-percent',
]);

function parseArgs(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg) {
      continue;
    }

    if (arg === '-h') {
      flags.help = true;
      continue;
    }
    if (arg === '-v') {
      flags.version = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const eqIndex = arg.indexOf('=');
      if (eqIndex !== -1) {
        const key = arg.slice(2, eqIndex);
        const value = arg.slice(eqIndex + 1);
        flags[key] = value;
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (VALUE_FLAGS.has(key) && next && !next.startsWith('-')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
      continue;
    }
    positionals.push(arg);
  }

  return { positionals, flags };
}

function getStringFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const value = flags[key];
  return typeof value === 'string' ? value : undefined;
}

function parseUiTargets(raw: string | undefined): KinetikUiTarget[] | undefined {
  if (!raw) {
    return undefined;
  }
  const items = raw
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  const valid: KinetikUiTarget[] = [];
  for (const item of items) {
    if (item === 'web' || item === 'desktop' || item === 'mobile') {
      valid.push(item);
    } else {
      throw new Error(`Invalid UI target "${item}". Expected web, desktop, or mobile.`);
    }
  }
  return valid;
}

function parseTokenTargets(raw: string | undefined): TokenEmitTarget[] | undefined {
  if (!raw) {
    return undefined;
  }
  const allowed = new Set<string>(DEFAULT_TOKEN_TARGETS);
  const items = raw
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  for (const item of items) {
    if (!allowed.has(item)) {
      throw new Error(
        `Invalid token target "${item}". Expected one of: ${DEFAULT_TOKEN_TARGETS.join(', ')}.`,
      );
    }
  }
  return items as TokenEmitTarget[];
}

function formatHelp(): string {
  return [
    `${renderAnsiBadge('agent', 'Kinetik CLI')} v${MCP_SERVER_VERSION}`,
    '',
    'Usage:',
    '  kinetik init [--name <name>] [--force] [--json]',
    '  kinetik tokens build [--out <dir>] [--targets css,json,ts,swiftui,compose,svg] [--json]',
    '  kinetik generate screen <name> [--targets web,desktop,mobile] [--out <dir>] [--screens-dir <dir>] [--force] [--json]',
    '  kinetik validate [--config <path>] [--strict] [--file <path> --kind config|product|ruleset|workflow|screen] [--json]',
    '  kinetik simulate --input <path> [--chaos | --invariants | --candidate <ruleset.json>] [--json]',
    '  kinetik replay (--input <path> | --url <api> --token <token> --session <id> [--audit]) [--candidate <ruleset.json>] [--json]',
    '  kinetik reconcile --url <api> --token <admin> [--tenant <id>] [--dry-run] [--max-age-hours <n>] [--hold-warning-hours <n>] [--limit <n>] [--json]',
    '  kinetik mcp [--api-url <url>] [--token <token>] [--tenant <id>]',
    '',
    'Global flags:',
    '  --json       Emit machine-readable JSON only to stdout',
    '  -h, --help   Show help',
    '  -v, --version Show version',
    '',
  ].join('\n');
}

function writeJson(stdout: (chunk: string) => void, payload: unknown): void {
  stdout(`${JSON.stringify(payload, null, 2)}\n`);
}

/** Executes the Kinetik CLI against injectable stdio and working directory handles. */
export async function runCli(argv: readonly string[], io: CliIo = {}): Promise<number> {
  const cwd = io.cwd ?? process.cwd();
  const stdout = io.stdout ?? ((chunk: string) => process.stdout.write(chunk));
  const stderr = io.stderr ?? ((chunk: string) => process.stderr.write(chunk));

  const { positionals, flags } = parseArgs(argv);
  const jsonMode = flags.json === true;

  if (flags.help || positionals.length === 0) {
    if (flags.version && !flags.help) {
      if (jsonMode) {
        writeJson(stdout, { name: '@maetek/kinetik-cli', version: MCP_SERVER_VERSION });
      } else {
        stdout(`${MCP_SERVER_VERSION}\n`);
      }
      return 0;
    }
    stdout(formatHelp());
    return 0;
  }

  if (flags.version) {
    if (jsonMode) {
      writeJson(stdout, { name: '@maetek/kinetik-cli', version: MCP_SERVER_VERSION });
    } else {
      stdout(`${MCP_SERVER_VERSION}\n`);
    }
    return 0;
  }

  const [command, subcommand, third] = positionals;

  try {
    if (command === 'init') {
      const result = runInitCommand({
        cwd,
        name: getStringFlag(flags, 'name'),
        force: flags.force === true,
      });
      if (jsonMode) {
        writeJson(stdout, result);
      } else if (result.ok) {
        stdout(`${renderAnsiBadge('agent', 'Initialized')} ${result.configPath}\n`);
        for (const dir of result.createdDirs) {
          stdout(`Created ${path.relative(cwd, dir) || dir}/\n`);
        }
      } else {
        stderr(`${result.error.message}\n`);
      }
      return result.ok ? 0 : 1;
    }

    if (command === 'tokens' && subcommand === 'build') {
      const result = runTokensBuildCommand({
        cwd,
        outDir: getStringFlag(flags, 'out'),
        targets: parseTokenTargets(getStringFlag(flags, 'targets')),
      });
      if (jsonMode) {
        writeJson(stdout, result);
      } else {
        stdout(
          `${renderAnsiBadge('agent', 'Tokens built')}: ${result.files.length} files in ${result.outDir}\n`,
        );
      }
      return 0;
    }

    if (command === 'generate' && subcommand === 'screen') {
      const screenName = third ?? getStringFlag(flags, 'name');
      if (!screenName) {
        throw new Error('Missing screen name. Usage: kinetik generate screen <name>');
      }
      const result = runGenerateScreenCommand({
        cwd,
        name: screenName,
        targets: parseUiTargets(getStringFlag(flags, 'targets')),
        outDir: getStringFlag(flags, 'out'),
        screensDir: getStringFlag(flags, 'screens-dir'),
        force: flags.force === true,
      });
      if (jsonMode) {
        writeJson(stdout, result);
      } else if (result.ok) {
        stdout(
          `${renderAnsiBadge('agent', 'Generated screen')} ${result.screenId}: ${result.files.length} files\n`,
        );
      } else {
        stderr(`${result.error.message}\n`);
      }
      return result.ok ? 0 : 1;
    }

    if (command === 'validate') {
      const file = getStringFlag(flags, 'file');
      const kindRaw = getStringFlag(flags, 'kind');
      if ((file && !kindRaw) || (!file && kindRaw)) {
        throw new Error('Flags --file and --kind must be provided together.');
      }
      const kind =
        kindRaw === 'config' ||
        kindRaw === 'product' ||
        kindRaw === 'ruleset' ||
        kindRaw === 'workflow' ||
        kindRaw === 'screen'
          ? (kindRaw as ValidationKind)
          : undefined;
      if (kindRaw && !kind) {
        throw new Error(
          `Invalid --kind "${kindRaw}". Expected config, product, ruleset, workflow, or screen.`,
        );
      }
      const result = runValidateCommand({
        cwd,
        configPath: getStringFlag(flags, 'config'),
        file,
        kind,
        strict: flags.strict === true || flags.strict === 'true',
      });
      if (jsonMode) {
        writeJson(stdout, result);
      } else {
        // `ok: false` with every file valid can only mean --strict rejected the warnings.
        const failedStrict = !result.ok && result.invalidCount === 0;
        const label = result.ok ? 'Valid' : failedStrict ? 'Failed (strict)' : 'Invalid';
        const warningCount = result.warnings.length;
        const warningSuffix =
          warningCount > 0 ? `, ${warningCount} warning${warningCount === 1 ? '' : 's'}` : '';
        stdout(
          `${renderAnsiBadge('agent', label)}: ${result.validCount}/${result.checkedFiles} files valid${warningSuffix}\n`,
        );
        for (const fileResult of result.results) {
          if (fileResult.valid) {
            continue;
          }
          const displayPath = path.relative(cwd, fileResult.file) || fileResult.file;
          stderr(`Invalid ${fileResult.kind} ${displayPath}:\n`);
          for (const issue of fileResult.issues) {
            stderr(`  [${issue.code}] (${issue.path}): ${issue.message}\n`);
          }
        }
        for (const warning of result.warnings) {
          stderr(`Warning [${warning.code}] (${warning.path}): ${warning.message}\n`);
        }
        for (const note of result.notes) {
          stdout(`Note [${note.code}] (${note.path}): ${note.message}\n`);
        }
      }
      return result.ok ? 0 : 1;
    }

    if (command === 'simulate') {
      const inputPath = getStringFlag(flags, 'input') ?? subcommand;
      if (!inputPath) {
        throw new Error('Missing simulation input file. Usage: kinetik simulate --input <path>');
      }
      const parseOptionalNonNeg = (key: string): number | undefined => {
        const raw = getStringFlag(flags, key);
        if (raw === undefined) {
          return undefined;
        }
        const n = Number(raw);
        if (!Number.isFinite(n) || n < 0) {
          throw new Error(`Flag --${key} must be a non-negative finite number.`);
        }
        return n;
      };
      if (flags.chaos === true) {
        const resolvedPath = path.resolve(cwd, inputPath);
        const raw = JSON.parse(readFileSync(resolvedPath, 'utf8')) as unknown;
        const result = await runChaosSimulation(raw);
        if (jsonMode) {
          writeJson(stdout, result);
        } else {
          if (result.stage === 'input') {
            // Nothing ran, so there is no retry count or single-charge verdict to report.
            stdout(`${renderAnsiBadge('agent', 'Chaos not run')}: invalid input\n`);
          } else if (result.invariants.evaluated) {
            stdout(
              `${renderAnsiBadge('agent', result.ok ? 'Chaos passed' : 'Chaos failed')} retries=${result.retriesPerformed} singleCharge=${result.invariants.singleChargePreserved}\n`,
            );
          } else {
            stdout(
              `${renderAnsiBadge('agent', 'Chaos failed')} stage=${result.stage} retries=${result.retriesPerformed}\n`,
            );
          }
          if (result.error) {
            const subject = result.error.event
              ? `Event "${result.error.event}" failed`
              : result.stage === 'input'
                ? undefined
                : `Chaos ${result.stage} step failed`;
            const code = result.error.code ? ` [${result.error.code}]` : '';
            stderr(
              subject
                ? `${subject}${code}: ${result.error.message}\n`
                : `${result.error.message}\n`,
            );
          } else if (!result.ok) {
            for (const detail of result.invariants.details) {
              stderr(`${detail}\n`);
            }
          }
        }
        return result.ok ? 0 : 1;
      }
      const result = runSimulateCommand({
        cwd,
        inputPath,
        invariants: flags.invariants === true,
        candidatePath: getStringFlag(flags, 'candidate'),
        maxDeltaMinor: parseOptionalNonNeg('max-delta-minor'),
        maxDeltaPercent: parseOptionalNonNeg('max-delta-percent'),
      });
      if (jsonMode) {
        writeJson(stdout, result);
      } else if (result.ok && result.invariants) {
        stdout(
          `${renderAnsiBadge('agent', 'Invariants passed')} scenarios=${result.invariants.scenariosEvaluated}\n`,
        );
      } else if (result.ok && result.regression) {
        stdout(
          `${renderAnsiBadge('agent', 'Regression passed')} changed=${result.regression.changedCount}/${result.regression.scenariosEvaluated}\n`,
        );
      } else if (result.ok && result.quote) {
        stdout(
          `${renderAnsiBadge('agent', 'Simulated')} eligible=${result.quote.eligible} totalMinor=${result.quote.totalMinor}\n`,
        );
      } else if (result.invariants || result.regression) {
        // The batch ran; say which scenarios failed instead of a bare "Simulation failed".
        if (result.invariants) {
          stderr(
            `Invariants failed: ${result.invariants.violations.length} violation(s) across ${result.invariants.scenariosEvaluated} evaluated scenario(s)\n`,
          );
          for (const violation of result.invariants.violations) {
            stderr(`  [${violation.code}] ${violation.scenarioId}: ${violation.message}\n`);
          }
        }
        if (result.regression) {
          stderr(
            `Regression failed: ${result.regression.violationCount} violation(s) across ${result.regression.scenariosEvaluated} evaluated scenario(s)\n`,
          );
          for (const diff of result.regression.diffs) {
            if (diff.violated) {
              stderr(`  ${diff.scenarioId}: ${diff.reasons.join('; ')}\n`);
            }
          }
          for (const invalid of result.regression.invalidScenarios ?? []) {
            stderr(`  [INVALID_SCENARIO] ${invalid.scenarioId}: ${invalid.message}\n`);
          }
        }
      } else {
        stderr(
          `${result.error?.message ?? result.workflowRun?.error?.message ?? 'Simulation failed'}\n`,
        );
      }
      return result.ok ? 0 : 1;
    }

    if (command === 'replay') {
      const result = await runReplayCommand({
        cwd,
        inputPath: getStringFlag(flags, 'input'),
        candidatePath: getStringFlag(flags, 'candidate'),
        url: getStringFlag(flags, 'url'),
        token: getStringFlag(flags, 'token'),
        tenantId: getStringFlag(flags, 'tenant'),
        sessionId: getStringFlag(flags, 'session'),
        audit: flags.audit === true,
        fetch: io.fetch,
      });
      if (jsonMode) {
        writeJson(stdout, result);
      } else if (result.ok && result.replay) {
        stdout(
          `${renderAnsiBadge('agent', 'Replayed')} session=${result.replay.sessionId} match=${result.replay.initialQuote.deterministicMatch} delta=${result.replay.initialQuote.deltaMinor}\n`,
        );
      } else if (result.ok && result.audit) {
        stdout(
          `${renderAnsiBadge('agent', 'Audit')} session=${result.audit.sessionId} digest=${result.audit.integrity.canonicalDigest.slice(0, 12)}\n`,
        );
      } else {
        stderr(`${result.error?.message ?? 'Replay failed'}\n`);
      }
      return result.ok ? 0 : 1;
    }

    if (command === 'reconcile') {
      const url = getStringFlag(flags, 'url');
      const token = getStringFlag(flags, 'token');
      if (!url || !token) {
        throw new Error(
          'Missing required flags. Usage: kinetik reconcile --url <api> --token <admin> [--dry-run] [--json]',
        );
      }
      const parsePosFlag = (key: string): number | undefined => {
        const raw = getStringFlag(flags, key);
        if (raw === undefined) {
          return undefined;
        }
        const n = Number(raw);
        if (!Number.isFinite(n) || n <= 0) {
          throw new Error(`Flag --${key} must be a positive finite number.`);
        }
        return n;
      };
      const result = await runReconcileCommand({
        url,
        token,
        tenantId: getStringFlag(flags, 'tenant'),
        dryRun: flags['dry-run'] === true,
        maxAutoResumeAgeHours: parsePosFlag('max-age-hours'),
        holdWarningHours: parsePosFlag('hold-warning-hours'),
        limit: parsePosFlag('limit'),
        fetch: io.fetch,
      });
      if (jsonMode) {
        writeJson(stdout, result);
      } else if (result.ok && result.report) {
        const s = result.report.summary;
        stdout(
          `${renderAnsiBadge('agent', result.report.dryRun ? 'Reconcile (dry-run)' : 'Reconcile')} pending=${s.scannedPendingCount} resumed=${s.resumedCount} manual=${s.manualInterventionCount} expiringHolds=${s.expiringHoldCount} shortfalls=${s.shortfallCount}\n`,
        );
      } else {
        stderr(`${result.error?.message ?? 'Reconciliation failed'}\n`);
      }
      return result.ok ? 0 : 1;
    }

    if (command === 'mcp') {
      const env = io.env ?? process.env;
      const apiUrl =
        getStringFlag(flags, 'api-url') ?? getStringFlag(flags, 'url') ?? env.KINETIK_API_URL;
      const token = getStringFlag(flags, 'token') ?? env.KINETIK_API_TOKEN;
      const tenantId = getStringFlag(flags, 'tenant') ?? env.KINETIK_TENANT_ID;
      const mcpConfig: McpRuntimeConfig = {
        cwd,
        ...(apiUrl ? { apiUrl } : {}),
        ...(token ? { token } : {}),
        ...(tenantId ? { tenantId } : {}),
        ...(io.fetch ? { fetchImpl: io.fetch } : {}),
      };
      if (io.startMcp) {
        await io.startMcp(mcpConfig);
      } else {
        await startMcpStdioServer(mcpConfig);
      }
      return 0;
    }

    throw new Error(`Unknown command "${positionals.join(' ')}". Run "kinetik --help" for usage.`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (jsonMode) {
      writeJson(stdout, { ok: false, error: { message } });
    } else {
      stderr(`${message}\n`);
    }
    return 1;
  }
}
