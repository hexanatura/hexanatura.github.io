# Local Business Admin

The local-business admin UI is served inside the authenticated dashboard. It uses
the existing `checkAdminAccess` callable and stores records only in the
`localProducts`, `localLocations`, `localSales`, `localStockMovements`,
`localStockTransfers`, and `localDailyReports` collections. Online catalog,
orders, and order notifications are not used by these workflows.

The dashboard has five sections: Overview, Inventory, Reports, User Management,
and Settings. Product catalog editing and transfers are inside Inventory; store
details and report schedules are inside Settings. User Management assigns each
manager an active store and provisions the email/password used by the franchise
POS. Passwords are sent only to Firebase Authentication and shown once after a
save; they are never written to Firestore. A manager can be reassigned or given
a new password by editing that access record.

The POS login store list contains active store names. The selected store is sent
to the authenticated access callable and must match the manager profile's
assigned location; it is not used as an authorization source. All data access
continues to use the manager profile's server-verified location.
Manager permissions are checked by callable authorization and Firestore/Storage
rules. Stock or product management also requires stock visibility; manager
profiles with inconsistent permissions cannot use those management actions.
The dashboard, POS, and admin fragment are excluded from the sitemap and return
noindex/no-store headers where served by Firebase Hosting. These headers deter
indexing and browser caching; they do not replace authentication. The static
login shells remain fetchable, while business records and privileged actions
require an authenticated admin or an assigned, permitted franchise manager.

Reports can download sales and stock movement CSV files for one store and an
inclusive date range in India Standard Time. Sales exports include bill,
cashier, item, price, tax, total and payment details. Stock exports include
movement type, quantity and balances, reason/reference, bill/transfer, and staff
details. Existing scheduled daily summaries and their revisions remain
available in the Reports section.

## Data ownership

- `localProducts/{productId}` is the shared local catalog. Product metadata
  includes `sku`, `shortName`, `category`, `packSize`, `pricePaise`, optional
  `mrpPaise`, optional `taxRateBps`, `assignedLocationIds`, image URL/path,
  active status, and audit timestamps/UIDs.
- `localLocations/{locationId}` stores the local outlet, its default
  `taxRateBps`, active status, and a `reporting` map:
  `{ enabled: boolean, dailyReportTime: "HH:mm" }`. The report time is India
  Standard Time. Location stock and product availability are in the existing
  `stock/{productId}` and `products/{productId}` subcollections.
- `localStockTransfers/{transferId}` is admin-readable and backend-write-only.
  Transfers move through `pending -> dispatched -> received`; a pending transfer
  may instead be cancelled. Dispatch and receive are idempotent and atomically
  update stock plus an immutable stock movement for each product.
- `localDailyReports/{YYYY-MM-DD_locationId}` is an immutable first report
  revision plus the current report view. Revisions and delayed-sale idempotency
  events live under `revisions/{revision}` and `revisionEvents/{eventId}`.
  Admin clients have read-only access.

## Daily reports

The scheduled function runs every five minutes in `Asia/Kolkata`. For each
active location whose configured time matches, it saves the previous local
calendar day's report. The business-day query window is `[00:00, next 00:00)`
IST. Existing opening/closing stock snapshots are included when available;
sales, payment method totals, product quantities, stock movements, and
reconciliation differences are stored in paise/whole units.

If a sale event is delivered after its daily report already exists, the report
is rebuilt from that day's server records and appended as a new revision. It
does not send email or invoke online-order notification handlers. Current
refund and pending-offline counts are zero because neither workflow is part of
the local POS contract yet.

## Local verification

Run all app emulators locally with the demo project ID:

```powershell
firebase emulators:start --project demo-franchise-pos --only auth,firestore,functions,storage
```

In another PowerShell terminal, seed a local-only administrator. The script
refuses to run unless both Auth and Firestore emulator environment variables
match their local ports. It prints a newly generated password; rerunning the
script replaces that password.

```powershell
$env:GCLOUD_PROJECT = "demo-franchise-pos"
$env:FIREBASE_AUTH_EMULATOR_HOST = "127.0.0.1:9099"
$env:FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080"
npm --prefix functions run seed:local-admin
```

Serve the repository over HTTP, then open
`http://localhost:8765/dashboard.html?emulator=1`. The dashboard displays a
local-emulator banner and points Auth, Firestore, Functions, and Storage at
localhost. The emulator test login is not a production account.

From the repository root, run the focused pure report tests:

```powershell
node --test functions/test/local-business-reports.test.js
```

The Firebase rules suite requires the Firestore and Storage emulators:

```powershell
npm --prefix functions run test:rules
```

The UI expects the dashboard to initialize Firebase compat SDK and expose
`window.db` and `window.careerFunctions`; opening the fragment as a standalone
page is not a supported sign-in flow.