import { readFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { type FetchLike, KinetikClientError, createKinetikClient } from '@maetek/kinetik-client';
import type { CheckoutSession, QuoteResult } from '@maetek/kinetik-core';
import {
  BRAND_PALETTE,
  KINETIK_TARGET_PRESETS,
  KINETIK_W3C_TOKENS,
  flattenTokens,
} from '@maetek/kinetik-tokens';
import { LAYOUT_ARCHETYPE_RULES, REFERENCE_SCREEN_ARCHETYPES } from '@maetek/kinetik-ui/archetypes';
import { z } from 'zod';
import { runReplayInProcess } from './commands/replay';
import { runInvariantsInProcess, runSimulateInProcess } from './commands/simulate';
import { type ValidationKind, validateDomainDocument } from './commands/validate';
import { validateScreenDocument } from './screen-components';
import { KINETIK_UI_TAXONOMY } from './taxonomy';
import { CLI_VERSION } from './version';

export const MCP_PROTOCOL_VERSION = '2024-11-05';
export const MCP_SERVER_NAME = '@maetek/kinetik-cli';
export const MCP_SERVER_VERSION = CLI_VERSION;

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpRuntimeConfig {
  apiUrl?: string;
  token?: string;
  tenantId?: string;
  fetchImpl?: FetchLike;
  cwd?: string;
}

const CART_INPUT_SCHEMA = {
  type: 'object',
  description: 'Cart context passed to evaluatePricing().',
  properties: {
    quantity: { type: 'integer', minimum: 1, default: 1 },
    inputs: {
      type: 'object',
      description: 'Customer input fields matching product.inputSchema (e.g. origin, vehicleTier).',
    },
    metrics: {
      type: 'object',
      description: 'Metered numeric facts (e.g. { distanceMiles: 4, durationMinutes: 12 }).',
    },
    promoCodes: { type: 'array', items: { type: 'string' } },
    customer: { type: 'object', description: 'Optional trusted customer attributes.' },
    metadata: { type: 'object' },
  },
} as const;

const ENVIRONMENT_INPUT_SCHEMA = {
  type: 'object',
  description:
    'Optional environment context. When provided, `timestamp` is required and `geofences` is an object keyed by fence name (not an array).',
  required: ['timestamp'],
  properties: {
    timestamp: { type: 'string', description: 'ISO-8601 timestamp string.' },
    hourOfDay: { type: 'integer', minimum: 0, maximum: 23 },
    dayOfWeek: { type: 'integer', minimum: 0, maximum: 6 },
    demandRatio: { type: 'number', minimum: 0 },
    region: { type: 'string' },
    geofences: {
      type: 'object',
      description: 'Map of geofence name -> polygon array of { lat, lng } points.',
    },
    metadata: { type: 'object' },
  },
} as const;

const SIMULATION_EVENT_INPUT_SCHEMA = {
  type: 'object',
  required: ['event', 'actor'],
  properties: {
    event: { type: 'string', description: 'Workflow transition event name (e.g. "TRIP_STARTED").' },
    actor: {
      type: 'object',
      required: ['id', 'role'],
      properties: {
        id: { type: 'string' },
        role: { type: 'string', enum: ['customer', 'operator', 'admin', 'system'] },
      },
    },
    payload: { type: 'object' },
    idempotencyKey: { type: 'string' },
    timestamp: { type: 'string' },
  },
} as const;

const SIMULATION_SESSION_INPUT_SCHEMA = {
  type: 'object',
  description: 'Optional starting session overrides for workflow simulation.',
  properties: {
    id: { type: 'string' },
    productId: { type: 'string' },
    quoteId: { type: 'string' },
    timestamp: { type: 'string' },
    initialContext: { type: 'object' },
  },
} as const;

export const MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'kinetik_list_tokens',
    description:
      'Lists canonical @maetek/kinetik-tokens W3C tokens, CSS variables, and target presets.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        prefix: { type: 'string', description: 'Optional dot-path filter (e.g. "color.brand").' },
      },
    },
  },
  {
    name: 'kinetik_list_components',
    description:
      'Returns the @maetek/kinetik-ui adaptive primitives and commerce component taxonomy.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        category: {
          type: 'string',
          enum: ['provider', 'adaptive_primitive', 'commerce_component'],
        },
      },
    },
  },
  {
    name: 'kinetik_get_archetype_rules',
    description: 'Returns enforceable Zod layout archetype rules and reference screens per target.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        target: { type: 'string', enum: ['web', 'desktop', 'mobile'] },
      },
    },
  },
  {
    name: 'kinetik_validate_screen',
    description:
      'Validates a screen definition (inline `screen` or `screenPath` JSON file) against @maetek/kinetik-ui/archetypes.',
    inputSchema: {
      type: 'object',
      properties: {
        screen: { type: 'object', description: 'ScreenArchetypeDefinition payload.' },
        screenPath: {
          type: 'string',
          description: 'Path to a ScreenArchetypeDefinition JSON file on disk.',
        },
      },
    },
  },
  {
    name: 'kinetik_validate_domain',
    description:
      'Validates a config, product, ruleset, workflow, or screen JSON document (inline `document` or `documentPath` file).',
    inputSchema: {
      type: 'object',
      required: ['kind'],
      properties: {
        kind: { type: 'string', enum: ['config', 'product', 'ruleset', 'workflow', 'screen'] },
        document: { description: 'Raw JSON value to validate.' },
        documentPath: {
          type: 'string',
          description: 'Path to a JSON file on disk to validate.',
        },
        registeredCustomEffects: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Optional registered CUSTOM effect handler names to check workflow definitions against.',
        },
      },
    },
  },
  {
    name: 'kinetik_simulate_pricing',
    description:
      'Runs deterministic in-process pricing evaluation via @maetek/kinetik-core (returns ok: true with quote.eligible: false when rejected by eligibility rules). Accepts inline objects or `*Path` JSON files (`productPath`, `ruleSetPath`). Example cart: { inputs: { vehicleTier: "standard" }, metrics: { distanceMiles: 4 }, quantity: 1 }. Example environment: { timestamp: "2026-12-24T18:00:00Z", hourOfDay: 18, geofences: { downtown: [{ lat: 37.7, lng: -122.5 }] } }.',
    inputSchema: {
      type: 'object',
      required: ['cart'],
      properties: {
        product: { type: 'object', description: 'Product definition matching ProductSchema.' },
        productPath: { type: 'string', description: 'Path to a Product JSON file on disk.' },
        ruleSet: { type: 'object', description: 'RuleSet definition matching RuleSetSchema.' },
        ruleSetPath: { type: 'string', description: 'Path to a RuleSet JSON file on disk.' },
        cart: CART_INPUT_SCHEMA,
        environment: ENVIRONMENT_INPUT_SCHEMA,
      },
    },
  },
  {
    name: 'kinetik_simulate_workflow',
    description:
      'Runs in-process pricing + checkout workflow state machine transitions via @maetek/kinetik-core. Blocks workflow simulation (returning ok: false with quote.trace) when pricing is ineligible. Accepts inline objects or `*Path` JSON files (`productPath`, `ruleSetPath`, `workflowPath`). Omits full pricing rule traces on eligible quotes (including workflow transition failures) unless `includeTraces: true`, and places `error` and `workflowRun` before `quote` on workflow failures. Example events: [{ event: "AUTHORIZE_PAYMENT", actor: { id: "u1", role: "customer" }, payload: { paymentMethodId: "pm_card" } }].',
    inputSchema: {
      type: 'object',
      required: ['cart'],
      properties: {
        product: { type: 'object', description: 'Product definition matching ProductSchema.' },
        productPath: { type: 'string', description: 'Path to a Product JSON file on disk.' },
        ruleSet: { type: 'object', description: 'RuleSet definition matching RuleSetSchema.' },
        ruleSetPath: { type: 'string', description: 'Path to a RuleSet JSON file on disk.' },
        cart: CART_INPUT_SCHEMA,
        environment: ENVIRONMENT_INPUT_SCHEMA,
        workflow: {
          type: 'object',
          description: 'CheckoutWorkflow definition matching CheckoutWorkflowSchema.',
        },
        workflowPath: {
          type: 'string',
          description: 'Path to a CheckoutWorkflow JSON file on disk.',
        },
        registeredCustomEffects: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of registered CUSTOM effect handler names.',
        },
        session: SIMULATION_SESSION_INPUT_SCHEMA,
        events: {
          type: 'array',
          description: 'Ordered sequence of transition events to simulate.',
          items: SIMULATION_EVENT_INPUT_SCHEMA,
        },
        includeTraces: {
          type: 'boolean',
          default: false,
          description:
            'Include full per-rule pricing trace on eligible quotes (default: false; always retained when quote.eligible is false).',
        },
      },
    },
  },
  {
    name: 'kinetik_replay_pricing',
    description:
      'Re-evaluates a checkout session quote (and optional metered final quote) against its pinned ruleset version to verify zero drift, and optionally diffs against a candidateRuleSet. Supports `*Path` file inputs (`sessionPath`, `quotePath`, `productPath`, `pinnedRuleSetPath`, `candidateRuleSetPath`).',
    inputSchema: {
      type: 'object',
      properties: {
        session: { type: 'object', description: 'CheckoutSession JSON object.' },
        sessionPath: {
          type: 'string',
          description: 'Path to a CheckoutSession JSON file on disk.',
        },
        quote: { type: 'object', description: 'StoredQuote JSON object.' },
        quotePath: { type: 'string', description: 'Path to a StoredQuote JSON file on disk.' },
        product: { type: 'object', description: 'Product definition matching ProductSchema.' },
        productPath: { type: 'string', description: 'Path to a Product JSON file on disk.' },
        pinnedRuleSet: {
          type: 'object',
          description: 'Original RuleSet version pinned when the quote was created.',
        },
        pinnedRuleSetPath: {
          type: 'string',
          description: 'Path to the pinned RuleSet JSON file on disk.',
        },
        candidateRuleSet: {
          type: 'object',
          description: 'Optional candidate RuleSet to diff line items and totals against.',
        },
        candidateRuleSetPath: {
          type: 'string',
          description: 'Optional path to a candidate RuleSet JSON file on disk.',
        },
      },
    },
  },
  {
    name: 'kinetik_check_rule_invariants',
    description:
      'Checks deterministic pricing invariants (non-negative totals, line-item sum equality, expected eligibility, min/max bounds, and monotonicity) across a batch of scenarios. A scenario that fails validation is reported as an `INVALID_SCENARIO` violation (overall `ok: false`) while the remaining scenarios are still evaluated. Supports `productPath`, `ruleSetPath`, and `scenariosPath`. Omits full traces and lineItems on passing scenarios by default unless `includeTraces: true` / `includeLineItems: true`.',
    inputSchema: {
      type: 'object',
      properties: {
        product: { type: 'object', description: 'Product definition matching ProductSchema.' },
        productPath: { type: 'string', description: 'Path to a Product JSON file on disk.' },
        ruleSet: { type: 'object', description: 'RuleSet definition matching RuleSetSchema.' },
        ruleSetPath: { type: 'string', description: 'Path to a RuleSet JSON file on disk.' },
        scenarios: {
          type: 'array',
          description:
            'Array of { id, cart, environment?, expectEligible?, minTotalMinor?, maxTotalMinor? }.',
          items: { type: 'object' },
        },
        scenariosPath: {
          type: 'string',
          description: 'Path to a JSON file containing the scenarios array.',
        },
        options: {
          type: 'object',
          description:
            'Optional { requireNonNegativeTotals, requireLineItemSumMatch, monotonicity }.',
        },
        includeTraces: {
          type: 'boolean',
          default: false,
          description:
            'Include full per-rule pricing traces on passing scenarios (default: false; failed scenarios always retain trace).',
        },
        includeLineItems: {
          type: 'boolean',
          default: false,
          description:
            'Include full lineItems on passing scenarios (default: false; passing scenarios return lineItemCount instead, while failed scenarios always retain full lineItems).',
        },
      },
    },
  },
  {
    name: 'kinetik_live_list_sessions',
    description:
      'Lists live checkout sessions from a running Kinetik API server (strictly read-only). Returns compact summaries by default (default limit 20); pass `includeFullDetails: true` or call `kinetik_live_get_session` for full session payloads.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        status: {
          type: 'string',
          enum: ['active', 'completed'],
          description: 'Optional session lifecycle status filter.',
        },
        state: { type: 'string', description: 'Optional workflow state filter.' },
        customerId: { type: 'string', description: 'Optional customer ID filter.' },
        operatorId: { type: 'string', description: 'Optional operator ID filter.' },
        limit: {
          type: 'integer',
          minimum: 1,
          default: 20,
          description: 'Maximum number of sessions to return (default: 20).',
        },
        cursor: {
          type: 'string',
          description: 'Pagination cursor returned by a previous list call.',
        },
        includeFullDetails: {
          type: 'boolean',
          default: false,
          description:
            'When true, returns full session objects including history, context, and idempotency keys (default: false).',
        },
        tenantId: {
          type: 'string',
          description: 'Optional X-Kinetik-Tenant header override.',
        },
      },
    },
  },
  {
    name: 'kinetik_live_get_session',
    description:
      'Fetches a live checkout session with its current UI step, available transitions, pending payment, quote summary, and payment ledger (strictly read-only).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string', description: 'Checkout session ID to inspect.' },
        tenantId: { type: 'string', description: 'Optional X-Kinetik-Tenant header override.' },
      },
    },
  },
  {
    name: 'kinetik_live_get_session_audit',
    description:
      'Fetches `/v1/checkout/sessions/:id/audit` cryptographic pricing audit record from a live Kinetik server (strictly read-only).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId'],
      properties: {
        sessionId: {
          type: 'string',
          description: 'Checkout session ID whose pricing audit record to inspect.',
        },
        tenantId: { type: 'string', description: 'Optional X-Kinetik-Tenant header override.' },
      },
    },
  },
  {
    name: 'kinetik_live_reconcile_preview',
    description:
      'Previews stuck transitions, expiring holds, and payment shortfalls on a live Kinetik server via GET /v1/admin/reconciliation (strictly read-only; never mutates live state).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        maxAutoResumeAgeHours: {
          type: 'number',
          exclusiveMinimum: 0,
          description: 'Maximum age in hours considered eligible for auto-resume in the preview.',
        },
        holdWarningHours: {
          type: 'number',
          exclusiveMinimum: 0,
          description: 'Threshold in hours before hold expiry to flag warning items.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          description: 'Maximum number of pending sessions to scan.',
        },
        tenantId: { type: 'string', description: 'Optional X-Kinetik-Tenant header override.' },
      },
    },
  },
];

