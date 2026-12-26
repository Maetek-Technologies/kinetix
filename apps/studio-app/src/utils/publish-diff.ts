import type { CheckoutWorkflow, Product, RuleSet } from '@maetek/kinetik-core';

export type PublishArtifactKind = 'product' | 'ruleSet' | 'workflow';

export interface PublishConflictItem {
  kind: PublishArtifactKind;
  id: string;
  label: string;
  localVersion: number;
  remoteVersion: number;
  local: Product | RuleSet | CheckoutWorkflow;
  remote: Product | RuleSet | CheckoutWorkflow;
  diffLines: string[];
}

export interface StudioBaseSnapshot {
  products: Product[];
  ruleSet: RuleSet;
  workflow: CheckoutWorkflow;
}

export type RebaseArtifactResolution =
  | 'auto_take_remote' // local unchanged vs base, remote changed -> silently adopt remote
  | 'auto_keep_local' // local changed vs base, remote unchanged -> keep local (no conflict)
  | 'merge_rules' // RuleSet only: both changed vs base -> merge by rule id; ask only per conflicting rule/field
  | 'manual_required'; // product/workflow changed on both sides, OR base unavailable -> user must pick 'local' | 'remote'

export type RebaseSide = 'local' | 'remote';
type CommerceRuleItem = RuleSet['rules'][number];

export type RuleSetMergeConflictReason =
  | 'both_modified' // same rule or field changed differently on both sides
  | 'both_added' // same rule id added on both sides with different content
  | 'local_modified_remote_deleted'
  | 'local_deleted_remote_modified'
  | 'both_reordered'; // both sides reordered the existing rules differently

export interface RuleSetMergeConflict {
  /** Stable key for storing the user's choice: `rule:<id>`, `field:<name>` or `order`. */
  key: string;
  kind: 'rule' | 'field' | 'order';
  /** Rule id, ruleset field name, or `rules` for the order conflict. */
  id: string;
  reason: RuleSetMergeConflictReason;
  /** `undefined` means "deleted / unset" on that side. */
  local: unknown;
  remote: unknown;
  base: unknown;
}

export interface RuleSetMergeResult {
  /**
   * Merged ruleset carrying the remote `version` (and remote audit fields), so publishing it uses
   * the server's current version for optimistic concurrency. Conflicts without a choice keep the
   * remote side here; do not publish while `unresolved` is non-empty.
   */
  merged: RuleSet;
  conflicts: RuleSetMergeConflict[];
  /** Keys of conflicts that have no entry in `choices`. */
  unresolved: string[];
  /** Human-readable lines for everything that merged without a prompt. */
  autoMerged: string[];
}

export interface RebaseArtifactPlan {
  kind: PublishArtifactKind;
  id: string;
  label: string;
  resolution: RebaseArtifactResolution;
  local: Product | RuleSet | CheckoutWorkflow;
  remote: Product | RuleSet | CheckoutWorkflow;
  diffLines: string[];
  /** Present when `resolution === 'merge_rules'`: the rule-level merge with no choices applied. */
  ruleSetMerge?: RuleSetMergeResult;
}

export function stripAuditAndVersion<T extends Product | RuleSet | CheckoutWorkflow>(
  artifact: T,
): Omit<T, 'version' | 'createdAt' | 'createdBy' | 'updatedAt' | 'updatedBy'> {
  const {
    version: _version,
    createdAt: _createdAt,
    createdBy: _createdBy,
    updatedAt: _updatedAt,
    updatedBy: _updatedBy,
    ...rest
  } = artifact as T & {
    createdAt?: unknown;
    createdBy?: unknown;
    updatedAt?: unknown;
    updatedBy?: unknown;
  };
  return rest as Omit<T, 'version' | 'createdAt' | 'createdBy' | 'updatedAt' | 'updatedBy'>;
}

