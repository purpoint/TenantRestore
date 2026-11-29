# Deploy TenantRestore

Run two web services from the same revision. The company service requires OpenID Connect sign-in. The recruiter demo opens directly and uses shared sample data. Give each service its own PostgreSQL database and connection credentials. TenantRestore records the deployment mode in each database and refuses to start with a database already assigned to the other mode.

## 1. Create the databases and web services

1. Publish the revision you want to deploy.
2. In Render, create two PostgreSQL instances in the same region as your web services. Name them `tenantrestore-company-db` and `tenantrestore-demo-db`.
3. Create two **Web Services** from the TenantRestore repository. Use the **Node** runtime, Node.js **22 or later**, and the repository root as the build directory.
4. For both services, set the **Build Command** to `npm ci --include=dev && npm run build` and the **Health Check Path** to `/health`. Set `HOST=0.0.0.0` in each service's environment. Render provides `PORT`.
5. Set each service's `DATABASE_URL` to the **internal database URL** for its own database. Use Render's **Environment** settings for credentials and client secrets.

[Render Fastify setup](https://render.com/docs/deploy-node-fastify-app) · [Render PostgreSQL setup](https://render.com/docs/postgresql-creating-connecting) · [Render environment variables](https://render.com/docs/configure-environment-variables)

## 2. Start the recruiter demo

1. Set `APP_MODE=demo` in the demo service. The demo uses its own PostgreSQL database and seeds the two sample companies automatically.
2. Set this **Start Command**.

   ```sh
   npm run db:migrate && npm run db:seed && npm start
   ```

3. Deploy the service. Open its HTTPS URL in a private browser window and click **Run guided demo**. This URL is the one to share with recruiters. The demo records are shared by visitors, so use sample data there.

## 3. Configure company sign-in

1. Copy the company service's HTTPS origin from Render. For example, use `https://tenantrestore-company.onrender.com` if that is the URL Render assigned.
2. In Auth0, create a **Regular Web Application**. Under **Allowed Callback URLs**, enter the exact company origin plus `/auth/callback`, such as `https://tenantrestore-company.onrender.com/auth/callback`.
3. Configure **Client Secret (Basic)** as the token endpoint authentication method and **RS256** for ID token signing. TenantRestore verifies signed ID tokens and uses the OpenID Connect issuer and subject to look up company membership. Auth0's issuer is usually `https://YOUR_TENANT.auth0.com/`; use the exact issuer from its OpenID configuration.
4. Set these environment variables on the company service.

   | Variable | Value |
   | --- | --- |
   | `APP_MODE` | `company` |
   | `HOST` | `0.0.0.0` |
   | `DATABASE_URL` | Internal URL of the company database |
   | `PUBLIC_ORIGIN` | The company service's HTTPS origin, without a path |
   | `OIDC_ISSUER` | Exact HTTPS issuer URL from the provider |
   | `OIDC_CLIENT_ID` | Client ID of the Regular Web Application |
   | `OIDC_CLIENT_SECRET` | Client secret of the Regular Web Application |

5. Set this **Start Command**, then deploy.

   ```sh
   npm run db:migrate && npm start
   ```

An OpenID Connect provider other than Auth0 can also work if it supports discovery, Authorization Code with S256 PKCE, Client Secret Basic, and signed ID tokens. Set only the company URL as the callback.

[Auth0 application credentials](https://auth0.com/docs/secure/application-credentials) · [Auth0 callback URL setup](https://support.auth0.com/center/s/article/How-To-Redirect-Users-After-Login)

## 4. Give users access to a company

1. Create or locate each user in Auth0. Open **User Management → Users** and copy the user's **User ID**, which is the subject in the ID token.
2. In the company service's Render shell, run a command like the examples below with your company slug and the actual user IDs. The first command creates the company if needed. Rerunning the command for a member in the same company changes their role.

   ```sh
   npm run auth:member -- northwind 'Northwind' 'auth0|ADMIN_USER_ID' admin
   npm run auth:member -- northwind 'Northwind' 'auth0|VIEWER_USER_ID' viewer
   ```

   The company shell inherits the service's environment variables. Render shell access requires a paid web service. To provision from your machine instead, build the same revision, set the company environment variables in your terminal, and use the company database's **external** connection URL from an allowlisted IP. Keep the database and OIDC secrets in your environment.

3. Sign in through the company URL. An **admin** can create and edit tasks, import CSVs, and approve restores. A **viewer** can list company tasks and review a batch using its ID. Each identity has one company membership per deployment. Signing in through Auth0 is only the first step; a person gains company access after you add their membership. Deleting a membership removes its active app sessions.

[Auth0 user profiles](https://auth0.com/docs/manage-users/user-accounts/user-profiles) · [Render Shell availability](https://render.com/docs/ssh)

## 5. Verify both deployments

- Open the **recruiter URL** in a private window. It should go straight to **Run guided demo**.
- Open the **company URL** in a private window. It should show **Sign in**. Try a provisioned viewer and admin, then sign out and verify the task list is unavailable.
- Confirm the service URLs and database names are different. Use the same `PUBLIC_ORIGIN` in the company app and provider callback configuration.
- If you queue a background restore job, use the service shell to run `npm run restore:worker -- JOB_ID`. The dashboard's **Restore selected** action runs synchronously.
