---
"@maetek/kinetik-adapter-postgres": minor
---

Rideshare test 5 remediation (`#124`):

- `PostgresStorageAdapter.checkHealth()` also checks every column of the adapter's schema on the tables that exist and reports gaps as `missingColumns` (`"table.column"`) next to `missingTables`. A database that was not migrated after an upgrade now fails `GET /v1/health` with `503 STORAGE_UNHEALTHY` and `details.missingColumns` instead of passing the probe and failing reads. Run `bootstrapKinetikSchema(db)` before starting the new release.
