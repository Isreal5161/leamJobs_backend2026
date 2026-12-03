# LeamJobs Job Portal - Backend API

A professional Node.js/Express backend for the LeamJobs job portal platform.

## Tech Stack

- **Runtime**: Node.js 22.x
- **Framework**: Express.js
- **Database**: PostgreSQL 10.23
- **ORM**: Prisma
- **Authentication**: JWT with bcrypt
- **Validation**: Zod
- **Security**: Helmet, CORS, express-rate-limit
- **Email**: Nodemailer
- **Task Scheduling**: node-cron
- **Testing**: Jest & Supertest

## Project Structure

```
src/
  ├── server.js           # Entry point
  ├── app.js              # Express app configuration
  ├── config/             # Configuration files
  │   ├── env.js          # Environment variables
  │   └── database.js     # Database connection
  ├── routes/             # API routes
  ├── controllers/        # Request handlers
  ├── services/           # Business logic
  ├── middleware/         # Express middleware
  ├── utils/              # Utility functions
  └── validators/         # Zod validation schemas
prisma/
  └── schema.prisma       # Database schema
tests/                    # Test files
```

## Setup Instructions

### Prerequisites

- Node.js 22.x
- PostgreSQL 10.23
- npm or yarn

### Installation

1. **Clone the repository**
   ```bash
   git clone <repository-url>
   cd job-portal-backend
   ```

2. **Install dependencies**
   ```bash
   npm install
   npm install -D  # Install dev dependencies
   ```

3. **Configure environment variables**
   ```bash
   cp .env.example .env
   # Edit .env with your configuration
   ```

4. **Initialize Prisma**
   ```bash
   npm run prisma:generate
   npm run prisma:migrate:dev
   ```

5. **Start development server**
   ```bash
   npm run dev
   ```

The server will start on `http://localhost:5000` by default.

## Available Scripts

- `npm start` - Start production server
- `npm run dev` - Start development server with hot reload
- `npm test` - Run test suite
- `npm run prisma:generate` - Generate Prisma client
- `npm run prisma:migrate:dev` - Create and apply database migrations
- `npm run prisma:studio` - Open Prisma Studio

### Admin account provisioning

Existing `ADMIN` accounts are preserved as Super Admins. Super Admins create and manage staff through the protected `/api/admin/staff` endpoints; invited staff activate through `/api/auth/admin-invitations/accept` and then use the existing `/api/auth/login` endpoint. The invitation email links to the frontend `/admin/accept-invitation` page. Do not use `bootstrap-admin.js` as a staff invitation or provisioning workflow.

## Environment Variables

See `.env.example` for all available configuration options.

Key variables:
- `NODE_ENV` - Environment (development, production)
- `PORT` - Server port
- `DATABASE_URL` - PostgreSQL connection string
- `JWT_SECRET` - JWT signing secret
- `FRONTEND_URL` - Frontend origin for CORS

## API Documentation

### Interview scheduling

All routes require a bearer token. Employer routes require the `EMPLOYER` role; seeker routes require `SEEKER`.

| Method | Route | Purpose |
| --- | --- | --- |
| `POST` | `/api/employer/jobs/:jobId/applications/:applicationId/interviews` | Schedule an interview for an application owned by the employer |
| `GET` | `/api/employer/interviews` | List the employer's interviews |
| `GET` | `/api/employer/interviews/:interviewId` | Get an employer-owned interview |
| `PATCH` | `/api/employer/interviews/:interviewId` | Update details or reschedule an active interview |
| `POST` | `/api/employer/interviews/:interviewId/cancel` | Cancel an active interview |
| `GET` | `/api/seeker/interviews` | List the seeker's interviews |
| `GET` | `/api/seeker/interviews/:interviewId` | Get a seeker-owned interview |

Create requests require `localDate` (`YYYY-MM-DD`), `localTime` (`HH:mm`), `timezone` (a named IANA time zone), and `method`. The server converts the supplied local date/time into the authoritative UTC `scheduledAt` instant; past times, invalid zones, and ambiguous or nonexistent local times during daylight-saving transitions are rejected. Optional fields are `durationMinutes` (5–480, default 30), `message`, `meetingUrl`, `phoneNumber`, and `location`. `VIDEO` requires an HTTPS `meetingUrl`; `PHONE` and `WHATSAPP` require `phoneNumber`; `IN_PERSON` requires `location`; `OTHER` requires at least one of those contact fields. Phone numbers must be international (leading `+`) and are normalized before storage. Seeker responses include `whatsappNumber` and a server-generated HTTPS `whatsappUrl`; when an application conversation exists, they also include a safe internal `messageUrl`. `LEAMJOBS` creates or reuses the application conversation server-side.

Updates that change the schedule must provide `localDate`, `localTime`, and `timezone` together. Cancellation accepts an optional `{ "reason": "..." }` body (maximum 1000 characters). Interview response objects contain ordered `events` with `eventType`, `createdAt`, and old/new schedule snapshots where applicable, alongside the UTC `scheduledAt` ISO string, timezone, application, contact details, timestamps, job/company context, and role-specific applicant or employer details. Rescheduling remains a scheduled interview and is identified by its `RESCHEDULED` event. Employer responses include `actions.canEdit` and `actions.canCancel`; seeker responses never expose employer-only actions.

Lists accept `page`, `limit` (1–50; defaults to 1 and 20), `status`, `from`, and `to`. They return `data.interviews` and `data.pagination`; create and detail responses return `data.interview`. Interview identities are derived from the authenticated employer and application records, never from request-body IDs.

## Database

### Current Schema

- **User** - User accounts with UUID primary key, supporting multiple roles (SEEKER, EMPLOYER, ADMIN)

