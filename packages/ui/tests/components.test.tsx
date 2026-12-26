import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  MemoryEventBusAdapter,
  MemoryPaymentAdapter,
  MemoryStorageAdapter,
} from '@maetek/kinetik-adapter-memory';
import { type FetchLike, createKinetikClient } from '@maetek/kinetik-client';
import type { CheckoutWorkflow, OnDemandService, QuoteResult, RuleSet } from '@maetek/kinetik-core';
import { KinetikProvider } from '@maetek/kinetik-react';
import { createKinetikServer } from '@maetek/kinetik-server';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CheckoutOrchestrator,
  type CustomProductFieldComponents,
  DynamicProductConfigurator,
  QuoteReceiptCard,
  formatMinorUnits,
} from '../src/index';

afterEach(() => {
  cleanup();
});

const rideProduct: OnDemandService = {
  id: 'prod_ride',
  tenantId: 'tnt_ui',
  slug: 'metroride-standard',
  name: 'MetroRide Standard',
  version: 1,
  description: 'City rides for up to 4 passengers.',
  archetype: 'on_demand_service',
  baseCurrency: 'USD',
  defaultRuleSetId: 'rs_ride',
  defaultWorkflowId: 'wf_ride',
  active: true,
  inputSchema: {
    type: 'object',
    required: ['origin', 'destination', 'vehicleTier', 'passengerCount'],
    properties: {
      origin: {
        type: 'object',
        format: 'coordinates',
        title: 'Pickup',
        'x-kinetik-widget': 'map_pin',
        properties: {
          lat: { type: 'number', minimum: -90, maximum: 90 },
          lng: { type: 'number', minimum: -180, maximum: 180 },
        },
        required: ['lat', 'lng'],
      },
      destination: {
        type: 'object',
        format: 'coordinates',
        title: 'Dropoff',
        'x-kinetik-widget': 'map_pin',
        properties: {
          lat: { type: 'number', minimum: -90, maximum: 90 },
          lng: { type: 'number', minimum: -180, maximum: 180 },
        },
        required: ['lat', 'lng'],
      },
      vehicleTier: {
        type: 'string',
        enum: ['standard', 'xl'],
        title: 'Vehicle Tier',
        'x-kinetik-widget': 'tier_select',
      },
      passengerCount: {
        type: 'integer',
        minimum: 1,
        maximum: 4,
        title: 'Passengers',
        'x-kinetik-widget': 'stepper',
      },
    },
  },
  fulfillmentConfig: {
    requiresOperatorMatch: true,
    requiresOriginDestination: true,
    supportsLiveMetering: true,
    serviceTiers: [
      { code: 'standard', label: 'Standard', capacity: 4 },
      { code: 'xl', label: 'XL', capacity: 6 },
    ],
  },
};

const rideRuleSet: RuleSet = {
  id: 'rs_ride',
  tenantId: 'tnt_ui',
  name: 'Pricing',
  version: 1,
  currency: 'USD',
  roundingMode: 'half_even',
  rules: [
    {
      id: 'base',
      name: 'Base',
      phase: 'base_rate',
      priority: 1,
      enabled: true,
      conditions: {},
      actions: [{ type: 'add_fixed', code: 'BASE', label: 'Base fare', amountMinor: 2368 }],
    },
  ],
};

const rideWorkflow: CheckoutWorkflow = {
  id: 'wf_ride',
  tenantId: 'tnt_ui',
  name: 'Ride Flow',
  version: 1,
  initialState: 'Quote',
  states: {
    Quote: {
      id: 'Quote',
      label: 'Quote',
      terminal: false,
      uiStepSchema: { stepType: 'payment_authorization', title: 'Confirm Ride' },
      transitions: [
        {
          event: 'AUTHORIZE_PAYMENT',
          target: 'PreAuthHold',
          allowedActors: ['customer'],
          payloadSchema: {
            type: 'object',
            required: ['paymentMethodId'],
            properties: { paymentMethodId: { type: 'string', minLength: 1 } },
          },
          effects: [{ type: 'CREATE_PAYMENT_HOLD' }],
        },
      ],
    },
    PreAuthHold: {
      id: 'PreAuthHold',
      label: 'Matching Driver',
      terminal: false,
      uiStepSchema: { stepType: 'awaiting_assignment', title: 'Finding a driver' },
      transitions: [
        {
          event: 'CANCEL',
          target: 'Cancelled',
          allowedActors: ['customer'],
          effects: [{ type: 'RELEASE_PAYMENT_HOLD' }],
        },
      ],
    },
    Cancelled: {
      id: 'Cancelled',
      label: 'Cancelled',
      terminal: true,
      uiStepSchema: { stepType: 'cancelled', title: 'Ride cancelled' },
      transitions: [],
    },
  },
};

async function createCheckout(requiresAction = false, authorizeLabel?: string) {
  const storage = new MemoryStorageAdapter();
  const payments = new MemoryPaymentAdapter({
    now: () => '2026-12-22T08:00:00Z',
    requiresAction: () => requiresAction,
  });
  const eventBus = new MemoryEventBusAdapter();
  const quoteNode = rideWorkflow.states.Quote;
  const workflowToSave: CheckoutWorkflow =
    authorizeLabel && quoteNode
      ? {
          ...rideWorkflow,
          states: {
            ...rideWorkflow.states,
            Quote: {
              ...quoteNode,
              transitions: quoteNode.transitions.map((t) => ({
                ...t,
                label: authorizeLabel,
              })),
            },
          },
        }
      : rideWorkflow;
  await storage.saveProduct('tnt_ui', rideProduct);
  await storage.saveRuleSet('tnt_ui', rideRuleSet);
  await storage.saveWorkflow('tnt_ui', workflowToSave);

  const server = createKinetikServer({
    storage,
    payments,
    eventBus,
    now: () => '2026-12-22T08:00:00Z',
    auth: { verifyRequest: () => ({ userId: 'u_1', role: 'customer', tenantId: 'tnt_ui' }) },
  });
  // Bridge cross-realm jsdom AbortSignal vs. Node undici RequestInit.
  const serverFetch: FetchLike = async (input, init) => {
    const { signal: _signal, ...rest } = init ?? {};
    return server.fetch(new Request(input, rest));
  };
  const client = createKinetikClient({
    baseUrl: 'http://kinetik.local',
    tenantId: 'tnt_ui',
    fetch: serverFetch,
  });

  const { quote } = await client.createQuote({
    productSlug: 'metroride-standard',
    inputs: {
      origin: { lat: 37.7749, lng: -122.4194 },
      destination: { lat: 37.7897, lng: -122.4014 },
      vehicleTier: 'standard',
      passengerCount: 2,
    },
  });
  const { session } = await client.createSession({ quoteId: quote.id });
  return { client, session, payments, storage };
}

