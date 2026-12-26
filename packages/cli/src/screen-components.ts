import {
  type ArchetypeValidationResult,
  safeValidateScreenArchetype,
} from '@maetek/kinetik-ui/archetypes';
import { KINETIK_UI_TAXONOMY } from './taxonomy';

export interface ScreenValidationIssue {
  code: string;
  path: string;
  message: string;
  target?: string;
}

export type ScreenValidationResult =
  | Extract<ArchetypeValidationResult, { valid: true }>
  | { valid: false; issues: ScreenValidationIssue[] };

/** `Kinetik.Page` and `KinetikPage` name the same built-in, so compare without the dot. */
function normalizeComponentName(name: string): string {
  return name.replace(/\./g, '');
}

/**
 * A name claims to be a Kinetik built-in when it is `Kinetik.<Something>` or
 * `Kinetik<Something>` (prefix-style, e.g. `KinetikTargetProvider`). Names without the prefix
 * belong to the app and are never checked.
 */
function claimsKinetikBuiltIn(name: string): boolean {
  return /^Kinetik(\.|[A-Z])/.test(name);
}

function levenshtein(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(
        (previous[j] ?? 0) + 1,
        (current[j - 1] ?? 0) + 1,
        (previous[j - 1] ?? 0) + cost,
      );
    }
    previous = current;
  }
  return previous[b.length] ?? 0;
}

function suggestComponentName(name: string, known: readonly string[]): string | undefined {
  const target = normalizeComponentName(name).toLowerCase();
  let best: { name: string; distance: number } | undefined;
  for (const candidate of known) {
    const distance = levenshtein(target, normalizeComponentName(candidate).toLowerCase());
    if (!best || distance < best.distance) {
      best = { name: candidate, distance };
    }
  }
  if (!best) {
    return undefined;
  }
  const threshold = Math.max(2, Math.floor(target.length / 4));
  return best.distance <= threshold ? best.name : undefined;
}

/**
 * Checks a screen's `components` list against the `@maetek/kinetik-ui` taxonomy, flagging
 * `Kinetik`-prefixed names that do not exist (`UNKNOWN_COMPONENT`). Non-string or missing
 * lists are left to the archetype schema.
 */
export function findUnknownKinetikComponents(components: unknown): ScreenValidationIssue[] {
  if (!Array.isArray(components)) {
    return [];
  }
  const builtIns = KINETIK_UI_TAXONOMY.map((entry) => entry.name).filter(claimsKinetikBuiltIn);
  const known = new Set(builtIns.map(normalizeComponentName));
  const issues: ScreenValidationIssue[] = [];

  components.forEach((name, index) => {
    if (typeof name !== 'string' || !claimsKinetikBuiltIn(name)) {
      return;
    }
    if (known.has(normalizeComponentName(name))) {
      return;
    }
    const suggestion = suggestComponentName(name, builtIns);
    issues.push({
      code: 'UNKNOWN_COMPONENT',
      path: `components.${index}`,
      message: `Component "${name}" is not exported by @maetek/kinetik-ui.${
        suggestion ? ` Did you mean "${suggestion}"?` : ''
      } Known Kinetik components: ${builtIns.join(', ')}.`,
    });
  });

  return issues;
}

/**
 * Screen validation shared by `kinetik validate` and the MCP `kinetik_validate_screen` tool:
 * the archetype rules from `@maetek/kinetik-ui/archetypes` plus the component-name check.
 */
export function validateScreenDocument(raw: unknown): ScreenValidationResult {
  const archetype = safeValidateScreenArchetype(raw);
  const components =
    typeof raw === 'object' && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>).components
      : undefined;
  const componentIssues = findUnknownKinetikComponents(components);
  if (archetype.valid && componentIssues.length === 0) {
    return archetype;
  }
  return { valid: false, issues: [...archetype.issues, ...componentIssues] };
}
