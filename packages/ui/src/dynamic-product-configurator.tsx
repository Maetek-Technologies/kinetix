import {
  type JsonSchemaProperty,
  type Product,
  type ValidationIssue,
  validateProductInputs,
} from '@maetek/kinetik-core';
import { type ComponentType, type FormEvent, useId, useRef, useState } from 'react';

export interface ProductFieldControlProps {
  id: string;
  name: string;
  label: string;
  schema: JsonSchemaProperty;
  value: unknown;
  onChange: (nextValue: unknown) => void;
  required: boolean;
  disabled: boolean;
  error?: string;
  product: Product;
}

export type CustomProductFieldComponents = Record<string, ComponentType<ProductFieldControlProps>>;

export interface DynamicProductConfiguratorProps {
  product: Product;
  values?: Record<string, unknown>;
  initialValues?: Record<string, unknown>;
  customFieldComponents?: CustomProductFieldComponents;
  onChange?: (values: Record<string, unknown>) => void;
  onSubmit?: (values: Record<string, unknown>) => void;
  submitLabel?: string;
  /**
   * Do not render the built-in submit button. Submit the form from your own control instead,
   * e.g. `<button type="submit" form={formId}>` or `form.requestSubmit()`.
   */
  hideSubmit?: boolean;
  /** `id` attribute of the rendered `<form>`, so a button outside it can submit via `form=`. */
  formId?: string;
  disabled?: boolean;
  className?: string;
}

function getFieldLabel(key: string, schema: JsonSchemaProperty): string {
  if (schema.title) {
    return schema.title;
  }
  return key
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/^./, (c) => c.toUpperCase());
}

function buildInitialState(
  product: Product,
  initialValues?: Record<string, unknown>,
): Record<string, unknown> {
  const state: Record<string, unknown> = {};
  for (const [key, prop] of Object.entries(product.inputSchema.properties)) {
    if (initialValues && Object.hasOwn(initialValues, key) && initialValues[key] !== undefined) {
      state[key] = initialValues[key];
    } else if (prop.default !== undefined) {
      state[key] = prop.default;
    } else if (prop.type === 'boolean') {
      state[key] = false;
    } else if (prop.type === 'integer' || prop.type === 'number') {
      if (prop.minimum !== undefined) {
        state[key] = prop.minimum;
      }
    }
  }
  return state;
}

function resolveCustomFieldComponent(
  customFieldComponents: CustomProductFieldComponents | undefined,
  key: string,
  widget: string | undefined,
  format: string | undefined,
): ComponentType<ProductFieldControlProps> | undefined {
  if (!customFieldComponents) {
    return undefined;
  }
  if (Object.hasOwn(customFieldComponents, key)) {
    return customFieldComponents[key];
  }
  if (widget && Object.hasOwn(customFieldComponents, widget)) {
    return customFieldComponents[widget];
  }
  if (format && Object.hasOwn(customFieldComponents, format)) {
    return customFieldComponents[format];
  }
  return undefined;
}