describe('@maetek/kinetik-ui components', () => {
  it('formats standard and zero-decimal currencies properly', () => {
    expect(formatMinorUnits(2368, 'USD')).toBe('$23.68');
    expect(formatMinorUnits(1500, 'JPY')).toBe('¥1,500');
  });

  it('renders DynamicProductConfigurator, validates inputs, supports stepper & tier select', () => {
    const onSubmit = vi.fn();
    render(
      <DynamicProductConfigurator
        product={rideProduct}
        initialValues={{
          origin: { lat: 37.7749, lng: -122.4194 },
          destination: { lat: 37.7897, lng: -122.4014 },
          passengerCount: 1,
        }}
        onSubmit={onSubmit}
        submitLabel="Get Quote"
      />,
    );

    // Missing vehicleTier triggers validation alert
    fireEvent.click(screen.getByRole('button', { name: 'Get Quote' }));
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(onSubmit).not.toHaveBeenCalled();

    // Select tier and increment passenger stepper
    fireEvent.change(screen.getByLabelText(/Vehicle Tier/), { target: { value: 'standard' } });
    fireEvent.click(screen.getByRole('button', { name: 'Increase Passengers' }));
    fireEvent.click(screen.getByRole('button', { name: 'Get Quote' }));

    expect(onSubmit).toHaveBeenCalledWith({
      origin: { lat: 37.7749, lng: -122.4194 },
      destination: { lat: 37.7897, lng: -122.4014 },
      vehicleTier: 'standard',
      passengerCount: 2,
    });
  });

  it('renders QuoteReceiptCard with itemized lines, surge badge, and rejections', () => {
    const breakdown: QuoteResult = {
      eligible: true,
      currency: 'USD',
      rejections: [],
      lineItems: [
        {
          code: 'BASE_FARE',
          label: 'Standard base fare',
          amountMinor: 1470,
          ruleId: 'r1',
          ruleName: 'Base',
          phase: 'base_rate',
        },
        {
          code: 'PEAK_SURGE',
          label: 'Peak-hour surge (1.35x)',
          amountMinor: 514,
          ruleId: 'r2',
          ruleName: 'Surge',
          phase: 'modifiers',
        },
      ],
      subtotalMinor: 1984,
      totalMinor: 2368,
      phaseTotals: { base_rate: 1470, modifiers: 514, fees_and_taxes: 384 },
      trace: [],
      ruleSetId: 'rs_ride',
      ruleSetVersion: 1,
      productId: 'prod_ride',
      evaluatedAt: '2026-12-22T08:00:00Z',
    };

    const { rerender } = render(<QuoteReceiptCard breakdown={breakdown} />);
    expect(screen.getByText('Surge')).toBeTruthy();
    expect(screen.getByText('$23.68')).toBeTruthy();

    rerender(
      <QuoteReceiptCard
        rejections={[
          {
            code: 'PICKUP_OUT_OF_GEOFENCE',
            message: 'Pickup is outside the service zone.',
            ruleId: 'elig_1',
            ruleName: 'Geofence',
          },
        ]}
      />,
    );
    expect(screen.getByRole('alert').textContent).toContain('Pickup is outside the service zone.');
    expect(screen.getByRole('alert').textContent).not.toContain('PICKUP_OUT_OF_GEOFENCE');
  });

  it('DynamicProductConfigurator hideSubmit omits the built-in button while an external form button still submits', () => {
    const onSubmit = vi.fn();
    const initialValues = {
      origin: { lat: 37.7749, lng: -122.4194 },
      destination: { lat: 37.7897, lng: -122.4014 },
      vehicleTier: 'standard',
      passengerCount: 1,
    };
    const { rerender } = render(
      <DynamicProductConfigurator product={rideProduct} initialValues={initialValues} />,
    );
    // Without onSubmit the built-in button is still drawn (Studio's ProductBuilder relies on it).
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDefined();

    rerender(
      <>
        <DynamicProductConfigurator
          product={rideProduct}
          initialValues={initialValues}
          onSubmit={onSubmit}
          submitLabel="Get Quote"
          hideSubmit
          formId="ride-config-form"
        />
        <button type="submit" form="ride-config-form">
          Book now
        </button>
      </>,
    );
    expect(screen.queryByRole('button', { name: 'Get Quote' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull();
    const form = document.querySelector(
      '[data-kinetik-component="dynamic-product-configurator"]',
    ) as HTMLFormElement;
    expect(form.id).toBe('ride-config-form');
    expect(form.querySelector('button[type="submit"]')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Book now' }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({ passengerCount: 1 });
  });

  it('DynamicProductConfigurator renders customFieldComponents matched by key, widget, or format and leaves unpicked coordinates undefined', () => {
    const onSubmit = vi.fn();
    const observedInitialValues: Record<string, unknown> = {};

    const productWithWaypoint: OnDemandService = {
      ...rideProduct,
      inputSchema: {
        ...rideProduct.inputSchema,
        properties: {
          ...rideProduct.inputSchema.properties,
          waypoint: {
            type: 'object',
            format: 'coordinates',
            title: 'Waypoint',
            properties: {
              lat: { type: 'number', minimum: -90, maximum: 90 },
              lng: { type: 'number', minimum: -180, maximum: 180 },
            },
            required: ['lat', 'lng'],
          },
        },
      },
    };

    // First verify built-in coordinates inputs do not pre-fill { lat: 0, lng: 0 }
    const { unmount: unmountBuiltIn } = render(
      <DynamicProductConfigurator
        product={rideProduct}
        initialValues={{ vehicleTier: 'standard', passengerCount: 1 }}
        onSubmit={onSubmit}
        submitLabel="Request Ride"
      />,
    );

    const latInputs = screen.getAllByLabelText('Latitude') as HTMLInputElement[];
    expect(latInputs[0]?.value).toBe('');
    fireEvent.click(screen.getByRole('button', { name: 'Request Ride' }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getAllByRole('alert').length).toBeGreaterThan(0);
    unmountBuiltIn();

    // Now verify customFieldComponents matching by key ('origin'), widget ('map_pin'), and format ('coordinates')
    render(
      <DynamicProductConfigurator
        product={productWithWaypoint}
        initialValues={{ vehicleTier: 'standard', passengerCount: 2 }}
        onSubmit={onSubmit}
        submitLabel="Confirm Route"
        customFieldComponents={{
          origin: ({ name, label, value, onChange }) => {
            if (!(name in observedInitialValues)) {
              observedInitialValues[name] = value;
            }
            return (
              <button
                type="button"
                data-testid="custom-key-origin"
                onClick={() => onChange({ lat: 37.7749, lng: -122.4194 })}
              >
                Key Picker: {label} ({value ? 'picked' : 'unset'})
              </button>
            );
          },
          map_pin: ({ name, label, value, onChange }) => {
            if (!(name in observedInitialValues)) {
              observedInitialValues[name] = value;
            }
            return (
              <button
                type="button"
                data-testid={`custom-widget-${name}`}
                onClick={() => onChange({ lat: 37.7897, lng: -122.4014 })}
              >
                Widget Picker: {label} ({value ? 'picked' : 'unset'})
              </button>
            );
          },
          coordinates: ({ name, label, value, onChange }) => {
            if (!(name in observedInitialValues)) {
              observedInitialValues[name] = value;
            }
            return (
              <button
                type="button"
                data-testid={`custom-format-${name}`}
                onClick={() => onChange({ lat: 37.781, lng: -122.411 })}
              >
                Format Picker: {label} ({value ? 'picked' : 'unset'})
              </button>
            );
          },
        }}
      />,
    );

    expect(screen.getByTestId('custom-key-origin').textContent).toContain('unset');
    expect(screen.getByTestId('custom-widget-destination').textContent).toContain('unset');
    expect(screen.getByTestId('custom-format-waypoint').textContent).toContain('unset');
    expect(observedInitialValues).toEqual({
      origin: undefined,
      destination: undefined,
      waypoint: undefined,
    });

    // Submitting with unpicked required coordinates fails validation
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Route' }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getAllByRole('alert').length).toBeGreaterThan(0);

    // Pick coordinates via custom controls and submit
    fireEvent.click(screen.getByTestId('custom-key-origin'));
    fireEvent.click(screen.getByTestId('custom-widget-destination'));
    fireEvent.click(screen.getByTestId('custom-format-waypoint'));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Route' }));

    expect(onSubmit).toHaveBeenCalledWith({
      origin: { lat: 37.7749, lng: -122.4194 },
      destination: { lat: 37.7897, lng: -122.4014 },
      waypoint: { lat: 37.781, lng: -122.411 },
      vehicleTier: 'standard',
      passengerCount: 2,
    });
  });

  it('QuoteReceiptCard hides internal rejection codes by default while preserving data-kinetik-rejection and custom emptyMessage', () => {
    const rejections = [
      {
        code: 'PICKUP_OUT_OF_GEOFENCE',
        message: 'Pickup is outside the service zone.',
        ruleId: 'elig_1',
        ruleName: 'Geofence',
      },
    ];

    const { container, rerender } = render(
      <QuoteReceiptCard emptyMessage="Select pickup and dropoff to preview fare." />,
    );
    expect(screen.getByText('Select pickup and dropoff to preview fare.')).toBeTruthy();

    rerender(<QuoteReceiptCard isLoading loadingMessage="Fetching real-time pricing..." />);
    expect(screen.getByText('Fetching real-time pricing...')).toBeTruthy();

    rerender(<QuoteReceiptCard rejections={rejections} />);
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Pickup is outside the service zone.');
    expect(alert.textContent).not.toContain('PICKUP_OUT_OF_GEOFENCE');
    expect(
      container.querySelector('[data-kinetik-rejection="PICKUP_OUT_OF_GEOFENCE"]'),
    ).not.toBeNull();

    rerender(<QuoteReceiptCard rejections={rejections} showRejectionCodes />);
    expect(screen.getByRole('alert').textContent).toContain(
      'PICKUP_OUT_OF_GEOFENCE: Pickup is outside the service zone.',
    );
  });

  it('CheckoutOrchestrator passes pendingPayment to custom steps, disables default payment submit while pendingPayment is active, and humanizes screaming-snake event labels', async () => {
    const { client, session, payments } = await createCheckout(true);

    const { rerender, unmount } = render(
      <KinetikProvider client={client} tenantId="tnt_ui">
        <CheckoutOrchestrator
          sessionId={session.id}
          defaultPaymentMethodId="pm_test_card"
          onPaymentAction={async ({ paymentIntentId }) => {
            payments.completeCustomerAction('tnt_ui', paymentIntentId, 'succeeded');
          }}
        />
      </KinetikProvider>,
    );

    // Screaming-snake AUTHORIZE_PAYMENT is humanized to "Authorize payment"
    const authorizeBtn = (await screen.findByRole('button', {
      name: 'Authorize payment',
    })) as HTMLButtonElement;
    expect(authorizeBtn.disabled).toBe(false);
    expect(screen.queryByRole('button', { name: 'AUTHORIZE_PAYMENT' })).toBeNull();

    // Triggering payment enters requires_action -> pendingPayment becomes active
    fireEvent.click(authorizeBtn);
    await screen.findByRole('button', { name: 'Verify payment' });

    // Default payment submit button is disabled while pendingPayment is active
    expect(
      (screen.getByRole('button', { name: 'Authorize payment' }) as HTMLButtonElement).disabled,
    ).toBe(true);

    // Rerender with custom payment_authorization step and custom labels to verify pendingPayment forwarding
    rerender(
      <KinetikProvider client={client} tenantId="tnt_ui">
        <CheckoutOrchestrator
          sessionId={session.id}
          labels={{
            verifyPayment: 'Authenticate card',
            transitions: { CANCEL: 'Cancel ride request' },
          }}
          onPaymentAction={async ({ paymentIntentId }) => {
            payments.completeCustomerAction('tnt_ui', paymentIntentId, 'succeeded');
          }}
          customStepComponents={{
            payment_authorization: ({ pendingPayment }) => (
              <div data-testid="custom-payment-step">
                Pending PI: {pendingPayment ? pendingPayment.paymentIntentId : 'none'}
              </div>
            ),
          }}
        />
      </KinetikProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('custom-payment-step').textContent).toMatch(/Pending PI: pi_/);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Authenticate card' }));

    await waitFor(() => {
      expect(screen.getByText('Finding a driver')).toBeTruthy();
    });
    // Cancel transition in PreAuthHold respects labels.transitions override
    expect(screen.getByRole('button', { name: 'Cancel ride request' })).toBeTruthy();
    unmount();

    // Also verify WorkflowTransition.label takes precedence over humanized event name
    const labeled = await createCheckout(false, 'Pay & Request Driver');
    const { unmount: unmountLabeled } = render(
      <KinetikProvider client={labeled.client} tenantId="tnt_ui">
        <CheckoutOrchestrator
          sessionId={labeled.session.id}
          defaultPaymentMethodId="pm_test_card"
        />
      </KinetikProvider>,
    );
    expect(await screen.findByRole('button', { name: 'Pay & Request Driver' })).toBeTruthy();
    unmountLabeled();
  });

  it('ships optional base stylesheet using --kinetik-* custom properties without hardcoded hex colors', () => {
    const cssPath = resolve(__dirname, '../src/styles.css');
    expect(existsSync(cssPath)).toBe(true);
    const css = readFileSync(cssPath, 'utf8');
    expect(css).toContain('[data-kinetik-component="dynamic-product-configurator"]');
    expect(css).toContain('[data-kinetik-component="quote-receipt-card"]');
    expect(css).toContain('[data-kinetik-component="checkout-orchestrator"]');
    expect(css).toContain('var(--kinetik-color-');
    expect(css).toContain(
      'var(--kinetik-color-brand-foreground, var(--kinetik-color-text-inverse, #f8fafc))',
    );
    let withoutVarCalls = css;
    while (/var\([^()]*\)/.test(withoutVarCalls)) {
      withoutVarCalls = withoutVarCalls.replace(/var\([^()]*\)/g, 'VAR_REF');
    }
    expect(withoutVarCalls).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });

  it('drives CheckoutOrchestrator transitions and supports customStepComponents overrides', async () => {
    const { client, session } = await createCheckout();

    render(
      <KinetikProvider client={client} tenantId="tnt_ui">
        <CheckoutOrchestrator
          sessionId={session.id}
          defaultPaymentMethodId="pm_test_card"
          customStepComponents={{
            awaiting_assignment: ({ session: s, dispatchEvent }) => (
              <div data-testid="custom-radar">
                Custom Radar ({s.currentState})
                <button type="button" onClick={() => void dispatchEvent('CANCEL')}>
                  Abort Ride
                </button>
              </div>
            ),
          }}
        />
      </KinetikProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('Confirm Ride')).toBeTruthy();
    });
    expect(screen.getByText(/\$23\.68/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Authorize payment' }));

    await waitFor(() => {
      expect(screen.getByTestId('custom-radar').textContent).toContain('PreAuthHold');
    });

    fireEvent.click(screen.getByRole('button', { name: 'Abort Ride' }));

    await waitFor(() => {
      expect(screen.getByText('Ride cancelled')).toBeTruthy();
    });
  });

  it('lets the customer verify a 3-D Secure payment, and shows why it failed', async () => {
    const { client, session, payments } = await createCheckout(true);
    let result: 'succeeded' | 'failed' = 'failed';
    const secrets: string[] = [];
    const { unmount } = render(
      <KinetikProvider client={client} tenantId="tnt_ui">
        <CheckoutOrchestrator
          sessionId={session.id}
          defaultPaymentMethodId="pm_test_card"
          onPaymentAction={async ({ clientSecret, paymentIntentId }) => {
            secrets.push(clientSecret);
            payments.completeCustomerAction('tnt_ui', paymentIntentId, result);
            // The provider's webhook gets there first, so confirming finds nothing left to do.
            if (result === 'failed') {
              await client.confirmPayment(session.id).catch(() => {});
              throw new Error('Authentication failed');
            }
          }}
        />
      </KinetikProvider>,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Authorize payment' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Verify payment' }));
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBe('Authentication failed');
    });
    expect(screen.queryByRole('button', { name: 'Verify payment' })).toBeNull();

    result = 'succeeded';
    fireEvent.click(screen.getByRole('button', { name: 'Authorize payment' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Verify payment' }));
    await waitFor(() => {
      expect(screen.getByText('Finding a driver')).toBeTruthy();
    });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(secrets).toHaveLength(2);
    unmount();
  });

  it('DynamicProductConfigurator supports controlled values prop and composes back-to-back same-tick updates without losing the first change', () => {
    const onChange = vi.fn();
    const stableCustomFields: CustomProductFieldComponents = {
      origin: ({ onChange: setOrigin }) => (
        <button type="button" onClick={() => setOrigin({ lat: 37.71, lng: -122.41 })}>
          Pick Origin
        </button>
      ),
      destination: ({ onChange: setDest }) => (
        <button type="button" onClick={() => setDest({ lat: 37.79, lng: -122.4 })}>
          Pick Destination
        </button>
      ),
    };

    function ControlledHarness() {
      const [values, setValues] = useState<Record<string, unknown>>({
        vehicleTier: 'standard',
        passengerCount: 1,
      });
      return (
        <>
          <button
            type="button"
            onClick={() =>
              setValues((prev) => ({
                ...prev,
                origin: { lat: 37.77, lng: -122.42 },
                vehicleTier: 'xl',
              }))
            }
          >
            External Fill
          </button>
          <DynamicProductConfigurator
            product={rideProduct}
            values={values}
            onChange={(next) => {
              onChange(next);
              setValues(next);
            }}
            customFieldComponents={stableCustomFields}
          />
        </>
      );
    }

    render(
      <StrictMode>
        <ControlledHarness />
      </StrictMode>,
    );

    expect((screen.getByLabelText(/Vehicle Tier/) as HTMLSelectElement).value).toBe('standard');
    fireEvent.click(screen.getByRole('button', { name: 'External Fill' }));
    expect((screen.getByLabelText(/Vehicle Tier/) as HTMLSelectElement).value).toBe('xl');

    // Fire origin + destination updates back-to-back in the same React tick before re-render
    const originBtn = screen.getByRole('button', { name: 'Pick Origin' });
    const destBtn = screen.getByRole('button', { name: 'Pick Destination' });
    const tierSelect = screen.getByLabelText(/Vehicle Tier/);
    onChange.mockClear();
    act(() => {
      originBtn.click();
      destBtn.click();
    });
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenLastCalledWith({
      origin: { lat: 37.71, lng: -122.41 },
      destination: { lat: 37.79, lng: -122.4 },
      vehicleTier: 'xl',
      passengerCount: 1,
    });

    fireEvent.change(tierSelect, { target: { value: 'standard' } });
    expect(onChange).toHaveBeenCalledTimes(3);
    expect(onChange).toHaveBeenLastCalledWith({
      origin: { lat: 37.71, lng: -122.41 },
      destination: { lat: 37.79, lng: -122.4 },
      vehicleTier: 'standard',
      passengerCount: 1,
    });

    // Uncontrolled mode also composes same-tick coordinate axis updates without losing lat
    const uncontrolledOnChange = vi.fn();
    render(
      <StrictMode>
        <DynamicProductConfigurator
          product={rideProduct}
          initialValues={{ vehicleTier: 'standard', passengerCount: 1 }}
          onChange={uncontrolledOnChange}
        />
      </StrictMode>,
    );
    const latInputs = screen.getAllByLabelText('Latitude');
    const lngInputs = screen.getAllByLabelText('Longitude');
    act(() => {
      fireEvent.change(latInputs[0] as HTMLElement, { target: { value: '37.77' } });
      fireEvent.change(lngInputs[0] as HTMLElement, { target: { value: '-122.42' } });
    });
    expect(uncontrolledOnChange).toHaveBeenCalledTimes(2);
    expect(uncontrolledOnChange).toHaveBeenLastCalledWith({
      origin: { lat: 37.77, lng: -122.42 },
      vehicleTier: 'standard',
      passengerCount: 1,
    });
  });

  it('QuoteReceiptCard renders base_rate and modifiers above Subtotal, and fees_and_taxes between Subtotal and Total', () => {
    const breakdown: QuoteResult = {
      eligible: true,
      currency: 'USD',
      rejections: [],
      lineItems: [
        {
          code: 'AIRPORT_FEE',
          label: 'Airport Fee',
          amountMinor: 308,
          ruleId: 'r_fee',
          ruleName: 'Fee',
          phase: 'fees_and_taxes',
        },
        {
          code: 'BASE_FARE',
          label: 'Base Fare',
          amountMinor: 800,
          ruleId: 'r_base',
          ruleName: 'Base',
          phase: 'base_rate',
        },
        {
          code: 'PEAK_SURGE',
          label: 'Peak Surge',
          amountMinor: 238,
          ruleId: 'r_mod',
          ruleName: 'Surge',
          phase: 'modifiers',
        },
      ],
      subtotalMinor: 1038,
      totalMinor: 1346,
      phaseTotals: { base_rate: 800, modifiers: 238, fees_and_taxes: 308 },
      trace: [],
      ruleSetId: 'rs_order',
      ruleSetVersion: 1,
      productId: 'prod_ride',
      evaluatedAt: '2026-12-22T08:00:00Z',
    };

    const { container } = render(<QuoteReceiptCard breakdown={breakdown} />);
    const base = screen.getByText('Base Fare');
    const surge = screen.getByText('Peak Surge');
    const subtotal = screen.getByText('Subtotal');
    const fee = screen.getByText('Airport Fee');
    const total = screen.getByText('Total');

    const follows = (a: Node, b: Node) =>
      Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

    expect(follows(base, subtotal)).toBe(true);
    expect(follows(surge, subtotal)).toBe(true);
    expect(follows(subtotal, fee)).toBe(true);
    expect(follows(fee, total)).toBe(true);
    expect(container.textContent).toContain('$10.38');
    expect(container.textContent).toContain('$13.46');
  });

  it('CheckoutOrchestrator humanizes state names, hides raw telemetry JSON by default, and replaces raw pm_default_card input', async () => {
    const storage = new MemoryStorageAdapter();
    const payments = new MemoryPaymentAdapter({ now: () => '2026-12-22T08:00:00Z' });
    const eventBus = new MemoryEventBusAdapter();
    const receivedPayloads: Array<Record<string, unknown>> = [];

    const flow: CheckoutWorkflow = {
      id: 'wf_defaults',
      tenantId: 'tnt_ui',
      name: 'Defaults Flow',
      version: 1,
      initialState: 'Quote',
      states: {
        Quote: {
          id: 'Quote',
          label: 'Quote',
          terminal: false,
          uiStepSchema: { stepType: 'payment_authorization', title: 'Pay' },
          transitions: [
            {
              event: 'AUTHORIZE_PAYMENT',
              target: 'DriverEnRoute',
              allowedActors: ['customer'],
              payloadSchema: {
                type: 'object',
                required: ['paymentMethodId'],
                properties: { paymentMethodId: { type: 'string', minLength: 1 } },
              },
              effects: [{ type: 'CREATE_PAYMENT_HOLD' }],
            },
          ],
        },
        DriverEnRoute: {
          id: 'DriverEnRoute',
          label: 'Driver En Route',
          terminal: false,
          uiStepSchema: { stepType: 'live_fulfillment' },
          transitions: [
            {
              event: 'COMPLETE',
              target: 'Completed',
              allowedActors: ['customer'],
              effects: [],
            },
          ],
        },
        Completed: {
          id: 'Completed',
          label: 'Completed',
          terminal: true,
          uiStepSchema: { stepType: 'receipt' },
          transitions: [],
        },
      },
    };

    await storage.saveProduct('tnt_ui', { ...rideProduct, defaultWorkflowId: 'wf_defaults' });
    await storage.saveRuleSet('tnt_ui', rideRuleSet);
    await storage.saveWorkflow('tnt_ui', flow);

    const server = createKinetikServer({
      storage,
      payments,
      eventBus,
      now: () => '2026-12-22T08:00:00Z',
      auth: { verifyRequest: () => ({ userId: 'u_1', role: 'customer', tenantId: 'tnt_ui' }) },
    });
    const serverFetch: FetchLike = async (input, init) => {
      const { signal: _signal, ...rest } = init ?? {};
      if (
        init?.method === 'POST' &&
        typeof init.body === 'string' &&
        input.toString().includes('/events')
      ) {
        receivedPayloads.push(JSON.parse(init.body) as Record<string, unknown>);
      }
      return server.fetch(new Request(input, rest));
    };
    const client = createKinetikClient({
      baseUrl: 'http://kinetik.local',
      tenantId: 'tnt_ui',
      fetch: serverFetch,
    });
    const { quote } = await client.createQuote({
      productSlug: 'metroride-standard',
      inputs: {
        origin: { lat: 37.7749, lng: -122.4194 },
        destination: { lat: 37.7897, lng: -122.4014 },
        vehicleTier: 'standard',
        passengerCount: 2,
      },
    });
    const { session } = await client.createSession({ quoteId: quote.id });

    // Default: no raw Payment Method ID input and no pm_default_card text
    const { unmount: unmountDefault } = render(
      <KinetikProvider client={client} tenantId="tnt_ui">
        <CheckoutOrchestrator sessionId={session.id} defaultPaymentMethodId="pm_saved_visa" />
      </KinetikProvider>,
    );
    await screen.findByRole('button', { name: 'Authorize payment' });
    expect(screen.queryByLabelText(/Payment Method ID/)).toBeNull();
    expect(document.body.textContent).not.toContain('pm_default_card');
    expect(document.body.textContent).not.toContain('pm_saved_visa');
    expect(document.querySelector('[data-kinetik-payment-method-summary="true"]')).not.toBeNull();
    unmountDefault();

    // showPaymentMethodInput restores explicit input
    const { unmount: unmountInput } = render(
      <KinetikProvider client={client} tenantId="tnt_ui">
        <CheckoutOrchestrator
          sessionId={session.id}
          defaultPaymentMethodId="pm_saved_visa"
          showPaymentMethodInput
        />
      </KinetikProvider>,
    );
    const pmInput = (await screen.findByLabelText(/Payment Method ID/)) as HTMLInputElement;
    expect(pmInput.value).toBe('pm_saved_visa');
    unmountInput();

    // renderPaymentMethod customizes payment section and advances to DriverEnRoute
    const { rerender, unmount } = render(
      <KinetikProvider client={client} tenantId="tnt_ui">
        <CheckoutOrchestrator
          sessionId={session.id}
          defaultPaymentMethodId="pm_custom_1"
          renderPaymentMethod={({ paymentMethodId, setPaymentMethodId }) => (
            <button type="button" onClick={() => setPaymentMethodId('pm_chosen_card')}>
              Selected: {paymentMethodId}
            </button>
          )}
        />
      </KinetikProvider>,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Selected: pm_custom_1' }));
    expect(screen.getByRole('button', { name: 'Selected: pm_chosen_card' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Authorize payment' }));

    await waitFor(() => {
      expect(screen.getByText('Driver en route')).toBeTruthy();
    });
    expect(document.body.textContent).not.toContain('DriverEnRoute');
    expect(receivedPayloads.at(-1)?.payload).toEqual({ paymentMethodId: 'pm_chosen_card' });

    // State name override via labels.stateNames
    rerender(
      <KinetikProvider client={client} tenantId="tnt_ui">
        <CheckoutOrchestrator
          sessionId={session.id}
          labels={{ stateNames: { DriverEnRoute: 'On the way' } }}
        />
      </KinetikProvider>,
    );
    expect(screen.getByText('On the way')).toBeTruthy();

    // Publish telemetry and verify raw JSON is hidden by default and shown with showRawTelemetry
    await eventBus.publish({
      id: 'evt_tel_1',
      tenantId: 'tnt_ui',
      sessionId: session.id,
      type: 'session.telemetry',
      timestamp: '2026-12-22T08:01:00Z',
      data: { lat: 37.7812, lng: -122.4099 },
    });

    await waitFor(() => {
      const tel = document.querySelector('[data-kinetik-telemetry="true"]');
      expect(tel).not.toBeNull();
      expect(tel?.textContent).not.toContain('37.7812');
    });

    rerender(
      <KinetikProvider client={client} tenantId="tnt_ui">
        <CheckoutOrchestrator sessionId={session.id} showRawTelemetry />
      </KinetikProvider>,
    );
    await waitFor(() => {
      const tel = document.querySelector('[data-kinetik-telemetry="true"]');
      expect(tel?.textContent).toContain('37.7812');
    });
    unmount();
  });

  it('CheckoutOrchestrator has no pm_default_card fallback, disables non-CANCEL payment actions without a payment method, and syncs defaultPaymentMethodId changes', async () => {
    const storage = new MemoryStorageAdapter();
    const payments = new MemoryPaymentAdapter({ now: () => '2026-12-22T08:00:00Z' });
    const eventBus = new MemoryEventBusAdapter();
    const receivedPayloads: Array<Record<string, unknown>> = [];

    const cancelableWorkflow: CheckoutWorkflow = {
      id: 'wf_cancelable_quote',
      tenantId: 'tnt_ui',
      name: 'Cancelable Quote Flow',
      version: 1,
      initialState: 'Quote',
      states: {
        Quote: {
          id: 'Quote',
          label: 'Quote',
          terminal: false,
          uiStepSchema: { stepType: 'payment_authorization', title: 'Confirm Payment' },
          transitions: [
            {
              event: 'AUTHORIZE_PAYMENT',
              target: 'PreAuthHold',
              allowedActors: ['customer'],
              payloadSchema: {
                type: 'object',
                required: ['paymentMethodId'],
                properties: { paymentMethodId: { type: 'string', minLength: 1 } },
              },
              effects: [{ type: 'CREATE_PAYMENT_HOLD' }],
            },
            {
              event: 'CANCEL',
              target: 'Cancelled',
              allowedActors: ['customer'],
              effects: [],
            },
          ],
        },
        PreAuthHold: {
          id: 'PreAuthHold',
          label: 'Matching Driver',
          terminal: false,
          uiStepSchema: { stepType: 'awaiting_assignment', title: 'Finding a driver' },
          transitions: [
            {
              event: 'CANCEL',
              target: 'Cancelled',
              allowedActors: ['customer'],
              effects: [{ type: 'RELEASE_PAYMENT_HOLD' }],
            },
          ],
        },
        Cancelled: {
          id: 'Cancelled',
          label: 'Cancelled',
          terminal: true,
          uiStepSchema: { stepType: 'cancelled', title: 'Ride cancelled' },
          transitions: [],
        },
      },
    };

    await storage.saveProduct('tnt_ui', {
      ...rideProduct,
      defaultWorkflowId: 'wf_cancelable_quote',
    });
    await storage.saveRuleSet('tnt_ui', rideRuleSet);
    await storage.saveWorkflow('tnt_ui', cancelableWorkflow);

    const server = createKinetikServer({
      storage,
      payments,
      eventBus,
      now: () => '2026-12-22T08:00:00Z',
      auth: { verifyRequest: () => ({ userId: 'u_1', role: 'customer', tenantId: 'tnt_ui' }) },
    });
    const serverFetch: FetchLike = async (input, init) => {
      const { signal: _signal, ...rest } = init ?? {};
      if (
        init?.method === 'POST' &&
        typeof init.body === 'string' &&
        input.toString().includes('/events')
      ) {
        receivedPayloads.push(JSON.parse(init.body) as Record<string, unknown>);
      }
      return server.fetch(new Request(input, rest));
    };
    const client = createKinetikClient({
      baseUrl: 'http://kinetik.local',
      tenantId: 'tnt_ui',
      fetch: serverFetch,
    });
    const createQuoteSession = async () => {
      const { quote } = await client.createQuote({
        productSlug: 'metroride-standard',
        inputs: {
          origin: { lat: 37.7749, lng: -122.4194 },
          destination: { lat: 37.7897, lng: -122.4014 },
          vehicleTier: 'standard',
          passengerCount: 2,
        },
      });
      const { session } = await client.createSession({ quoteId: quote.id });
      return session;
    };

    const session1 = await createQuoteSession();
    const { rerender, unmount } = render(
      <KinetikProvider client={client} tenantId="tnt_ui">
        <CheckoutOrchestrator sessionId={session1.id} />
      </KinetikProvider>,
    );

    const authorizeBtn = (await screen.findByRole('button', {
      name: 'Authorize payment',
    })) as HTMLButtonElement;
    const cancelBtn = screen.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement;
    const missingStatus = screen.getByRole('status');

    expect(missingStatus.getAttribute('data-kinetik-payment-method-missing')).toBe('true');
    expect(missingStatus.textContent).toBe('No payment method selected.');
    expect(document.querySelector('[data-kinetik-payment-method-summary="true"]')).toBeNull();
    expect(document.body.textContent).not.toContain('pm_default_card');
    expect(authorizeBtn.disabled).toBe(true);
    expect(cancelBtn.disabled).toBe(false);

    // Clicking disabled Authorize does not dispatch any event
    fireEvent.click(authorizeBtn);
    expect(receivedPayloads).toHaveLength(0);

    // Custom missingPaymentMethod label is respected
    rerender(
      <KinetikProvider client={client} tenantId="tnt_ui">
        <CheckoutOrchestrator
          sessionId={session1.id}
          labels={{ missingPaymentMethod: 'Add a card to continue.' }}
        />
      </KinetikProvider>,
    );
    expect(screen.getByRole('status').textContent).toBe('Add a card to continue.');

    // Supplying defaultPaymentMethodId enables Authorize and renders summary
    rerender(
      <KinetikProvider client={client} tenantId="tnt_ui">
        <CheckoutOrchestrator sessionId={session1.id} defaultPaymentMethodId="pm_card_4242" />
      </KinetikProvider>,
    );
    expect(
      (screen.getByRole('button', { name: 'Authorize payment' }) as HTMLButtonElement).disabled,
    ).toBe(false);
    expect(document.querySelector('[data-kinetik-payment-method-missing="true"]')).toBeNull();
    expect(document.querySelector('[data-kinetik-payment-method-summary="true"]')).not.toBeNull();

    // Clearing defaultPaymentMethodId back to undefined clears state and disables Authorize again
    rerender(
      <KinetikProvider client={client} tenantId="tnt_ui">
        <CheckoutOrchestrator sessionId={session1.id} defaultPaymentMethodId={undefined} />
      </KinetikProvider>,
    );
    expect(
      (screen.getByRole('button', { name: 'Authorize payment' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(document.querySelector('[data-kinetik-payment-method-missing="true"]')).not.toBeNull();

    // showPaymentMethodInput starts empty, keeps Authorize disabled for whitespace, and enables when filled
    rerender(
      <KinetikProvider client={client} tenantId="tnt_ui">
        <CheckoutOrchestrator sessionId={session1.id} showPaymentMethodInput />
      </KinetikProvider>,
    );
    const pmInput = screen.getByLabelText(/Payment Method ID/) as HTMLInputElement;
    expect(pmInput.value).toBe('');
    fireEvent.change(pmInput, { target: { value: '   ' } });
    expect(
      (screen.getByRole('button', { name: 'Authorize payment' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.change(pmInput, { target: { value: 'pm_entered' } });
    expect(
      (screen.getByRole('button', { name: 'Authorize payment' }) as HTMLButtonElement).disabled,
    ).toBe(false);

    // CANCEL remains enabled without a payment method and completes cancellation
    fireEvent.change(pmInput, { target: { value: '' } });
    expect(
      (screen.getByRole('button', { name: 'Authorize payment' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => {
      expect(screen.getByText('Ride cancelled')).toBeTruthy();
    });
    expect(receivedPayloads).toEqual([{ event: 'CANCEL' }]);
    unmount();
  });

  it('CheckoutOrchestrator shows "Total" when payment is authorized and "Total charged" only after capture or refund', async () => {
    const { client, session, storage } = await createCheckout();

    await storage.saveSession('tnt_ui', {
      ...session,
      currentState: 'PreAuthHold',
      context: {
        ...session.context,
        currency: 'USD',
        paymentStatus: 'authorized',
        finalChargeMinor: 1114,
      },
    });

    const { rerender, unmount } = render(
      <KinetikProvider client={client} tenantId="tnt_ui">
        <CheckoutOrchestrator sessionId={session.id} />
      </KinetikProvider>,
    );

    await waitFor(() => {
      const finalChargeEl = document.querySelector('[data-kinetik-final-charge="true"]');
      expect(finalChargeEl?.textContent).toBe('Total: $11.14');
    });
    expect(document.body.textContent).not.toContain('Total charged');

    // Custom totalPrefix label when not yet captured
    rerender(
      <KinetikProvider client={client} tenantId="tnt_ui">
        <CheckoutOrchestrator sessionId={session.id} labels={{ totalPrefix: 'Estimated total' }} />
      </KinetikProvider>,
    );
    expect(document.querySelector('[data-kinetik-final-charge="true"]')?.textContent).toBe(
      'Estimated total: $11.14',
    );
    unmount();

    // Captured payment shows "Total charged"
    await storage.saveSession('tnt_ui', {
      ...session,
      currentState: 'PreAuthHold',
      context: {
        ...session.context,
        currency: 'USD',
        paymentStatus: 'captured',
        finalChargeMinor: 1114,
      },
    });

    const { rerender: rerenderCaptured, unmount: unmountCaptured } = render(
      <KinetikProvider client={client} tenantId="tnt_ui">
        <CheckoutOrchestrator sessionId={session.id} />
      </KinetikProvider>,
    );

    await waitFor(() => {
      const finalChargeEl = document.querySelector('[data-kinetik-final-charge="true"]');
      expect(finalChargeEl?.textContent).toBe('Total charged: $11.14');
    });

    rerenderCaptured(
      <KinetikProvider client={client} tenantId="tnt_ui">
        <CheckoutOrchestrator sessionId={session.id} labels={{ totalChargedPrefix: 'Paid' }} />
      </KinetikProvider>,
    );
    expect(document.querySelector('[data-kinetik-final-charge="true"]')?.textContent).toBe(
      'Paid: $11.14',
    );
    unmountCaptured();

    // Refunded payment or positive capturedAmountMinor also uses "Total charged"
    await storage.saveSession('tnt_ui', {
      ...session,
      currentState: 'PreAuthHold',
      context: {
        ...session.context,
        currency: 'USD',
        paymentStatus: 'refunded',
        finalChargeMinor: 1114,
      },
    });
    const { unmount: unmountRefunded } = render(
      <KinetikProvider client={client} tenantId="tnt_ui">
        <CheckoutOrchestrator sessionId={session.id} />
      </KinetikProvider>,
    );
    await waitFor(() => {
      expect(document.querySelector('[data-kinetik-final-charge="true"]')?.textContent).toBe(
        'Total charged: $11.14',
      );
    });
    unmountRefunded();
  });
});
