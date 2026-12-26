---
"@maetek/kinetik-ui": minor
---

Rideshare test 5 remediation (`#122`, `#144`, `#146`):

- `DynamicProductConfigurator` accepts `hideSubmit` and `formId`, so you can submit from your own `<button type="submit" form={formId}>`.
- `Kinetik.DataGrid` takes a controlled `selectedRowKey`. The row is highlighted and exposed with `aria-current="true"` and `data-kinetik-selected="true"`.
- `Kinetik.StatusBanner` action button uses the shared secondary button style.