export function classifyRebaseArtifact(
  local: Product | RuleSet | CheckoutWorkflow,
  remote: Product | RuleSet | CheckoutWorkflow,
  baseItem: Product | RuleSet | CheckoutWorkflow | undefined | null,
): RebaseArtifactResolution {
  if (!baseItem) {
    return 'manual_required';
  }
  const baseCanonical = stableStringify(stripAuditAndVersion(baseItem));
  const localChanged = stableStringify(stripAuditAndVersion(local)) !== baseCanonical;
  const remoteChanged = stableStringify(stripAuditAndVersion(remote)) !== baseCanonical;

  if (!localChanged && remoteChanged) {
    return 'auto_take_remote';
  }
  if (localChanged && !remoteChanged) {
    return 'auto_keep_local';
  }
  return 'manual_required';
}

export function buildRebasePlan(
  localWorkspace: StudioBaseSnapshot,
  remoteWorkspace: {
    products: Product[];
    ruleSets: RuleSet[];
    workflows: CheckoutWorkflow[];
  },
  baseWorkspace: StudioBaseSnapshot | null,
  conflicts: PublishConflictItem[],
): RebaseArtifactPlan[] {
  return conflicts.map((conflict) => {
    let local: Product | RuleSet | CheckoutWorkflow = conflict.local;
    let remote: Product | RuleSet | CheckoutWorkflow = conflict.remote;
    let baseItem: Product | RuleSet | CheckoutWorkflow | undefined;

    if (conflict.kind === 'product') {
      local = localWorkspace.products.find((item) => item.id === conflict.id) ?? conflict.local;
      remote = remoteWorkspace.products.find((item) => item.id === conflict.id) ?? conflict.remote;
      baseItem = baseWorkspace?.products.find((item) => item.id === conflict.id);
    } else if (conflict.kind === 'ruleSet') {
      local = localWorkspace.ruleSet.id === conflict.id ? localWorkspace.ruleSet : conflict.local;
      remote = remoteWorkspace.ruleSets.find((item) => item.id === conflict.id) ?? conflict.remote;
      baseItem =
        baseWorkspace && baseWorkspace.ruleSet.id === conflict.id
          ? baseWorkspace.ruleSet
          : undefined;
    } else {
      local = localWorkspace.workflow.id === conflict.id ? localWorkspace.workflow : conflict.local;
      remote = remoteWorkspace.workflows.find((item) => item.id === conflict.id) ?? conflict.remote;
      baseItem =
        baseWorkspace && baseWorkspace.workflow.id === conflict.id
          ? baseWorkspace.workflow
          : undefined;
    }

    const resolution = classifyRebaseArtifact(local, remote, baseItem);
    if (conflict.kind === 'ruleSet' && resolution === 'manual_required' && baseItem) {
      const ruleSetMerge = mergeRuleSet(baseItem as RuleSet, local as RuleSet, remote as RuleSet);
      if (ruleSetMerge) {
        return {
          kind: conflict.kind,
          id: conflict.id,
          label: conflict.label,
          resolution: 'merge_rules' as const,
          local,
          remote,
          diffLines: conflict.diffLines,
          ruleSetMerge,
        };
      }
    }

    return {
      kind: conflict.kind,
      id: conflict.id,
      label: conflict.label,
      resolution,
      local,
      remote,
      diffLines: conflict.diffLines,
    };
  });
}

const RULESET_NON_MERGED_KEYS = new Set([
  'id',
  'tenantId',
  'rules',
  'version',
  'createdAt',
  'createdBy',
  'updatedAt',
  'updatedBy',
]);

function hasUniqueRuleIds(rules: readonly CommerceRuleItem[]): boolean {
  return new Set(rules.map((rule) => rule.id)).size === rules.length;
}

/** Relative order of the ids that exist on both lists, taken from `order`. */
function commonOrder(order: readonly string[], other: ReadonlySet<string>): string {
  return order.filter((id) => other.has(id)).join('\u0000');
}

