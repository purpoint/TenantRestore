# TenantRestore

Undo a bad CSV import for one company in a shared task tracker. Preview the affected tasks, restore eligible records, and flag newer edits for review.

## Milestones

1. Build a TypeScript/Fastify API and PostgreSQL migrations for companies and versioned tasks. Add company-scoped create, list, and edit endpoints with seeded development identities. An integration test must show a user can edit a task from their company and gets 404 for a task from another company.
2. Add CSV updates and record each task's previous values and the version the import leaves behind.
3. Preview safe restorations and conflicts without changing tasks.
4. Apply approved restorations atomically with a version check and record each outcome.
5. Save batch progress so a crashed worker can resume without applying an undo twice.
6. Benchmark an import affecting 10,000 tasks across a shared app with 50 companies. Verify isolation, conflict handling, and restart behavior.

## Local setup

Use Node.js 22 or later and a running PostgreSQL 13 or later instance. The commands below assume PostgreSQL is listening on localhost and your local user can create databases. Adjust the connection URLs if your instance uses a different host, port, or credentials.

```sh
npm ci
createdb -h localhost tenantrestore
export DATABASE_URL=postgresql://localhost:5432/tenantrestore
npm run build
npm run db:migrate
npm run db:seed
LOCAL_AUTH=1 npm start
```

The server listens on `127.0.0.1:3000` by default. Set `PORT` to use another port. Local authentication is for development and uses these seeded companies.

### Dashboard

