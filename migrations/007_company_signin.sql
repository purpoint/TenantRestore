CREATE TABLE deployment_mode (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    mode text NOT NULL CHECK (mode IN ('demo', 'company'))
);

CREATE TABLE company_members (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    issuer text NOT NULL,
    subject text NOT NULL,
    company_id uuid NOT NULL REFERENCES companies (id),
    role text NOT NULL CHECK (role IN ('viewer', 'admin')),
    UNIQUE (issuer, subject)
);

CREATE TABLE company_sessions (
    token_hash text PRIMARY KEY,
    member_id uuid NOT NULL REFERENCES company_members (id) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL
);
CREATE INDEX company_sessions_expiry_idx ON company_sessions (expires_at);

CREATE TABLE oidc_login_requests (
    state_hash text PRIMARY KEY,
    verifier text NOT NULL,
    nonce text NOT NULL,
    expires_at timestamptz NOT NULL
);
CREATE INDEX oidc_login_requests_expiry_idx ON oidc_login_requests (expires_at);