/**
 * Three-way merge of a RuleSet by rule id.
 *
 * - A rule changed, added or deleted on one side only is taken from that side.
 * - The same change on both sides is taken once.
 * - A rule changed differently on both sides, changed on one side and deleted on the other, or
 *   added on both sides with different content is a conflict that needs a per-rule choice.
 * - Ruleset-level fields (`name`, `currency`, `roundingMode`, `metadata`, …) merge the same way,
 *   one field at a time.
 * - Order follows the server; rules that exist only locally are placed after the rule they follow
 *   locally. When only the local side reordered existing rules, the local order is used instead.
 *
 * `choices` maps a conflict `key` to the side to keep. Returns `null` when the rulesets cannot be
 * merged by rule id (duplicate rule ids), in which case callers fall back to a whole-ruleset choice.
 */
export function mergeRuleSet(
  base: RuleSet,
  local: RuleSet,
  remote: RuleSet,
  choices: Readonly<Record<string, RebaseSide | undefined>> = {},
): RuleSetMergeResult | null {
  if (
    !hasUniqueRuleIds(base.rules) ||
    !hasUniqueRuleIds(local.rules) ||
    !hasUniqueRuleIds(remote.rules)
  ) {
    return null;
  }

  const conflicts: RuleSetMergeConflict[] = [];
  const unresolved: string[] = [];
  const autoMerged: string[] = [];

  const resolve = (conflict: RuleSetMergeConflict): RebaseSide => {
    conflicts.push(conflict);
    const choice = choices[conflict.key];
    if (choice === 'local' || choice === 'remote') {
      return choice;
    }
    unresolved.push(conflict.key);
    return 'remote';
  };

  // Ruleset-level fields
  const baseRecord = base as unknown as Record<string, unknown>;
  const localRecord = local as unknown as Record<string, unknown>;
  const remoteRecord = remote as unknown as Record<string, unknown>;
  const mergedRecord: Record<string, unknown> = { ...remoteRecord };
  const fieldKeys = [
    ...new Set([
      ...Object.keys(baseRecord),
      ...Object.keys(localRecord),
      ...Object.keys(remoteRecord),
    ]),
  ]
    .filter((key) => !RULESET_NON_MERGED_KEYS.has(key))
    .sort();
  for (const field of fieldKeys) {
    const baseJson = stableStringify(baseRecord[field]);
    const localJson = stableStringify(localRecord[field]);
    const remoteJson = stableStringify(remoteRecord[field]);
    let side: RebaseSide = 'remote';
    if (localJson === remoteJson || localJson === baseJson) {
      side = 'remote';
    } else if (remoteJson === baseJson) {
      side = 'local';
      autoMerged.push(`${field}: kept local change`);
    } else {
      side = resolve({
        key: `field:${field}`,
        kind: 'field',
        id: field,
        reason: 'both_modified',
        local: localRecord[field],
        remote: remoteRecord[field],
        base: baseRecord[field],
      });
    }
    if (localJson !== baseJson && remoteJson !== baseJson && localJson === remoteJson) {
      autoMerged.push(`${field}: same change on both sides`);
    } else if (side === 'remote' && remoteJson !== baseJson && localJson === baseJson) {
      autoMerged.push(`${field}: took server change`);
    }
    const value = side === 'local' ? localRecord[field] : remoteRecord[field];
    if (value === undefined) {
      delete mergedRecord[field];
    } else {
      mergedRecord[field] = value;
    }
  }

  // Rules, by id
  const baseRules = new Map(base.rules.map((rule) => [rule.id, rule]));
  const localRules = new Map(local.rules.map((rule) => [rule.id, rule]));
  const remoteRules = new Map(remote.rules.map((rule) => [rule.id, rule]));
  const mergedRules = new Map<string, CommerceRuleItem>();
  const allRuleIds = [
    ...new Set([
      ...remote.rules.map((rule) => rule.id),
      ...local.rules.map((rule) => rule.id),
      ...base.rules.map((rule) => rule.id),
    ]),
  ];

  for (const ruleId of allRuleIds) {
    const baseRule = baseRules.get(ruleId);
    const localRule = localRules.get(ruleId);
    const remoteRule = remoteRules.get(ruleId);
    const baseJson = stableStringify(baseRule);
    const localJson = stableStringify(localRule);
    const remoteJson = stableStringify(remoteRule);
    const localChanged = localJson !== baseJson;
    const remoteChanged = remoteJson !== baseJson;

    let side: RebaseSide;
    if (!localChanged && !remoteChanged) {
      side = 'remote';
    } else if (localJson === remoteJson) {
      side = 'remote';
      autoMerged.push(`rule ${ruleId}: same change on both sides`);
    } else if (!localChanged) {
      side = 'remote';
      autoMerged.push(
        `rule ${ruleId}: ${!baseRule ? 'added on server' : !remoteRule ? 'deleted on server' : 'took server change'}`,
      );
    } else if (!remoteChanged) {
      side = 'local';
      autoMerged.push(
        `rule ${ruleId}: ${!baseRule ? 'added locally' : !localRule ? 'deleted locally' : 'kept local change'}`,
      );
    } else {
      side = resolve({
        key: `rule:${ruleId}`,
        kind: 'rule',
        id: ruleId,
        reason: !baseRule
          ? 'both_added'
          : !remoteRule
            ? 'local_modified_remote_deleted'
            : !localRule
              ? 'local_deleted_remote_modified'
              : 'both_modified',
        local: localRule,
        remote: remoteRule,
        base: baseRule,
      });
    }

    const chosen = side === 'local' ? localRule : remoteRule;
    if (chosen) {
      mergedRules.set(ruleId, chosen);
    }
  }

  // Order: one side is the backbone, rules only on the other side go after their predecessor.
  const baseIds = base.rules.map((rule) => rule.id);
  const localIds = local.rules.map((rule) => rule.id);
  const remoteIds = remote.rules.map((rule) => rule.id);
  const baseIdSet = new Set(baseIds);
  const localReordered =
    commonOrder(localIds, baseIdSet) !== commonOrder(baseIds, new Set(localIds));
  const remoteReordered =
    commonOrder(remoteIds, baseIdSet) !== commonOrder(baseIds, new Set(remoteIds));
  let backbone: RebaseSide = 'remote';
  if (localReordered && !remoteReordered) {
    backbone = 'local';
    autoMerged.push('rule order: kept local order');
  } else if (
    localReordered &&
    remoteReordered &&
    commonOrder(localIds, new Set(remoteIds)) !== commonOrder(remoteIds, new Set(localIds))
  ) {
    backbone = resolve({
      key: 'order',
      kind: 'order',
      id: 'rules',
      reason: 'both_reordered',
      local: localIds,
      remote: remoteIds,
      base: baseIds,
    });
  }
  const backboneIds = backbone === 'local' ? localIds : remoteIds;
  const otherIds = backbone === 'local' ? remoteIds : localIds;
  const orderedIds = backboneIds.filter((id) => mergedRules.has(id));
  const placed = new Set(orderedIds);
  otherIds.forEach((id, index) => {
    if (!mergedRules.has(id) || placed.has(id)) {
      return;
    }
    let insertAt = 0;
    for (let prev = index - 1; prev >= 0; prev -= 1) {
      const at = orderedIds.indexOf(otherIds[prev] as string);
      if (at >= 0) {
        insertAt = at + 1;
        break;
      }
    }
    orderedIds.splice(insertAt, 0, id);
    placed.add(id);
  });

  const merged = {
    ...mergedRecord,
    id: remote.id,
    version: remote.version,
    rules: orderedIds.map((id) => mergedRules.get(id) as CommerceRuleItem),
  } as unknown as RuleSet;

  return { merged, conflicts, unresolved, autoMerged };
}

