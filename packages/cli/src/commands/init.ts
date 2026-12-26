import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { KINETIK_CONFIG_FILENAME, type KinetikConfig, detectWorkspaceConfig } from '../config';

export interface InitCommandOptions {
  cwd: string;
  name?: string;
  force?: boolean;
}

export interface InitCommandResult {
  ok: true;
  command: 'init';
  configPath: string;
  overwritten: boolean;
  config: KinetikConfig;
  /** Absolute paths of the configured domain directories this run created. */
  createdDirs: string[];
}

export interface InitCommandFailure {
  ok: false;
  command: 'init';
  error: {
    code: 'CONFIG_EXISTS';
    message: string;
    configPath: string;
  };
}

/**
 * Writes a `kinetik.config.json` manifest detected from the target workspace directory and
 * creates the domain directories it names, so `kinetik validate --strict` passes on a fresh project.
 */
export function runInitCommand(
  options: InitCommandOptions,
): InitCommandResult | InitCommandFailure {
  const cwd = path.resolve(options.cwd);
  const configPath = path.join(cwd, KINETIK_CONFIG_FILENAME);
  const alreadyExists = existsSync(configPath);

  if (alreadyExists && !options.force) {
    return {
      ok: false,
      command: 'init',
      error: {
        code: 'CONFIG_EXISTS',
        message: `${KINETIK_CONFIG_FILENAME} already exists. Re-run with --force to overwrite.`,
        configPath,
      },
    };
  }

  const config = detectWorkspaceConfig(cwd, options.name);
  mkdirSync(cwd, { recursive: true });
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');

  const createdDirs: string[] = [];
  for (const relDir of [
    config.domain.productsDir,
    config.domain.ruleSetsDir,
    config.domain.workflowsDir,
    config.domain.screensDir,
  ]) {
    const dirPath = path.resolve(cwd, relDir);
    if (existsSync(dirPath)) {
      continue;
    }
    mkdirSync(dirPath, { recursive: true });
    // Empty directories are not tracked by git; without this a fresh clone would be missing them.
    writeFileSync(path.join(dirPath, '.gitkeep'), '', 'utf8');
    createdDirs.push(dirPath);
  }

  return {
    ok: true,
    command: 'init',
    configPath,
    overwritten: alreadyExists,
    config,
    createdDirs,
  };
}
