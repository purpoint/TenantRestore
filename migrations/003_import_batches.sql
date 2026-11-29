CREATE TABLE import_batches (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id uuid NOT NULL REFERENCES companies (id),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE task_snapshots (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    batch_id uuid NOT NULL REFERENCES import_batches (id),
    task_id uuid NOT NULL REFERENCES tasks (id),
    previous_title text NOT NULL,
    previous_completed boolean NOT NULL,
    previous_version integer NOT NULL,
    imported_version integer NOT NULL
);

CREATE INDEX task_snapshots_batch_id_idx ON task_snapshots (batch_id);