const LIVE_TOOL_NAMES = new Set([
  'kinetik_live_list_sessions',
  'kinetik_live_get_session',
  'kinetik_live_get_session_audit',
  'kinetik_live_reconcile_preview',
]);

export const MCP_RESOURCES = [
  {
    uri: 'kinetik://tokens/w3c',
    name: 'Kinetik W3C Design Tokens',
    description: 'Canonical @maetek/kinetik-tokens W3C JSON definition and brand palette.',
    mimeType: 'application/json',
  },
  {
    uri: 'kinetik://archetypes/rules',
    name: 'Kinetik Layout Archetype Rules',
    description: 'Enforceable layout archetype constraints for web, desktop, and mobile.',
    mimeType: 'application/json',
  },
  {
    uri: 'kinetik://ui/taxonomy',
    name: 'Kinetik UI Component Taxonomy',
    description: 'Adaptive Kinetik.* primitives and commerce components catalog.',
    mimeType: 'application/json',
  },
] as const;

const ListTokensArgsSchema = z.object({ prefix: z.string().optional() }).strict();
const ListComponentsArgsSchema = z
  .object({
    category: z.enum(['provider', 'adaptive_primitive', 'commerce_component']).optional(),
  })
  .strict();
const GetArchetypeRulesArgsSchema = z
  .object({
    target: z.enum(['web', 'desktop', 'mobile']).optional(),
  })
  .strict();