### Withdrawal destination snapshots

New withdrawal records persist the provider, payout method, country, bank details, masked account number, verification time, encrypted account identifier, and encrypted transfer metadata as a snapshot of the destination used for that request. Sensitive snapshots use the existing AES-256-GCM `PAYOUT_ENCRYPTION_KEY`; storing a copy on each withdrawal extends retention and requires the same access controls and retention policy as payout-account data.

The additive snapshot migrations do not backfill existing withdrawals: a current payout account cannot prove which destination was used historically. Legacy NGN and provider-pinned Paystack withdrawals continue to use their linked payout account when snapshots are absent; USD withdrawals without both the encrypted account-number and transfer-metadata snapshots are held for manual review and must not be executed. Apply the prepared additive migrations before deploying code that writes snapshot fields.

The United States USD Flutterwave route stores and snapshots the beneficiary's account number and the required routing number, SWIFT code, bank name, account type, address, ZIP/postal code, street number, and street name. It is controlled by the default-off `LEAMJOBS_FREELANCE_USD_WITHDRAWALS_ENABLED` flag in addition to the existing payment and withdrawal switches. Flutterwave's transfer API requires an integer USD amount; quotes that would produce a fractional USD payout are rejected.

If a Flutterwave transfer request has an unknown outcome and no transfer ID was returned, keep the withdrawal in `PROCESSING` with its reservation intact; do not retry or execute it again. An authorized admin must locate the original transfer ID from Flutterwave's trusted merchant records using the saved withdrawal reference, then submit only that ID to `POST /api/admin/withdrawals/:id/recover-flutterwave-transfer`. The backend looks up the transfer directly with Flutterwave and checks its ID, saved reference, payout amount, currency, and withdrawal owner before associating it, writing a financial audit record, and allowing normal reconciliation. If Flutterwave cannot verify a matching transfer, no association or financial state change is made and the withdrawal remains pending manual review.

The Nigerian USD domiciliary route is deliberately unavailable: current Flutterwave documentation says IMTO transfers to USD domiciliary accounts are unavailable. The implementation also requires approved merchant/KYC remitter details before accepting the route if provider availability changes. These values must not be inferred from user profile information.

### Running Migrations

```bash
# Create a new migration
npm run prisma:migrate:dev

# Apply migrations to production
npm run prisma:migrate:deploy

# View database in Prisma Studio
npm run prisma:studio
```

## Security

- All passwords are hashed using bcrypt
- JWT tokens used for authentication
- Security headers enforced with Helmet
- CORS configured for specific frontend origins
- Rate limiting applied to prevent abuse
- Input validation with Zod

## Deployment

### Production Hosting: Namecheap Stellar Business

1. Set `NODE_ENV=production`
2. Configure `DATABASE_URL` for production PostgreSQL
3. Set `FRONTEND_URL` to the HTTPS frontend origin used by recovery and OAuth redirects; set `FRONTEND_URL_PROD` for any additional permitted frontend origin
4. Generate a cryptographically random `JWT_SECRET` of at least 32 bytes
5. Set `TRUST_PROXY_HOPS` only after confirming the deployed reverse-proxy topology. It defaults to `0`; do not trust forwarded client addresses unless every configured hop is controlled by the deployment
6. Configure SMTP for production email service
7. Deploy using appropriate Node.js hosting configuration

Access tokens expire after 15 minutes. A rotating, opaque refresh credential is stored only in an HttpOnly, Secure-in-production, SameSite=Strict cookie and is bound to the server-side `AuthSession`; sessions expire after 30 days. Each refresh cookie is scoped to `/api/auth/refresh/<session-id>`, so a delayed response for one session cannot replace another account's refresh cookie. Refresh requests require an allowed `Origin`, `X-Refresh-Request`, and a UUID `X-Refresh-Attempt` idempotency key. A retried operation with the same attempt ID receives the same successor; replay of a consumed token with a different attempt ID revokes only that session. The refresh credential is never returned in JSON or stored in browser localStorage. Cross-tab authentication operations require the browser Web Locks API; unsupported browsers fail closed with an explicit update-browser error rather than relying on a non-atomic storage lock.

Before deploying this backend version, apply `prisma/migrations/20261202100000_add_rotating_auth_refresh_tokens` and `prisma/migrations/20261202110000_add_auth_refresh_token_history`. The first adds nullable refresh-token hash and expiry fields to `AuthSession`; the second adds a cascading `AuthRefreshToken` history table, including the rotation attempt ID, and backfills any current refresh hashes. Existing unexpired legacy sessions receive a refresh credential when `/auth/me` is next called; already-expired sessions must sign in again. No new environment variables are required; `JWT_SECRET` remains the signing and rotation-proof key, and the legacy `JWT_EXPIRE` setting is no longer read.

Login IP/account buckets count failed attempts; successful sign-ins do not consume those buckets. Auth requests also share a coarse 100-request-per-IP limit applied before body parsing; endpoint-specific limits follow parsing. Authenticated API requests are limited per user, while invalid credentials on protected routes are limited per source IP. Logout bypasses the general authenticated-request limit. Authentication and general API rate-limit stores are process-local: keep one Node.js process on this hosting setup, or configure a shared store before running multiple workers/hosts. Process restarts reset these in-memory counters.

Auth routes use a 32 KB JSON/form body limit. `TRUST_PROXY_HOPS` defaults to `0`; confirm the live Namecheap proxy topology and configure only the exact number of controlled proxy hops before relying on client-IP rate limits. Do not trust arbitrary forwarded headers.

## Testing

```bash
npm test
```

## Contributing

Follow the project structure and coding conventions. All code must pass tests before merging.

## License

ISC