const MERGE_CONFLICT_REASON_TEXT: Record<RuleSetMergeConflictReason, string> = {
  both_modified: 'changed differently locally and on the server',
  both_added: 'added both locally and on the server with different content',
  local_modified_remote_deleted: 'changed locally, deleted on the server',
  local_deleted_remote_modified: 'deleted locally, changed on the server',
  both_reordered: 'rules reordered differently locally and on the server',
};

export function describeRuleSetMergeConflict(conflict: RuleSetMergeConflict): string {
  const subject =
    conflict.kind === 'rule'
      ? `Rule ${conflict.id}`
      : conflict.kind === 'field'
        ? `Field ${conflict.id}`
        : 'Rule order';
  return `${subject}: ${MERGE_CONFLICT_REASON_TEXT[conflict.reason]}`;
}

function normalizeForStableJson(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : normalizeForStableJson(item)));
  }
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    const entry = record[key];
    if (entry !== undefined) {
      sorted[key] = normalizeForStableJson(entry);
    }
  }
  return sorted;
}

export function stableStringify(value: unknown): string {
  if (value === undefined) {
    return 'undefined';
  }
  return JSON.stringify(normalizeForStableJson(value));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function formatScalar(value: unknown): string {
  if (value === undefined) {
    return '(unset)';
  }
  if (typeof value === 'string') {
    return JSON.stringify(value);
  }
  return String(value);
}

function getChangedObjectKeys(localVal: unknown, remoteVal: unknown): string[] {
  if (!isPlainObject(localVal) || !isPlainObject(remoteVal)) {
    return [];
  }
  const keys = new Set([...Object.keys(localVal), ...Object.keys(remoteVal)]);
  return [...keys]
    .sort()
    .filter((key) => stableStringify(localVal[key]) !== stableStringify(remoteVal[key]));
}

function formatFieldDiff(field: string, localVal: unknown, remoteVal: unknown): string {
  if (isPlainObject(localVal) || isPlainObject(remoteVal)) {
    const changedKeys = getChangedObjectKeys(localVal, remoteVal);
    if (changedKeys.length > 0) {
      return `${field}: modified (${changedKeys.join(', ')})`;
    }
    return `${field}: modified`;
  }
  if (Array.isArray(localVal) || Array.isArray(remoteVal)) {
    return `${field}: modified`;
  }
  return `${field}: local ${formatScalar(localVal)} vs remote ${formatScalar(remoteVal)}`;
}

export function diffProduct(local: Product, remote: Product): string[] {
  const lines: string[] = [];
  if (local.version !== remote.version) {
    lines.push(`version: local v${local.version} vs remote v${remote.version}`);
  }

  const fields: Array<keyof Product> = [
    'name',
    'slug',
    'description',
    'active',
    'baseCurrency',
    'archetype',
    'defaultWorkflowId',
    'defaultRuleSetId',
    'fulfillmentConfig',
    'metadata',
    'inputSchema',
  ];
  for (const field of fields) {
    if (stableStringify(local[field]) !== stableStringify(remote[field])) {
      lines.push(formatFieldDiff(field, local[field], remote[field]));
    }
  }

  return lines;
}

export function diffRuleSet(local: RuleSet, remote: RuleSet): string[] {
  const lines: string[] = [];
  if (local.version !== remote.version) {
    lines.push(`version: local v${local.version} vs remote v${remote.version}`);
  }

  const localRecord = local as unknown as Record<string, unknown>;
  const remoteRecord = remote as unknown as Record<string, unknown>;
  const headerFields = ['name', 'description', 'currency', 'roundingMode', 'metadata'];
  for (const field of headerFields) {
    if (stableStringify(localRecord[field]) !== stableStringify(remoteRecord[field])) {
      lines.push(formatFieldDiff(field, localRecord[field], remoteRecord[field]));
    }
  }

  const localRules = new Map(local.rules.map((rule) => [rule.id, rule]));
  const remoteRules = new Map(remote.rules.map((rule) => [rule.id, rule]));
  const allRuleIds = [...new Set([...localRules.keys(), ...remoteRules.keys()])].sort();

  for (const ruleId of allRuleIds) {
    const localRule = localRules.get(ruleId);
    const remoteRule = remoteRules.get(ruleId);
    if (localRule && !remoteRule) {
      lines.push(`rule ${ruleId}: added locally (not on server)`);
    } else if (!localRule && remoteRule) {
      lines.push(`rule ${ruleId}: removed locally / only on server`);
    } else if (
      localRule &&
      remoteRule &&
      stableStringify(localRule) !== stableStringify(remoteRule)
    ) {
      const changedFields = getChangedObjectKeys(localRule, remoteRule);
      const detail = changedFields.length > 0 ? ` (${changedFields.join(', ')})` : '';
      lines.push(`rule ${ruleId}: modified${detail}`);
    }
  }

  return lines;
}

export function diffWorkflow(local: CheckoutWorkflow, remote: CheckoutWorkflow): string[] {
  const lines: string[] = [];
  if (local.version !== remote.version) {
    lines.push(`version: local v${local.version} vs remote v${remote.version}`);
  }

  const headerFields: Array<keyof CheckoutWorkflow> = [
    'name',
    'initialState',
    'initialContextSchema',
    'metadata',
  ];
  for (const field of headerFields) {
    if (stableStringify(local[field]) !== stableStringify(remote[field])) {
      lines.push(formatFieldDiff(field, local[field], remote[field]));
    }
  }

  const allStateIds = [
    ...new Set([...Object.keys(local.states), ...Object.keys(remote.states)]),
  ].sort();

  for (const stateId of allStateIds) {
    const localState = Object.hasOwn(local.states, stateId) ? local.states[stateId] : undefined;
    const remoteState = Object.hasOwn(remote.states, stateId) ? remote.states[stateId] : undefined;
    if (localState && !remoteState) {
      lines.push(`state ${stateId}: added locally (not on server)`);
    } else if (!localState && remoteState) {
      lines.push(`state ${stateId}: removed locally / only on server`);
    } else if (
      localState &&
      remoteState &&
      stableStringify(localState) !== stableStringify(remoteState)
    ) {
      const changedFields = getChangedObjectKeys(localState, remoteState);
      const detail = changedFields.length > 0 ? ` (${changedFields.join(', ')})` : '';
      lines.push(`state ${stateId}: modified${detail}`);
    }
  }

  return lines;
}

export function detectPublishConflicts(
  localProducts: Product[],
  localRuleSet: RuleSet,
  localWorkflow: CheckoutWorkflow,
  remoteProducts: Product[],
  remoteRuleSets: RuleSet[],
  remoteWorkflows: CheckoutWorkflow[],
): PublishConflictItem[] {
  const conflicts: PublishConflictItem[] = [];

  for (const localProduct of localProducts) {
    const remoteProduct =
      remoteProducts.find((item) => item.id === localProduct.id) ??
      remoteProducts.find((item) => item.slug === localProduct.slug);
    if (remoteProduct && remoteProduct.version !== localProduct.version) {
      conflicts.push({
        kind: 'product',
        id: localProduct.id,
        label: localProducts.length === 1 ? 'Product' : `Product (${localProduct.slug})`,
        localVersion: localProduct.version,
        remoteVersion: remoteProduct.version,
        local: localProduct,
        remote: remoteProduct,
        diffLines: diffProduct(localProduct, remoteProduct),
      });
    }
  }

  const remoteRuleSet = remoteRuleSets.find((item) => item.id === localRuleSet.id);
  if (remoteRuleSet && remoteRuleSet.version !== localRuleSet.version) {
    conflicts.push({
      kind: 'ruleSet',
      id: localRuleSet.id,
      label: 'RuleSet',
      localVersion: localRuleSet.version,
      remoteVersion: remoteRuleSet.version,
      local: localRuleSet,
      remote: remoteRuleSet,
      diffLines: diffRuleSet(localRuleSet, remoteRuleSet),
    });
  }

  const remoteWorkflow = remoteWorkflows.find((item) => item.id === localWorkflow.id);
  if (remoteWorkflow && remoteWorkflow.version !== localWorkflow.version) {
    conflicts.push({
      kind: 'workflow',
      id: localWorkflow.id,
      label: 'Workflow',
      localVersion: localWorkflow.version,
      remoteVersion: remoteWorkflow.version,
      local: localWorkflow,
      remote: remoteWorkflow,
      diffLines: diffWorkflow(localWorkflow, remoteWorkflow),
    });
  }

  return conflicts;
}
