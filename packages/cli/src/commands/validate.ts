import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import {
  type CheckoutWorkflow,
  type WorkflowEffect,
  findOperatorMetricsPayloadWarnings,
  safeValidateProduct,
  safeValidateRuleSet,
  safeValidateWorkflow,
  validateWorkflowGraph,
} from '@maetek/kinetik-core';
import {
  KINETIK_CONFIG_FILENAME,
  type KinetikConfig,
  KinetikConfigSchema,
  loadKinetikConfig,
} from '../config';
import { validateScreenDocument } from '../screen-components';

export type ValidationKind = 'config' | 'product' | 'ruleset' | 'workflow' | 'screen';

export interface StructuredIssue {
  code: string;
  path: string;
  message: string;
}

export interface DocumentValidationResult {
  valid: boolean;
  kind: ValidationKind;
  issues: StructuredIssue[];
  /** Problems that leave the document valid but fail `--strict` (e.g. `OPERATOR_METRICS_PAYLOAD_KEYS`). */
  warnings?: StructuredIssue[];
  requiredCustomEffects?: string[];
}

export interface FileValidationResult extends DocumentValidationResult {
  file: string;
}

export interface ValidateCommandOptions {
  cwd: string;
  configPath?: string;
  file?: string;
  kind?: ValidationKind;
  strict?: boolean;
  registeredCustomEffects?: string[];
}

export interface ValidateCommandResult {
  ok: boolean;
  command: 'validate';
  checkedFiles: number;
  validCount: number;
  invalidCount: number;
  results: FileValidationResult[];
  /** Problems that do not invalidate a file but fail `--strict` (e.g. `DOMAIN_DIR_MISSING`). */
  warnings: StructuredIssue[];
  /** Informational notes that never affect `ok`, even under `--strict` (e.g. `DOMAIN_DIR_EMPTY`). */
  notes: StructuredIssue[];
}

export interface CustomEffectCollectionResult {
  requiredCustomEffects: string[];
  issues: StructuredIssue[];
}

/**
 * Inspects `onEnterEffects`, `onExitEffects`, and `transition.effects` across a workflow,
 * returning the sorted unique list of `CUSTOM` effect handler names and any static issues.
 */
export function collectCustomEffectNames(
  workflow: Pick<CheckoutWorkflow, 'states'>,
  registeredCustomEffects?: readonly string[],
): CustomEffectCollectionResult {
  const names = new Set<string>();
  const issues: StructuredIssue[] = [];
  const registered =
    registeredCustomEffects !== undefined ? new Set(registeredCustomEffects) : undefined;

  const inspectEffects = (effects: readonly WorkflowEffect[] | undefined, basePath: string) => {
    if (!effects) {
      return;
    }
    for (let i = 0; i < effects.length; i += 1) {
      const effect = effects[i];
      if (!effect || effect.type !== 'CUSTOM') {
        continue;
      }
      const rawName = effect.params?.name;
      const namePath = `${basePath}.${i}.params.name`;
      if (typeof rawName !== 'string' || rawName.trim().length === 0) {
        issues.push({
          code: 'MISSING_CUSTOM_EFFECT_NAME',
          path: namePath,
          message: `CUSTOM workflow effect at "${basePath}.${i}" must specify a non-empty string params.name.`,
        });
        continue;
      }
      names.add(rawName);
      if (registered !== undefined && !registered.has(rawName)) {
        issues.push({
          code: 'UNKNOWN_CUSTOM_EFFECT',
          path: namePath,
          message: `CUSTOM workflow effect "${rawName}" is not in registeredCustomEffects.`,
        });
      }
    }
  };

  for (const [stateKey, node] of Object.entries(workflow.states)) {
    if (!node) {
      continue;
    }
    inspectEffects(node.onEnterEffects, `states.${stateKey}.onEnterEffects`);
    inspectEffects(node.onExitEffects, `states.${stateKey}.onExitEffects`);
    for (let tIdx = 0; tIdx < node.transitions.length; tIdx += 1) {
      const transition = node.transitions[tIdx];
      if (!transition) {
        continue;
      }
      inspectEffects(transition.effects, `states.${stateKey}.transitions.${tIdx}.effects`);
    }
  }

  return {
    requiredCustomEffects: Array.from(names).sort(),
    issues,
  };
}

