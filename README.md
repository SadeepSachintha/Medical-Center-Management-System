# Medical Center Management System (MCMS)
## Standalone Turnkey Clinical Solution
*A Turnkey Product of [SS Labz](https://ss-labz.pages.dev/)*

A high-performance, responsive, and completely offline-ready web application designed for outpatient clinics, polyclinics, and boutique medical centers. 

The system operates as a **single-tenant standalone container or local server deployment**, eliminating external cloud dependencies, mitigating cross-tenant data leaks, and ensuring zero-latency queue announcements on the local network (LAN).

---

## 1. Core Turnkey Architecture

* **Zero CDN Dependency**: Styled with local system font stacks. Works 100% offline in air-gapped environments without breaking layout grids or lagging during font loads.
* **Thermal Receipt Printing (80mm)**: Custom CSS print sheets (`@media print`) format walk-in token slips and payments receipts to match standard 80mm wide thermal roll sizes.
* **Keyboard-Wedge Barcode/QR Scanner Input**: Global keyboard event listeners capture high-speed key scan signals (key interval < 45ms) to automatically scan item batch numbers in pharmacy direct sales and select patient cards in check-ins.
* **Local Database Backups**: Includes an admin dashboard interface to trigger client-side JSON dumps of `db.json` database state and logs, plus monitoring configurations for nightly container backup crons.
* **Visual Triage Vitals Alerts**: Automatic diagnostics categorizing vital sign ranges (Hypertension, Tachycardia, Fever, etc.) into visual glowing borders and alert banners.
* **Pharmacist Alerts Center**: Top-level summary board displaying low-stock alerts (`qty <= minStockLevel`) and expiry warnings (medicines expiring within 30 days).
* **HIPAA Compliance Log Exporter**: Searchable compliance audits page allowing administrators to filter by role, search keyword, and date range, with a single-click CSV spreadsheet exporter.

---

## 2. Technology Stack

* **Frontend SPA**: React 19 (Vite) + TypeScript.
* **CSS & Design**: Tailwind CSS. Built with sleek custom glassmorphism panels, customized layouts, and hover animations.
* **State Management & Data Queries**: TanStack Query (React Query) for API polling and mutation cache invalidations + Zustand.
* **Real-time WebSockets Sync**: Socket.io (server) + Socket.io-client (React) with cookie JWT handshake auth and role-scoped rooms.
* **Browser Speech Synthesis**: Web Speech API for Waiting Room voice announcements.
* **Backend Server**: Node.js Express 5 server running in CommonJS mode (`.cjs`) with Zod schema validation, scrypt password hashing, and `HttpOnly` HS256 JWT sessions.
* **Database File System**: Atomic JSON file datastore (`db.json` / `/app/data/db.json`) backing patients, appointments, triage, prescriptions, billing invoices, and HIPAA logs.

---

## 3. Project Directory Structure

```
Medical-Center-Management-System/
├── .env.example                # Environment variable reference
├── db.json                     # Local JSON file database (container uses /app/data/db.json)
├── package.json                # Project configurations & scripts
├── server/
│   ├── index.cjs               # Hardened Express 5 REST & Socket.io backend
│   ├── security.cjs            # HS256 JWT sessions, scrypt hashing, RBAC, CORS/Origin & headers
│   ├── validation.cjs          # Zod request/query validation schemas
│   ├── database.cjs            # Atomic JSON datastore with collision-safe IDs
│   ├── mailService.cjs         # HTML-escaped SMTP mailer & PDFKit receipt/summary generator
│   └── tests/
│       └── security.test.cjs   # Automated security & RBAC test suite (`npm test`)
└── src/
    ├── main.tsx                # App entrypoint
    ├── App.tsx                 # Core workspace router, session check, & hotkey listeners
    ├── index.css               # Tailwind directives & print sheets
    ├── lib/
    │   └── api.ts              # Credentialed fetch wrapper with 401 session handling
    ├── store/
    │   ├── authStore.ts        # Server-verified Zustand authentication state
    │   └── queueStore.ts       # Authenticated Socket.io real-time state
    ├── components/
    │   ├── ui/                 # Card, Button, and Input primitives
    │   ├── Sidebar.tsx         # Responsive sidebar menu (role-scoped)
    │   ├── Header.tsx          # Real-time indicators & patient quick lookup
    │   └── LiveQueueBoard.tsx  # Fullscreen TV monitor display board (`/api/queue/board`)
    └── pages/
        ├── Login.tsx           # Authentication portal (demo quick-login dev-only)
        ├── Receptionist/
        │   ├── PatientOnboarding.tsx # Patient demographics registration & QR card
        │   ├── QueueScheduler.tsx    # Token allocations & triage inputs
        │   └── BillingDesk.tsx       # Unpaid ledgers & thermal checkout printouts
        ├── Doctor/
        │   └── ConsultationPad.tsx   # EHR chart sheets, checkboxes, & Rx builders
        ├── Pharmacist/
        │   ├── PrescriptionQueue.tsx # Authorized Rx fulfillment queue
        │   └── InventoryManager.tsx  # Drug stock tables & wedge barcode sales
        └── Admin/
            ├── UserManagement.tsx    # Admin portal & sanitized database backup controls
            ├── AuditLogs.tsx         # Filterable compliance logs & CSV export
            └── FinancialAnalytics.tsx # Revenue and payment method analytics
```

---

## 4. Installation & Local Development Setup

### Prerequisites
* **Node.js**: Version 22 or newer (matches the production Docker image).
* **NPM**: Built-in package manager.

### 1. Install Dependencies
Initialize and pull packages:
```powershell
npm install
```

### 2. Launch Development Servers
Vite client runs on port `5173` and the Express backend runs on port `3001`. Run:
```powershell
npm run dev
```
Open [http://localhost:5173](http://localhost:5173) in your web browser.

### 3. Build & Test
To compile the production bundle inside `dist/` and run the automated security test suite:
```bash
npm run build
npm test
```

### 4. Turnkey Docker Deployment (LAN Service)
You can deploy the entire clinical suite as a lightweight, non-root single-port Docker container (`node:22-alpine`):
1. Copy `.env.example` to `.env` and set a strong `JWT_SECRET` (at least 32 characters).
2. Build and launch the container in the background:
   ```bash
   docker-compose up --build -d
   ```
3. Open your browser and navigate to `http://localhost` (or via your HTTPS reverse proxy with `COOKIE_SECURE=true`). The container serves both the compiled Vite frontend and backend WebSockets API.
4. Database data (`/app/data/db.json`) is mounted on a persistent Docker volume named `aura-mcms-data` to protect logs and records across container restarts.

---

## 5. Demo Logins (Development Mode)

In development mode (`npm run dev`, or when built with `VITE_ENABLE_DEMO_LOGIN=true`), the login screen provides quick demo profiles. In production builds, the quick-login panel is hidden by default:
* **System Administrator**: `admin` / `admin123`
* **Doctor (Physician)**: `doctor` / `doctor123`
* **Receptionist (Front Desk)**: `receptionist` / `reception123`
* **Pharmacist**: `pharmacist` / `pharmacy123`

---

## 6. End-User Manual

For clinical staff instructions, steps on registration, vital triages, and prescriptions, refer directly to [USER_MANUAL.md](./USER_MANUAL.md).

---

## 7. Security & Deployment Configuration

Aura MCMS enforces cookie-backed HS256 JWT sessions, scrypt password hashing, role-based access control (RBAC), Origin/CSRF protection, and authenticated Socket.io rooms.

| Variable | Description | Default / Requirement |
|---|---|---|
| `JWT_SECRET` | HMAC-SHA256 session signing key | Required in production (min 32 chars) |
| `COOKIE_SECURE` | Sets `Secure` attribute on session cookie | `true` in production (`false` only for plain HTTP test) |
| `CORS_ORIGINS` | Comma-separated allowed browser origins | `http://localhost:5173,http://127.0.0.1:5173` in dev; empty in prod |
| `MCMS_DB_FILE` | Path to JSON datastore file | `./db.json` (container: `/app/data/db.json`) |
| `TRUST_PROXY` | Express `trust proxy` setting behind reverse proxy | Unset (`false`) |
| `MAIL_TRANSPORT` | Set `disabled` to suppress SMTP delivery | Enabled when SMTP configured |
| `VITE_ENABLE_DEMO_LOGIN` | Build-time flag to expose demo quick-login buttons | `false` in production builds |

> **Important:** Change all default demo passwords (`admin123`, `doctor123`, `reception123`, `pharmacy123`) immediately before exposing Aura MCMS outside localhost, and terminate TLS in front of the container (`COOKIE_SECURE=true`).