Open [the local dashboard](http://127.0.0.1:3000/) and select **Run guided demo**. The dashboard opens without a sign-in screen and supplies the selected local company's demo token to the API. The demo creates two tasks, imports changes to both, and edits one afterward. In **Review**, select the eligible task and click **Restore selected**. In **Result**, use **Check company isolation** to see what happens when the other demo company tries to open the batch.

For your own test, create a task in **Company tasks**, use its ID in the CSV, then paste or choose the file in **Import**. Expand **Open an existing batch** to look up a batch from a terminal import.

| Company | Bearer token |
| --- | --- |
| Acme | `local-acme-task-token` |
| Globex | `local-globex-task-token` |

Send the token in the `Authorization: Bearer <token>` header. The server looks up the associated company before accessing tasks.

| Method and path | Behavior |
| --- | --- |
| `POST /tasks` | Create a task with a nonblank `title` of up to 200 characters and an optional `completed` boolean. Returns 201 and starts the task at version 1. |
| `GET /tasks` | List the authenticated company's tasks. |
| `PATCH /tasks/:id` | Change `title`, `completed`, or both. Returns the updated task with its incremented version, or 404 if the company has no task with that ID. |
| `POST /imports` | Import task updates from a CSV body. Returns the batch ID and a snapshot of each task's previous values and resulting version. |
| `GET /imports/:batchId/restore-preview` | Preview which imported tasks are eligible for restore and which have conflicts. Read-only. |
| `POST /imports/:batchId/restore` | Restore approved tasks to their pre-import values. Returns each task's outcome: `restored` or `conflict`. |
| `POST /imports/:batchId/restore-jobs` | Queue a restore job for background processing. Returns the job ID and item count. |
| `GET /imports/:batchId/restore-jobs/:jobId` | Check job progress and per-task outcomes. |

The import endpoint accepts a `text/csv` body with a header row. The required column is `task_id`; include `title`, `completed`, or both to set new values. All updates and their snapshots are saved in one transaction.

Leave a field empty to keep its current value. Enclose titles containing commas, quotes, or line breaks in double quotes, and escape an internal quote by doubling it. Each task ID may appear only once per import, regardless of letter case. Duplicate IDs and invalid titles return 400 without applying any changes.

```csv
task_id,title,completed
a1b2c3d4-...,"Review, then ship",true
e5f6a7b8-...,Another update,false
```

```sh
curl --fail-with-body http://127.0.0.1:3000/tasks \
  -H 'Authorization: Bearer local-acme-task-token' \
  -H 'Content-Type: application/json' \
  -d '{"title":"Review the backlog"}'
```

Import tasks from a CSV file:

```sh
curl --fail-with-body http://127.0.0.1:3000/imports \
  -H 'Authorization: Bearer local-acme-task-token' \
  -H 'Content-Type: text/csv' \
  --data-binary @updates.csv
```

Preview which tasks from that import can be restored:

```sh
curl --fail-with-body http://127.0.0.1:3000/imports/BATCH_ID/restore-preview \
  -H 'Authorization: Bearer local-acme-task-token'
```

Each task in the response has a `status` of `eligible` (current version matches the imported version, safe to restore) or `conflict` (the task was edited after the import). The response includes the saved pre-import values and both versions. The preview makes no changes.

Restore approved tasks from an import batch:

```sh
curl --fail-with-body http://127.0.0.1:3000/imports/BATCH_ID/restore \
  -H 'Authorization: Bearer local-acme-task-token' \
  -H 'Content-Type: application/json' \
  -d '{"task_ids":["TASK_UUID_1","TASK_UUID_2"]}'
```

Send the task IDs you want to restore. Each task is restored to its pre-import values only if its current version still matches the version the import wrote. Otherwise it is recorded as a `conflict` and left unchanged. All updates and outcomes are saved in one transaction. A repeated request for the same task returns `conflict` because the version already moved past the imported one.

Queue a restore job for background processing:

```sh
curl --fail-with-body http://127.0.0.1:3000/imports/BATCH_ID/restore-jobs \
  -H 'Authorization: Bearer local-acme-task-token' \
  -H 'Content-Type: application/json' \
  -d '{"task_ids":["TASK_UUID_1","TASK_UUID_2"]}'
```

The response includes the `job_id`. Run the worker to process the queued items:

```sh
npm run build
npm run restore:worker -- JOB_ID
```

The worker processes one task per transaction using `FOR UPDATE SKIP LOCKED`. If it crashes, restart it with the same job ID and it resumes from where it left off. Multiple workers can process the same job concurrently without duplicating work.

Check job progress:

```sh
curl --fail-with-body http://127.0.0.1:3000/imports/BATCH_ID/restore-jobs/JOB_ID \
  -H 'Authorization: Bearer local-acme-task-token'
```

The response includes the job `status` (`pending`, `running`, or `completed`) and each item's outcome.

## Deployment

Use company mode for sign-in with an OpenID Connect provider. Use demo mode with a separate database for a sign-in-free recruiter preview. The [deployment guide](DEPLOYMENT.md) walks through Render, Auth0, and company membership setup.

## Integration tests

```sh
createdb -h localhost tenantrestore_test
export TEST_DATABASE_URL=postgresql://localhost:5432/tenantrestore_test
npm test
npm run typecheck
```

The integration suite connects to real PostgreSQL. The test role needs permission to create and drop schemas in the test database. Each run creates a fresh schema, applies the migrations and seeds, and drops the schema when finished.

## Benchmark

The benchmark seeds 50 companies in a temporary schema, with 10,000 Acme tasks and 9,800 tasks across the other companies. It uses the app's bearer authentication to import the Acme tasks, edit 500 to create conflicts, preview the restore, and queue a job. The benchmark drops its schema when finished.

```sh
export TEST_DATABASE_URL=postgresql://localhost:5432/tenantrestore_test
npm run test:bench
```

### Measured results (PostgreSQL 15.18, Apple M-series, local)

| Operation | Time | Detail |
| --- | --- | --- |
| CSV import | 1,090 ms | 10,000 tasks in one transaction |
| Restore preview | 13 ms | 10,000 tasks, 9,500 eligible + 500 conflict |
| Queue job | 459 ms | 10,000 items |
| Resumed worker | 2,469 ms | Process startup and 9,900 remaining items |

The benchmark verifies:

- All 9,500 eligible tasks restored to pre-import values with exactly one version increment.
- All 500 edited tasks recorded as conflicts with newer values preserved.
- A real worker is killed after 100 restores commit and while the next restore has uncommitted task and progress updates. A fresh worker resumes the same job and processes only the remaining 9,900 items.
- PostgreSQL contains exactly one terminal outcome per approved task ID.
- Globex receives 404 for Acme's batch, job, and queue requests.
- Every task in the other 49 companies keeps its exact title, completion flag, and version.
