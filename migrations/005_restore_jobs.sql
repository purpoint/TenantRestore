CREATE TABLE restore_jobs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    batch_id uuid NOT NULL REFERENCES import_batches (id),
    company_id uuid NOT NULL REFERENCES companies (id),
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'completed')),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE restore_job_items (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    job_id uuid NOT NULL REFERENCES restore_jobs (id),
    task_id uuid NOT NULL REFERENCES tasks (id),
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'restored', 'conflict')),
    restored_version integer,
    CHECK (status <> 'restored' OR restored_version IS NOT NULL)
);

CREATE INDEX restore_job_items_job_id_status_idx ON restore_job_items (job_id, status);