const ValidateScreenArgsSchema = z.object({
  screen: z.record(z.string(), z.unknown()).optional(),
  screenPath: z.string().min(1).optional(),
});
const ValidateDomainArgsSchema = z.object({
  kind: z.enum(['config', 'product', 'ruleset', 'workflow', 'screen']),
  document: z.unknown().optional(),
  documentPath: z.string().min(1).optional(),
  registeredCustomEffects: z.array(z.string()).optional(),
});
const SimulatePricingArgsSchema = z.object({
  product: z.record(z.string(), z.unknown()).optional(),
  productPath: z.string().min(1).optional(),
  ruleSet: z.record(z.string(), z.unknown()).optional(),
  ruleSetPath: z.string().min(1).optional(),
  cart: z.record(z.string(), z.unknown()),
  environment: z.record(z.string(), z.unknown()).optional(),
});
const SimulateWorkflowArgsSchema = z.object({
  product: z.record(z.string(), z.unknown()).optional(),
  productPath: z.string().min(1).optional(),
  ruleSet: z.record(z.string(), z.unknown()).optional(),
  ruleSetPath: z.string().min(1).optional(),
  cart: z.record(z.string(), z.unknown()),
  environment: z.record(z.string(), z.unknown()).optional(),
  workflow: z.record(z.string(), z.unknown()).optional(),
  workflowPath: z.string().min(1).optional(),
  registeredCustomEffects: z.array(z.string()).optional(),
  session: z.record(z.string(), z.unknown()).optional(),
  events: z.array(z.record(z.string(), z.unknown())).optional(),
  includeTraces: z.boolean().optional(),
});
const ReplayPricingArgsSchema = z.object({
  session: z.record(z.string(), z.unknown()).optional(),
  sessionPath: z.string().min(1).optional(),
  quote: z.record(z.string(), z.unknown()).optional(),
  quotePath: z.string().min(1).optional(),
  product: z.record(z.string(), z.unknown()).optional(),
  productPath: z.string().min(1).optional(),
  pinnedRuleSet: z.record(z.string(), z.unknown()).optional(),
  pinnedRuleSetPath: z.string().min(1).optional(),
  candidateRuleSet: z.record(z.string(), z.unknown()).optional(),
  candidateRuleSetPath: z.string().min(1).optional(),
});
const CheckRuleInvariantsArgsSchema = z.object({
  product: z.record(z.string(), z.unknown()).optional(),
  productPath: z.string().min(1).optional(),
  ruleSet: z.record(z.string(), z.unknown()).optional(),
  ruleSetPath: z.string().min(1).optional(),
  // Items are validated one by one downstream so a bad scenario is reported, not fatal.
  scenarios: z.array(z.unknown()).optional(),
  scenariosPath: z.string().min(1).optional(),
  options: z.record(z.string(), z.unknown()).optional(),
  includeTraces: z.boolean().optional(),
  includeLineItems: z.boolean().optional(),
});