/** Pure domain document validator reused by both the CLI and `kinetik mcp`. */
export function validateDomainDocument(
  kind: ValidationKind,
  raw: unknown,
  options?: { registeredCustomEffects?: readonly string[] },
): DocumentValidationResult {
  if (kind === 'config') {
    const parsed = KinetikConfigSchema.safeParse(raw);
    if (parsed.success) {
      return { valid: true, kind, issues: [] };
    }
    return {
      valid: false,
      kind,
      issues: parsed.error.issues.map((issue) => ({
        code: 'SCHEMA_INVALID',
        path: issue.path.length > 0 ? issue.path.join('.') : '$',
        message: issue.message,
      })),
    };
  }

  if (kind === 'product') {
    const parsed = safeValidateProduct(raw);
    if (parsed.success) {
      return { valid: true, kind, issues: [] };
    }
    return {
      valid: false,
      kind,
      issues: parsed.error.issues.map((issue) => ({
        code: issue.code ?? 'VALIDATION_ERROR',
        path: issue.path || '$',
        message: issue.message,
      })),
    };
  }

  if (kind === 'ruleset') {
    const parsed = safeValidateRuleSet(raw);
    if (parsed.success) {
      return { valid: true, kind, issues: [] };
    }
    return {
      valid: false,
      kind,
      issues: parsed.error.issues.map((issue) => ({
        code: issue.code ?? 'VALIDATION_ERROR',
        path: issue.path || '$',
        message: issue.message,
      })),
    };
  }

  if (kind === 'workflow') {
    const parsed = safeValidateWorkflow(raw);
    if (!parsed.success) {
      return {
        valid: false,
        kind,
        issues: parsed.error.issues.map((issue) => ({
          code: issue.code ?? 'VALIDATION_ERROR',
          path: issue.path || '$',
          message: issue.message,
        })),
      };
    }

    const graphIssues = validateWorkflowGraph(parsed.data);
    const customEffects = collectCustomEffectNames(parsed.data, options?.registeredCustomEffects);
    const issues: StructuredIssue[] = [
      ...graphIssues.map((issue) => ({
        code: issue.code,
        path: issue.path || '$',
        message: issue.message,
      })),
      ...customEffects.issues,
    ];

    const workflowWarnings: StructuredIssue[] = findOperatorMetricsPayloadWarnings(parsed.data).map(
      (warning) => ({
        code: warning.code,
        path: warning.path || '$',
        message: warning.message,
      }),
    );

    return {
      valid: issues.length === 0,
      kind,
      issues,
      ...(workflowWarnings.length > 0 ? { warnings: workflowWarnings } : {}),
      requiredCustomEffects: customEffects.requiredCustomEffects,
    };
  }

  const screenResult = validateScreenDocument(raw);
  if (screenResult.valid) {
    return { valid: true, kind, issues: [] };
  }
  return {
    valid: false,
    kind,
    issues: screenResult.issues.map((issue) => ({
      code: issue.code,
      path: issue.path,
      message: issue.message,
    })),
  };
}

function collectJsonFiles(dirPath: string): string[] {
  if (!existsSync(dirPath)) {
    return [];
  }
  const results: string[] = [];
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectJsonFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.json')) {
      results.push(full);
    }
  }
  return results.sort();
}