export function DynamicProductConfigurator({
  product,
  values: controlledValues,
  initialValues,
  customFieldComponents,
  onChange,
  onSubmit,
  submitLabel = 'Continue',
  hideSubmit = false,
  formId,
  disabled = false,
  className,
}: DynamicProductConfiguratorProps) {
  const fieldIdPrefix = useId();
  const isControlled = controlledValues !== undefined;
  const [internalValues, setInternalValues] = useState<Record<string, unknown>>(() =>
    buildInitialState(product, initialValues),
  );
  const currentValues = isControlled ? controlledValues : internalValues;
  // Track latest values synchronously so back-to-back updates in the same tick compose without
  // losing earlier changes, while keeping onChange outside setState updaters for StrictMode.
  const valuesRef = useRef<Record<string, unknown>>(currentValues);
  const lastControlledRef = useRef<Record<string, unknown> | undefined>(controlledValues);
  if (isControlled && lastControlledRef.current !== controlledValues) {
    valuesRef.current = controlledValues;
    lastControlledRef.current = controlledValues;
  }
  const [errors, setErrors] = useState<ValidationIssue[]>([]);

  const updateField = (key: string, nextValue: unknown) => {
    const next = { ...valuesRef.current };
    if (nextValue === undefined) {
      delete next[key];
    } else {
      next[key] = nextValue;
    }
    valuesRef.current = next;
    if (!isControlled) {
      setInternalValues(next);
    }
    setErrors((prev) =>
      prev.filter((issue) => issue.path !== key && !issue.path.startsWith(`${key}.`)),
    );
    onChange?.(next);
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const validation = validateProductInputs(product, currentValues);
    if (!validation.success) {
      setErrors(validation.error.issues);
      return;
    }
    setErrors([]);
    onSubmit?.(validation.data);
  };

  const requiredSet = new Set(product.inputSchema.required ?? []);
  const entries = Object.entries(product.inputSchema.properties);

  const getFieldError = (key: string): string | undefined => {
    const match = errors.find((issue) => issue.path === key || issue.path.startsWith(`${key}.`));
    return match?.message;
  };

  return (
    <form
      id={formId}
      onSubmit={handleSubmit}
      className={className}
      data-kinetik-component="dynamic-product-configurator"
      data-kinetik-product={product.slug}
      noValidate
    >
      <h3>{product.name}</h3>
      {product.description ? <p>{product.description}</p> : null}

      {entries.map(([key, schema]) => {
        const label = getFieldLabel(key, schema);
        const required = requiredSet.has(key);
        const fieldId = `${fieldIdPrefix}-${key}`;
        const widget = schema['x-kinetik-widget'];
        const fieldError = getFieldError(key);
        const currentValue = currentValues[key];

        const CustomField = resolveCustomFieldComponent(
          customFieldComponents,
          key,
          widget,
          schema.format,
        );

        if (CustomField) {
          return (
            <div
              key={key}
              data-kinetik-field={key}
              data-kinetik-widget={widget ?? schema.format ?? 'custom'}
              data-kinetik-custom-field="true"
            >
              <CustomField
                id={fieldId}
                name={key}
                label={label}
                schema={schema}
                value={currentValue}
                onChange={(nextValue) => updateField(key, nextValue)}
                required={required}
                disabled={disabled}
                error={fieldError}
                product={product}
              />
              {fieldError ? <p role="alert">{fieldError}</p> : null}
            </div>
          );
        }

        if (schema.format === 'coordinates' || widget === 'map_pin') {
          const coords = (
            typeof currentValue === 'object' && currentValue !== null ? currentValue : {}
          ) as { lat?: number; lng?: number };

          const updateCoordinateAxis = (axis: 'lat' | 'lng', raw: string) => {
            const latestCoords =
              typeof valuesRef.current[key] === 'object' && valuesRef.current[key] !== null
                ? (valuesRef.current[key] as { lat?: number; lng?: number })
                : {};
            const parsed = raw === '' ? undefined : Number(raw);
            const nextCoords = { ...latestCoords, [axis]: parsed };
            if (nextCoords.lat === undefined && nextCoords.lng === undefined) {
              updateField(key, undefined);
            } else {
              updateField(key, nextCoords);
            }
          };

          return (
            <fieldset key={key} data-kinetik-field={key} data-kinetik-widget="coordinates">
              <legend>
                {label}
                {required ? ' *' : ''}
              </legend>
              <div>
                <label htmlFor={`${fieldId}-lat`}>Latitude</label>
                <input
                  id={`${fieldId}-lat`}
                  type="number"
                  step="any"
                  value={coords.lat ?? ''}
                  disabled={disabled}
                  onChange={(e) => updateCoordinateAxis('lat', e.target.value)}
                />
              </div>
              <div>
                <label htmlFor={`${fieldId}-lng`}>Longitude</label>
                <input
                  id={`${fieldId}-lng`}
                  type="number"
                  step="any"
                  value={coords.lng ?? ''}
                  disabled={disabled}
                  onChange={(e) => updateCoordinateAxis('lng', e.target.value)}
                />
              </div>
              {fieldError ? <p role="alert">{fieldError}</p> : null}
            </fieldset>
          );
        }

        if (schema.enum && schema.enum.length > 0) {
          const stringVal = currentValue === undefined ? '' : String(currentValue);
          return (
            <div key={key} data-kinetik-field={key} data-kinetik-widget={widget ?? 'select'}>
              <label htmlFor={fieldId}>
                {label}
                {required ? ' *' : ''}
              </label>
              <select
                id={fieldId}
                value={stringVal}
                required={required}
                disabled={disabled}
                onChange={(e) => {
                  const selected = schema.enum?.find((opt) => String(opt) === e.target.value);
                  updateField(key, selected ?? e.target.value);
                }}
              >
                <option value="">Select {label}</option>
                {schema.enum.map((opt) => (
                  <option key={String(opt)} value={String(opt)}>
                    {String(opt)}
                  </option>
                ))}
              </select>
              {fieldError ? <p role="alert">{fieldError}</p> : null}
            </div>
          );
        }

        if (widget === 'stepper' || (schema.type === 'integer' && widget !== 'number')) {
          const numericValue =
            typeof currentValue === 'number' && Number.isFinite(currentValue)
              ? currentValue
              : (schema.minimum ?? 0);
          const min = schema.minimum;
          const max = schema.maximum;

          return (
            <div key={key} data-kinetik-field={key} data-kinetik-widget="stepper">
              <label htmlFor={fieldId}>
                {label}
                {required ? ' *' : ''}
              </label>
              <div>
                <button
                  type="button"
                  aria-label={`Decrease ${label}`}
                  disabled={disabled || (min !== undefined && numericValue <= min)}
                  onClick={() =>
                    updateField(key, Math.max(min ?? Number.NEGATIVE_INFINITY, numericValue - 1))
                  }
                >
                  -
                </button>
                <input
                  id={fieldId}
                  type="number"
                  step={1}
                  min={min}
                  max={max}
                  value={numericValue}
                  disabled={disabled}
                  onChange={(e) =>
                    updateField(
                      key,
                      e.target.value === '' ? undefined : Number.parseInt(e.target.value, 10),
                    )
                  }
                />
                <button
                  type="button"
                  aria-label={`Increase ${label}`}
                  disabled={disabled || (max !== undefined && numericValue >= max)}
                  onClick={() =>
                    updateField(key, Math.min(max ?? Number.POSITIVE_INFINITY, numericValue + 1))
                  }
                >
                  +
                </button>
              </div>
              {fieldError ? <p role="alert">{fieldError}</p> : null}
            </div>
          );
        }

        if (schema.type === 'boolean') {
          return (
            <div key={key} data-kinetik-field={key} data-kinetik-widget="checkbox">
              <label htmlFor={fieldId}>
                <input
                  id={fieldId}
                  type="checkbox"
                  checked={Boolean(currentValue)}
                  disabled={disabled}
                  onChange={(e) => updateField(key, e.target.checked)}
                />
                {label}
              </label>
              {fieldError ? <p role="alert">{fieldError}</p> : null}
            </div>
          );
        }

        if (schema.type === 'number') {
          return (
            <div key={key} data-kinetik-field={key} data-kinetik-widget="number">
              <label htmlFor={fieldId}>
                {label}
                {required ? ' *' : ''}
              </label>
              <input
                id={fieldId}
                type="number"
                step="any"
                min={schema.minimum}
                max={schema.maximum}
                value={typeof currentValue === 'number' ? currentValue : ''}
                disabled={disabled}
                onChange={(e) =>
                  updateField(key, e.target.value === '' ? undefined : Number(e.target.value))
                }
              />
              {fieldError ? <p role="alert">{fieldError}</p> : null}
            </div>
          );
        }

        const inputType =
          schema.format === 'date-time'
            ? 'datetime-local'
            : schema.format === 'date'
              ? 'date'
              : schema.format === 'email'
                ? 'email'
                : 'text';

        return (
          <div key={key} data-kinetik-field={key} data-kinetik-widget={widget ?? inputType}>
            <label htmlFor={fieldId}>
              {label}
              {required ? ' *' : ''}
            </label>
            <input
              id={fieldId}
              type={inputType}
              required={required}
              disabled={disabled}
              value={typeof currentValue === 'string' ? currentValue : ''}
              onChange={(e) => updateField(key, e.target.value)}
            />
            {fieldError ? <p role="alert">{fieldError}</p> : null}
          </div>
        );
      })}

      {hideSubmit ? null : (
        <button type="submit" disabled={disabled}>
          {submitLabel}
        </button>
      )}
    </form>
  );
}