const LiveListSessionsArgsSchema = z
  .object({
    status: z.enum(['active', 'completed']).optional(),
    state: z.string().min(1).optional(),
    customerId: z.string().min(1).optional(),
    operatorId: z.string().min(1).optional(),
    limit: z.number().int().positive().optional(),
    cursor: z.string().min(1).optional(),
    includeFullDetails: z.boolean().optional(),
    tenantId: z.string().min(1).optional(),
  })
  .strict();

const LiveSessionIdArgsSchema = z
  .object({
    sessionId: z.string().min(1),
    tenantId: z.string().min(1).optional(),
  })
  .strict();

const LiveReconcilePreviewArgsSchema = z
  .object({
    maxAutoResumeAgeHours: z.number().positive().optional(),
    holdWarningHours: z.number().positive().optional(),
    limit: z.number().int().positive().optional(),
    tenantId: z.string().min(1).optional(),
  })
  .strict();

interface ToolCallResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

function toolTextResult(payload: unknown, isError = false): ToolCallResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

function invalidArgsResult(toolName: string, error: z.ZodError): ToolCallResult {
  const issues = error.issues.map((issue) => ({
    path: issue.path.join('.') || 'arguments',
    message: issue.message,
  }));
  const summary = issues.map((issue) => `${issue.path}: ${issue.message}`).join('; ');
  return toolTextResult(
    {
      ok: false,
      error: `Invalid arguments for "${toolName}": ${summary}`,
      issues,
    },
    true,
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Resolves either an inline JSON argument or a `*Path` JSON file on disk.
 */
export function loadJsonOrPath(
  value: unknown,
  filePath: string | undefined,
  label: string,
  cwd?: string,
): unknown {
  if (value !== undefined) {
    return value;
  }
  if (typeof filePath === 'string' && filePath.trim().length > 0) {
    const resolvedPath = path.resolve(cwd ?? process.cwd(), filePath);
    let rawText: string;
    try {
      rawText = readFileSync(resolvedPath, 'utf8');
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to read ${label} file "${filePath}": ${msg}`);
    }
    try {
      return JSON.parse(rawText) as unknown;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(`Invalid JSON in ${label} file "${filePath}": ${msg}`);
    }
  }
  throw new Error(`Missing required "${label}" (provide "${label}" or "${label}Path")`);
}

function loadOptionalJsonOrPath(
  value: unknown,
  filePath: string | undefined,
  label: string,
  cwd?: string,
): unknown {
  if (value === undefined && (filePath === undefined || filePath.trim().length === 0)) {
    return undefined;
  }
  return loadJsonOrPath(value, filePath, label, cwd);
}

function requireObjectRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isPlainRecord(value)) {
    throw new Error(`Expected "${label}" to be a JSON object`);
  }
  return value;
}

/**
 * Only the container is checked here: it must be an array. Each item is validated on its own
 * by `runInvariantsInProcess`, which reports a bad one as an `INVALID_SCENARIO` violation.
 */
function requireScenarioArray(value: unknown): unknown[] {
  const candidate =
    isPlainRecord(value) && Array.isArray(value.scenarios) ? value.scenarios : value;
  if (!Array.isArray(candidate)) {
    throw new Error('Expected "scenarios" to be an array of scenario objects');
  }
  return candidate as unknown[];
}

function omitQuoteTrace(quote: QuoteResult): Omit<QuoteResult, 'trace'> {
  const { trace: _trace, ...compact } = quote;
  return compact;
}

function missingLiveApiUrlResult(toolName: string): ToolCallResult {
  return toolTextResult(
    {
      ok: false,
      code: 'MCP_LIVE_API_UNCONFIGURED',
      error: `Live MCP tool "${toolName}" requires a Kinetik API URL. Configure it via "kinetik mcp --api-url <url> [--token <token>]" or set KINETIK_API_URL (and optional KINETIK_API_TOKEN).`,
    },
    true,
  );
}

function resolveLiveApiUrl(runtimeConfig?: McpRuntimeConfig): string | undefined {
  const configUrl = typeof runtimeConfig?.apiUrl === 'string' ? runtimeConfig.apiUrl.trim() : '';
  return configUrl.length > 0 ? configUrl : undefined;
}

function callDesignTimeTool(
  name: string,
  args: Record<string, unknown>,
  runtimeConfig?: McpRuntimeConfig,
): ToolCallResult | null {
  const cwd = runtimeConfig?.cwd;

  try {
    switch (name) {
      case 'kinetik_list_tokens': {
        const parsed = ListTokensArgsSchema.safeParse(args);
        if (!parsed.success) {
          return invalidArgsResult(name, parsed.error);
        }
        const { prefix } = parsed.data;
        const tokens = flattenTokens(KINETIK_W3C_TOKENS).filter((token) =>
          prefix ? token.path.startsWith(prefix) : true,
        );
        return toolTextResult({
          brandPalette: BRAND_PALETTE,
          targetPresets: KINETIK_TARGET_PRESETS,
          tokens,
        });
      }
      case 'kinetik_list_components': {
        const parsed = ListComponentsArgsSchema.safeParse(args);
        if (!parsed.success) {
          return invalidArgsResult(name, parsed.error);
        }
        const { category } = parsed.data;
        const components = KINETIK_UI_TAXONOMY.filter((entry) =>
          category ? entry.category === category : true,
        );
        return toolTextResult({ components });
      }
      case 'kinetik_get_archetype_rules': {
        const parsed = GetArchetypeRulesArgsSchema.safeParse(args);
        if (!parsed.success) {
          return invalidArgsResult(name, parsed.error);
        }
        const { target } = parsed.data;
        return toolTextResult({
          rules: target ? { [target]: LAYOUT_ARCHETYPE_RULES[target] } : LAYOUT_ARCHETYPE_RULES,
          references: target
            ? Object.values(REFERENCE_SCREEN_ARCHETYPES).filter((item) => item.target === target)
            : REFERENCE_SCREEN_ARCHETYPES,
        });
      }
      case 'kinetik_validate_screen': {
        const parsed = ValidateScreenArgsSchema.safeParse(args);
        if (!parsed.success) {
          return invalidArgsResult(name, parsed.error);
        }
        const screen = requireObjectRecord(
          loadJsonOrPath(parsed.data.screen, parsed.data.screenPath, 'screen', cwd),
          'screen',
        );
        const result = validateScreenDocument(screen);
        return toolTextResult(result, !result.valid);
      }
      case 'kinetik_validate_domain': {
        const parsed = ValidateDomainArgsSchema.safeParse(args);
        if (!parsed.success) {
          return invalidArgsResult(name, parsed.error);
        }
        const document = loadJsonOrPath(
          parsed.data.document,
          parsed.data.documentPath,
          'document',
          cwd,
        );
        const result = validateDomainDocument(
          parsed.data.kind as ValidationKind,
          document,
          parsed.data.registeredCustomEffects !== undefined
            ? { registeredCustomEffects: parsed.data.registeredCustomEffects }
            : undefined,
        );
        return toolTextResult(result, !result.valid);
      }
      case 'kinetik_simulate_pricing': {
        const parsed = SimulatePricingArgsSchema.safeParse(args);
        if (!parsed.success) {
          return invalidArgsResult(name, parsed.error);
        }
        const product = requireObjectRecord(
          loadJsonOrPath(parsed.data.product, parsed.data.productPath, 'product', cwd),
          'product',
        );
        const ruleSet = requireObjectRecord(
          loadJsonOrPath(parsed.data.ruleSet, parsed.data.ruleSetPath, 'ruleSet', cwd),
          'ruleSet',
        );
        const result = runSimulateInProcess({
          product,
          ruleSet,
          cart: parsed.data.cart,
          environment: parsed.data.environment,
        });
        return toolTextResult(result, !result.ok);
      }
      case 'kinetik_simulate_workflow': {
        const parsed = SimulateWorkflowArgsSchema.safeParse(args);
        if (!parsed.success) {
          return invalidArgsResult(name, parsed.error);
        }
        const product = requireObjectRecord(
          loadJsonOrPath(parsed.data.product, parsed.data.productPath, 'product', cwd),
          'product',
        );
        const ruleSet = requireObjectRecord(
          loadJsonOrPath(parsed.data.ruleSet, parsed.data.ruleSetPath, 'ruleSet', cwd),
          'ruleSet',
        );
        const workflow = requireObjectRecord(
          loadJsonOrPath(parsed.data.workflow, parsed.data.workflowPath, 'workflow', cwd),
          'workflow',
        );
        const includeTraces = parsed.data.includeTraces === true;
        const result = runSimulateInProcess({
          product,
          ruleSet,
          cart: parsed.data.cart,
          environment: parsed.data.environment,
          workflow,
          registeredCustomEffects: parsed.data.registeredCustomEffects,
          session: parsed.data.session,
          events: parsed.data.events,
        });
        const quote =
          !includeTraces && result.quote && result.quote.eligible
            ? omitQuoteTrace(result.quote)
            : result.quote;
        const payload =
          !result.ok && result.workflowRun?.error
            ? {
                ok: result.ok,
                command: result.command,
                error: result.workflowRun.error,
                workflowRun: result.workflowRun,
                ...(quote ? { quote } : {}),
              }
            : {
                ...result,
                ...(quote ? { quote } : {}),
              };
        return toolTextResult(payload, !result.ok);
      }
      case 'kinetik_replay_pricing': {
        const parsed = ReplayPricingArgsSchema.safeParse(args);
        if (!parsed.success) {
          return invalidArgsResult(name, parsed.error);
        }
        const session = requireObjectRecord(
          loadJsonOrPath(parsed.data.session, parsed.data.sessionPath, 'session', cwd),
          'session',
        );
        const quote = requireObjectRecord(
          loadJsonOrPath(parsed.data.quote, parsed.data.quotePath, 'quote', cwd),
          'quote',
        );
        const product = requireObjectRecord(
          loadJsonOrPath(parsed.data.product, parsed.data.productPath, 'product', cwd),
          'product',
        );
        const pinnedRuleSet = requireObjectRecord(
          loadJsonOrPath(
            parsed.data.pinnedRuleSet,
            parsed.data.pinnedRuleSetPath,
            'pinnedRuleSet',
            cwd,
          ),
          'pinnedRuleSet',
        );
        const candidateLoaded = loadOptionalJsonOrPath(
          parsed.data.candidateRuleSet,
          parsed.data.candidateRuleSetPath,
          'candidateRuleSet',
          cwd,
        );
        const candidateRuleSet =
          candidateLoaded !== undefined
            ? requireObjectRecord(candidateLoaded, 'candidateRuleSet')
            : undefined;
        const result = runReplayInProcess({
          session,
          quote,
          product,
          pinnedRuleSet,
          candidateRuleSet,
        });
        return toolTextResult(result, !result.ok);
      }
      case 'kinetik_check_rule_invariants': {
        const parsed = CheckRuleInvariantsArgsSchema.safeParse(args);
        if (!parsed.success) {
          return invalidArgsResult(name, parsed.error);
        }
        const product = requireObjectRecord(
          loadJsonOrPath(parsed.data.product, parsed.data.productPath, 'product', cwd),
          'product',
        );
        const ruleSet = requireObjectRecord(
          loadJsonOrPath(parsed.data.ruleSet, parsed.data.ruleSetPath, 'ruleSet', cwd),
          'ruleSet',
        );
        const scenarios = requireScenarioArray(
          loadJsonOrPath(parsed.data.scenarios, parsed.data.scenariosPath, 'scenarios', cwd),
        );
        const includeTraces = parsed.data.includeTraces === true;
        const includeLineItems = parsed.data.includeLineItems === true;
        const result = runInvariantsInProcess({
          product,
          ruleSet,
          scenarios,
          options: parsed.data.options,
        });
        if ((!includeTraces || !includeLineItems) && result.invariants) {
          const failedIds = new Set<string>();
          for (const violation of result.invariants.violations) {
            failedIds.add(violation.scenarioId);
            const lowerId = violation.details?.lowerScenarioId;
            const higherId = violation.details?.higherScenarioId;
            if (typeof lowerId === 'string') {
              failedIds.add(lowerId);
            }
            if (typeof higherId === 'string') {
              failedIds.add(higherId);
            }
          }
          const compactResults = result.invariants.results.map((entry) => {
            if (failedIds.has(entry.scenarioId)) {
              return entry;
            }
            if (!includeLineItems) {
              const {
                eligible,
                currency,
                subtotalMinor,
                totalMinor,
                lineItems,
                rejections,
                trace,
              } = entry.result;
              return {
                ...entry,
                result: {
                  eligible,
                  currency,
                  subtotalMinor,
                  totalMinor,
                  lineItemCount: lineItems.length,
                  ...(rejections.length > 0 ? { rejections } : {}),
                  ...(includeTraces ? { trace } : {}),
                },
              };
            }
            return {
              ...entry,
              result: omitQuoteTrace(entry.result),
            };
          });
          return toolTextResult(
            {
              ...result,
              invariants: {
                ...result.invariants,
                results: compactResults,
              },
            },
            !result.ok,
          );
        }
        return toolTextResult(result, !result.ok);
      }
      default:
        return null;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return toolTextResult(
      {
        ok: false,
        error: `Invalid arguments for "${name}": ${message}`,
      },
      true,
    );
  }
}

const DEFAULT_LIVE_LIST_LIMIT = 20;

function summarizeLiveSession(session: CheckoutSession): Record<string, unknown> {
  return {
    id: session.id,
    status: session.status,
    currentState: session.currentState,
    productId: session.productId,
    workflowId: session.workflowId,
    workflowVersion: session.workflowVersion,
    ...(session.quoteId !== undefined ? { quoteId: session.quoteId } : {}),
    ...(session.customerId !== undefined ? { customerId: session.customerId } : {}),
    ...(session.operatorId !== undefined ? { operatorId: session.operatorId } : {}),
    ...(session.quoteSummary !== undefined ? { quoteSummary: session.quoteSummary } : {}),
    ...(session.stateEnteredAt !== undefined ? { stateEnteredAt: session.stateEnteredAt } : {}),
    ...(session.stateTimeoutAt !== undefined ? { stateTimeoutAt: session.stateTimeoutAt } : {}),
    historyCount: Array.isArray(session.history) ? session.history.length : 0,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  };
}

const MIN_GLOBAL_URL_SECRET_LENGTH = 4;

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function pushSecretVariants(target: string[], rawValue: string, minLength = 1): void {
  if (rawValue.length >= minLength) {
    target.push(rawValue);
  }
  const decoded = safeDecodeURIComponent(rawValue);
  if (decoded !== rawValue && decoded.length >= minLength) {
    target.push(decoded);
  }
}

function collectParamValues(rawQueryOrHash: string, target: string[]): void {
  if (!rawQueryOrHash) {
    return;
  }
  for (const part of rawQueryOrHash.split('&')) {
    if (!part) {
      continue;
    }
    const eqIdx = part.indexOf('=');
    const rawValue = eqIdx >= 0 ? part.slice(eqIdx + 1) : part;
    pushSecretVariants(target, rawValue, MIN_GLOBAL_URL_SECRET_LENGTH);
  }
}

function sanitizeBaseUrl(rawUrl: string): { sanitized: string; secrets: string[] } {
  const secrets: string[] = [];
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username) {
      pushSecretVariants(secrets, parsed.username, MIN_GLOBAL_URL_SECRET_LENGTH);
      parsed.username = '';
    }
    if (parsed.password) {
      pushSecretVariants(secrets, parsed.password, MIN_GLOBAL_URL_SECRET_LENGTH);
      parsed.password = '';
    }
    if (parsed.search) {
      collectParamValues(parsed.search.slice(1), secrets);
      for (const [, value] of parsed.searchParams) {
        pushSecretVariants(secrets, value, MIN_GLOBAL_URL_SECRET_LENGTH);
      }
      parsed.search = '';
    }
    if (parsed.hash) {
      const rawHash = parsed.hash.slice(1);
      pushSecretVariants(secrets, rawHash, MIN_GLOBAL_URL_SECRET_LENGTH);
      collectParamValues(rawHash, secrets);
      parsed.hash = '';
    }
    return {
      sanitized: parsed.toString().replace(/\/+$/, ''),
      secrets,
    };
  } catch {
    const userinfoMatch = /^https?:\/\/([^/?#\s]+)@/i.exec(rawUrl);
    if (userinfoMatch?.[1]) {
      const userinfo = userinfoMatch[1];
      const colonIdx = userinfo.indexOf(':');
      if (colonIdx >= 0) {
        pushSecretVariants(secrets, userinfo.slice(0, colonIdx), MIN_GLOBAL_URL_SECRET_LENGTH);
        pushSecretVariants(secrets, userinfo.slice(colonIdx + 1), MIN_GLOBAL_URL_SECRET_LENGTH);
      } else {
        pushSecretVariants(secrets, userinfo, MIN_GLOBAL_URL_SECRET_LENGTH);
      }
    }
    const queryIdx = rawUrl.indexOf('?');
    const hashIdx = rawUrl.indexOf('#');
    if (queryIdx >= 0 && (hashIdx < 0 || queryIdx < hashIdx)) {
      const queryEnd = hashIdx >= 0 ? hashIdx : rawUrl.length;
      collectParamValues(rawUrl.slice(queryIdx + 1, queryEnd), secrets);
    }
    if (hashIdx >= 0) {
      const rawHash = rawUrl.slice(hashIdx + 1);
      pushSecretVariants(secrets, rawHash, MIN_GLOBAL_URL_SECRET_LENGTH);
      collectParamValues(rawHash, secrets);
    }
    return {
      sanitized: rawUrl.replace(/(https?:\/\/)[^/?#\s]+@/gi, '$1').replace(/[?#].*$/, ''),
      secrets,
    };
  }
}

function redactSecrets(text: string, secrets: readonly string[]): string {
  // Always strip userinfo, query strings, and hash fragments in-place on URLs (even short values).
  let result = text.replace(
    /(https?:\/\/)([^/?#\s"'<>]+)([^?#\s"'<>]*)([?#][^\s"'<>)]*)?/gi,
    (_match, scheme: string, authority: string, pathname: string) => {
      const atIdx = authority.lastIndexOf('@');
      const cleanAuthority = atIdx >= 0 ? authority.slice(atIdx + 1) : authority;
      return `${scheme}${cleanAuthority}${pathname}`;
    },
  );
  result = result.replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]');
  const uniqueSorted = Array.from(new Set(secrets.filter((secret) => secret.length > 0))).sort(
    (a, b) => b.length - a.length,
  );
  for (const secret of uniqueSorted) {
    result = result.split(secret).join('[REDACTED]');
  }
  return result;
}

function extractNetworkCause(error: unknown): string {
  if (error instanceof Error) {
    const nested = (error as Error & { cause?: unknown }).cause;
    if (nested instanceof Error) {
      const code = (nested as Error & { code?: unknown }).code;
      const detail = nested.message || error.message;
      return typeof code === 'string' ? `${code}: ${detail}` : detail;
    }
    const code = (error as Error & { code?: unknown }).code;
    return typeof code === 'string' ? `${code}: ${error.message}` : error.message;
  }
  return String(error);
}

async function callLiveTool(
  name: string,
  args: Record<string, unknown>,
  runtimeConfig?: McpRuntimeConfig,
): Promise<ToolCallResult | null> {
  if (!LIVE_TOOL_NAMES.has(name)) {
    return null;
  }

  const baseUrl = resolveLiveApiUrl(runtimeConfig);
  if (!baseUrl) {
    return missingLiveApiUrlResult(name);
  }

  const tenantId =
    (typeof args.tenantId === 'string' && args.tenantId.trim().length > 0
      ? args.tenantId.trim()
      : undefined) ?? runtimeConfig?.tenantId;
  const token = runtimeConfig?.token;

  const client = createKinetikClient({
    baseUrl,
    ...(tenantId ? { tenantId } : {}),
    ...(token ? { getAuthToken: () => token } : {}),
    ...(runtimeConfig?.fetchImpl ? { fetch: runtimeConfig.fetchImpl } : {}),
  });

  try {
    switch (name) {
      case 'kinetik_live_list_sessions': {
        const parsed = LiveListSessionsArgsSchema.safeParse(args);
        if (!parsed.success) {
          return invalidArgsResult(name, parsed.error);
        }
        const includeFullDetails = parsed.data.includeFullDetails === true;
        const response = await client.listSessions({
          status: parsed.data.status,
          state: parsed.data.state,
          customerId: parsed.data.customerId,
          operatorId: parsed.data.operatorId,
          limit: parsed.data.limit ?? DEFAULT_LIVE_LIST_LIMIT,
          cursor: parsed.data.cursor,
        });
        if (includeFullDetails) {
          return toolTextResult({ ok: true, ...response, includeFullDetails: true });
        }
        return toolTextResult({
          ok: true,
          sessions: response.sessions.map((session) => summarizeLiveSession(session)),
          nextCursor: response.nextCursor,
          includeFullDetails: false,
          hint: 'Showing compact session summaries (default limit 20). Call kinetik_live_get_session with a sessionId or pass includeFullDetails: true for full session payloads.',
        });
      }
      case 'kinetik_live_get_session': {
        const parsed = LiveSessionIdArgsSchema.safeParse(args);
        if (!parsed.success) {
          return invalidArgsResult(name, parsed.error);
        }
        const response = await client.getSession(parsed.data.sessionId);
        return toolTextResult({ ok: true, ...response });
      }
      case 'kinetik_live_get_session_audit': {
        const parsed = LiveSessionIdArgsSchema.safeParse(args);
        if (!parsed.success) {
          return invalidArgsResult(name, parsed.error);
        }
        const audit = await client.getSessionAudit(parsed.data.sessionId);
        return toolTextResult({ ok: true, audit });
      }
      case 'kinetik_live_reconcile_preview': {
        const parsed = LiveReconcilePreviewArgsSchema.safeParse(args);
        if (!parsed.success) {
          return invalidArgsResult(name, parsed.error);
        }
        // Strictly read-only: query GET /v1/admin/reconciliation (never POST /run).
        const report = await client.admin.getReconciliationReport({
          maxAutoResumeAgeHours: parsed.data.maxAutoResumeAgeHours,
          holdWarningHours: parsed.data.holdWarningHours,
          limit: parsed.data.limit,
        });
        return toolTextResult({ ok: true, dryRun: true, report });
      }
      default:
        return null;
    }
  } catch (error) {
    if (error instanceof KinetikClientError) {
      return toolTextResult(
        {
          ok: false,
          status: error.status,
          code: error.code,
          error: error.message,
          ...(error.details ? { details: error.details } : {}),
          ...(error.issues ? { issues: error.issues } : {}),
        },
        true,
      );
    }
    const { sanitized: sanitizedBaseUrl, secrets } = sanitizeBaseUrl(baseUrl);
    if (token) {
      secrets.push(token);
    }
    const cause = redactSecrets(extractNetworkCause(error), secrets);
    return toolTextResult(
      {
        ok: false,
        code: 'MCP_LIVE_API_UNREACHABLE',
        baseUrl: sanitizedBaseUrl,
        cause,
        error: `Could not reach Kinetik API at ${sanitizedBaseUrl}: ${cause}`,
        hint: `Could not reach Kinetik API at ${sanitizedBaseUrl}. Verify the server is running and check --api-url / KINETIK_API_URL.`,
      },
      true,
    );
  }
}

interface ParsedEnvelope {
  kind: 'valid';
  id: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

function parseJsonRpcEnvelope(
  raw: unknown,
): ParsedEnvelope | { kind: 'notification' } | { kind: 'invalid'; response: JsonRpcResponse } {
  if (!isPlainRecord(raw) || raw.jsonrpc !== '2.0' || typeof raw.method !== 'string') {
    return {
      kind: 'invalid',
      response: {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' },
      },
    };
  }

  // Per JSON-RPC 2.0, any message without an `id` member is a notification and gets no reply.
  if (!Object.hasOwn(raw, 'id') || raw.id === undefined) {
    return { kind: 'notification' };
  }

  const rawId = raw.id;
  if (rawId !== null && typeof rawId !== 'string' && typeof rawId !== 'number') {
    return {
      kind: 'invalid',
      response: {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' },
      },
    };
  }

  return {
    kind: 'valid',
    id: rawId,
    method: raw.method,
    params: isPlainRecord(raw.params) ? raw.params : undefined,
  };
}

function dispatchNonLiveMcpMethod(
  envelope: ParsedEnvelope,
  runtimeConfig?: McpRuntimeConfig,
): JsonRpcResponse {
  const { id, method, params } = envelope;

  switch (method) {
    case 'initialize':
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {
            tools: {},
            resources: {},
          },
          serverInfo: {
            name: MCP_SERVER_NAME,
            version: MCP_SERVER_VERSION,
          },
        },
      };
    case 'ping':
      return { jsonrpc: '2.0', id, result: {} };
    case 'tools/list':
      return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
    case 'tools/call': {
      const name = typeof params?.name === 'string' ? params.name : '';
      const rawArgs = params?.arguments;
      if (rawArgs !== undefined && !isPlainRecord(rawArgs)) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'Invalid params: arguments must be an object' },
        };
      }
      const args = rawArgs ?? {};
      if (LIVE_TOOL_NAMES.has(name)) {
        const baseUrl = resolveLiveApiUrl(runtimeConfig);
        if (!baseUrl) {
          return { jsonrpc: '2.0', id, result: missingLiveApiUrlResult(name) };
        }
        return {
          jsonrpc: '2.0',
          id,
          result: toolTextResult(
            {
              ok: false,
              error: `Live MCP tool "${name}" requires async dispatch; call handleMcpRequestAsync() or startMcpStdioServer().`,
            },
            true,
          ),
        };
      }
      const result = callDesignTimeTool(name, args, runtimeConfig);
      if (!result) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `Unknown tool: ${name}` },
        };
      }
      return { jsonrpc: '2.0', id, result };
    }
    case 'resources/list':
      return { jsonrpc: '2.0', id, result: { resources: MCP_RESOURCES } };
    case 'resources/read': {
      const uri = typeof params?.uri === 'string' ? params.uri : '';
      let payload: unknown;
      if (uri === 'kinetik://tokens/w3c') {
        payload = { brandPalette: BRAND_PALETTE, tokens: KINETIK_W3C_TOKENS };
      } else if (uri === 'kinetik://archetypes/rules') {
        payload = { rules: LAYOUT_ARCHETYPE_RULES, references: REFERENCE_SCREEN_ARCHETYPES };
      } else if (uri === 'kinetik://ui/taxonomy') {
        payload = { components: KINETIK_UI_TAXONOMY };
      } else {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32002, message: `Resource not found: ${uri}` },
        };
      }
      return {
        jsonrpc: '2.0',
        id,
        result: {
          contents: [
            {
              uri,
              mimeType: 'application/json',
              text: JSON.stringify(payload, null, 2),
            },
          ],
        },
      };
    }
    default:
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
  }
}

/** Synchronous JSON-RPC 2.0 request handler for design-time Kinetik MCP requests. */
export function handleMcpRequest(
  raw: unknown,
  runtimeConfig?: McpRuntimeConfig,
): JsonRpcResponse | null {
  const envelope = parseJsonRpcEnvelope(raw);
  if (envelope.kind === 'notification') {
    return null;
  }
  if (envelope.kind === 'invalid') {
    return envelope.response;
  }
  return dispatchNonLiveMcpMethod(envelope, runtimeConfig);
}

/** Async JSON-RPC 2.0 request handler supporting all 13 design-time and read-only live MCP tools. */
export async function handleMcpRequestAsync(
  raw: unknown,
  runtimeConfig?: McpRuntimeConfig,
): Promise<JsonRpcResponse | null> {
  const envelope = parseJsonRpcEnvelope(raw);
  if (envelope.kind === 'notification') {
    return null;
  }
  if (envelope.kind === 'invalid') {
    return envelope.response;
  }

  if (envelope.method === 'tools/call') {
    const name = typeof envelope.params?.name === 'string' ? envelope.params.name : '';
    const rawArgs = envelope.params?.arguments;
    if (rawArgs !== undefined && !isPlainRecord(rawArgs)) {
      return {
        jsonrpc: '2.0',
        id: envelope.id,
        error: { code: -32602, message: 'Invalid params: arguments must be an object' },
      };
    }
    if (LIVE_TOOL_NAMES.has(name)) {
      const result = await callLiveTool(name, rawArgs ?? {}, runtimeConfig);
      if (!result) {
        return {
          jsonrpc: '2.0',
          id: envelope.id,
          error: { code: -32602, message: `Unknown tool: ${name}` },
        };
      }
      return { jsonrpc: '2.0', id: envelope.id, result };
    }
  }

  return dispatchNonLiveMcpMethod(envelope, runtimeConfig);
}

export interface McpStdioOptions extends McpRuntimeConfig {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  runtimeConfig?: McpRuntimeConfig;
}

/** Starts a newline-delimited JSON-RPC 2.0 MCP server over stdio streams. */
export async function startMcpStdioServer(options: McpStdioOptions = {}): Promise<void> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const runtimeConfig: McpRuntimeConfig = {
    apiUrl: options.runtimeConfig?.apiUrl ?? options.apiUrl,
    token: options.runtimeConfig?.token ?? options.token,
    tenantId: options.runtimeConfig?.tenantId ?? options.tenantId,
    fetchImpl: options.runtimeConfig?.fetchImpl ?? options.fetchImpl,
    cwd: options.runtimeConfig?.cwd ?? options.cwd,
  };
  const rl = readline.createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      const errorResponse: JsonRpcResponse = {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      };
      output.write(`${JSON.stringify(errorResponse)}\n`);
      continue;
    }

    let response: JsonRpcResponse | null;
    try {
      response = await handleMcpRequestAsync(parsed, runtimeConfig);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Internal error';
      const reqId =
        isPlainRecord(parsed) &&
        (parsed.id === null || typeof parsed.id === 'string' || typeof parsed.id === 'number')
          ? parsed.id
          : null;
      response = {
        jsonrpc: '2.0',
        id: reqId,
        error: { code: -32603, message },
      };
    }
    if (response !== null) {
      output.write(`${JSON.stringify(response)}\n`);
    }
  }
}