function validateJsonFile(
  filePath: string,
  kind: ValidationKind,
  options?: { registeredCustomEffects?: readonly string[] },
): FileValidationResult {
  try {
    const content = readFileSync(filePath, 'utf8');
    const raw = JSON.parse(content) as unknown;
    return { file: filePath, ...validateDomainDocument(kind, raw, options) };
  } catch (error) {
    return {
      file: filePath,
      kind,
      valid: false,
      issues: [
        {
          code: 'JSON_READ_ERROR',
          path: '$',
          message: error instanceof Error ? error.message : String(error),
        },
      ],
    };
  }
}

/** Validates a single file or all Kinetik config & domain JSON directories in a workspace. */
export function runValidateCommand(options: ValidateCommandOptions): ValidateCommandResult {
  const cwd = path.resolve(options.cwd);
  const results: FileValidationResult[] = [];
  const warnings: StructuredIssue[] = [];
  const notes: StructuredIssue[] = [];
  const domainOptions =
    options.registeredCustomEffects !== undefined
      ? { registeredCustomEffects: options.registeredCustomEffects }
      : undefined;

  if (options.file && options.kind) {
    const targetPath = path.resolve(cwd, options.file);
    results.push(validateJsonFile(targetPath, options.kind, domainOptions));
  } else {
    const configPath = options.configPath
      ? path.resolve(cwd, options.configPath)
      : path.join(cwd, KINETIK_CONFIG_FILENAME);
    const configExists = existsSync(configPath);
    const baseDir = configExists ? path.dirname(configPath) : cwd;

    let domainDirs: KinetikConfig['domain'] = {
      productsDir: 'config/products',
      ruleSetsDir: 'config/rulesets',
      workflowsDir: 'config/workflows',
      screensDir: 'config/screens',
    };

    if (configExists) {
      const configResult = validateJsonFile(configPath, 'config', domainOptions);
      results.push(configResult);
      if (configResult.valid) {
        domainDirs = loadKinetikConfig(cwd, configPath).config.domain;
      }
    } else if (options.configPath) {
      results.push(validateJsonFile(configPath, 'config', domainOptions));
    }

    if (configExists || !options.configPath) {
      const dirSpecs: Array<{
        key: keyof KinetikConfig['domain'];
        dir: string;
        kind: ValidationKind;
      }> = [
        { key: 'productsDir', dir: domainDirs.productsDir, kind: 'product' },
        { key: 'ruleSetsDir', dir: domainDirs.ruleSetsDir, kind: 'ruleset' },
        { key: 'workflowsDir', dir: domainDirs.workflowsDir, kind: 'workflow' },
        { key: 'screensDir', dir: domainDirs.screensDir, kind: 'screen' },
      ];

      for (const spec of dirSpecs) {
        const resolvedDir = path.resolve(baseDir, spec.dir);
        if (!existsSync(resolvedDir)) {
          warnings.push({
            code: 'DOMAIN_DIR_MISSING',
            path: `domain.${spec.key}`,
            message: `Configured ${spec.kind} directory "${resolvedDir}" does not exist.`,
          });
          continue;
        }
        const files = collectJsonFiles(resolvedDir);
        if (files.length === 0) {
          // An existing but empty directory is the normal state right after `kinetik init`.
          notes.push({
            code: 'DOMAIN_DIR_EMPTY',
            path: `domain.${spec.key}`,
            message: `Configured ${spec.kind} directory "${resolvedDir}" contains 0 .json files.`,
          });
          continue;
        }
        for (const file of files) {
          results.push(validateJsonFile(file, spec.kind, domainOptions));
        }
      }
    }
  }

  for (const item of results) {
    for (const warning of item.warnings ?? []) {
      warnings.push({ ...warning, path: `${item.file}#${warning.path}` });
    }
  }

  const validCount = results.filter((item) => item.valid).length;
  const invalidCount = results.length - validCount;
  const ok = invalidCount === 0 && !(options.strict && warnings.length > 0);

  return {
    ok,
    command: 'validate',
    checkedFiles: results.length,
    validCount,
    invalidCount,
    results,
    warnings,
    notes,
  };
}
