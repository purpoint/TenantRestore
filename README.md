# TenantRestore

Undo a bad CSV import for one company in a shared task tracker. Preview the affected tasks, restore eligible records, and flag newer edits for review.

## Milestones

1. Build a TypeScript/Fastify API and PostgreSQL migrations for companies and versioned tasks. Add company-scoped create, list, and edit endpoints with seeded development identities. An integration test must show a user can edit a task from their company and gets 404 for a task from another company.
2. Add CSV updates and record each task's previous values and the version the import leaves behind.
3. Preview safe restorations and conflicts without changing tasks.
4. Apply approved restorations atomically with a version check and record each outcome.
5. Save batch progress so a crashed worker can resume without applying an undo twice.
6. Benchmark an import affecting 10,000 tasks across a shared app with 50 companies. Verify isolation, conflict handling, and restart behavior.
