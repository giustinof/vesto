# Vesto — Gestionale Multi-Tenant per Atelier e Boutique

Monorepo del sistema gestionale **Vesto**, progettato come **monolito modulare** con isolamento multi-tenant rigoroso (`FORCE ROW LEVEL SECURITY` su PostgreSQL/Supabase + `pgvector`), destinato in prima istanza a **Vittogroup** (3 negozi fisici, 1 magazzino centrale "Baricentro", e-commerce **Drestige**) e aperto a boutique esterne tramite **onboarding self-service**.

> **Stato corrente:** `Fase 0` — Specifica architetturale, schema dati/RLS, protocolli di licensing Ed25519, pipeline di cutover una tantum da Atelier e design system. Nessun codice applicativo verrà scritto prima della validazione formale.

---

## Struttura del Monorepo

```text
vesto/
├── apps/
│   ├── web/                  # Portale Self-Service Onboarding, Admin SaaS & API/BFF (Vercel)
│   ├── gestione/             # Vesto Gestione — Desktop Tauri v2 (Catalogo, Giacenze, Annulli, Etichette, AI, Sync Drestige)
│   ├── cassa/                # Vesto Cassa — Desktop Tauri v2 (POS non fiscale, Vendite/Resi/Scambi, Cache SQLite, Pairing WS)
│   ├── palmare/              # Vesto Palmare — Mobile Capacitor iOS/Android (Scanner, Foto capi, Giacenze, Pairing Cassa)
│   └── worker/               # Async Job Worker (Cutover Atelier, Sync Drestige, Embedding pgvector, Sync Cloud -> NAS)
├── packages/
│   ├── db/                   # Client tipizzato Supabase, contratti RPC atomici (MAI service_role sui client)
│   ├── design-system/        # Host Grotesk, palette #10183F/#283D9E/#5A99ED/#E11F77, primitivi UI ad alto contrasto
│   ├── offline-sqlite/       # Schema SQLite locale, coda outbox idempotente, cache lease Ed25519
│   ├── shared-types/         # Contratti di dominio condivisi e validatori EAN-13
│   └── domains/              # 14 moduli del Monolito Modulare con confini espliciti
│       ├── tenants/
│       ├── onboarding/
│       ├── auth-rbac/
│       ├── licensing/
│       ├── remote-support/
│       ├── catalog/
│       ├── variants/
│       ├── inventory/
│       ├── pos/
│       ├── labels/
│       ├── commerce-sync/
│       ├── ai-assistant/
│       ├── audit-log/
│       └── one-shot-atelier-import/
├── assets/
│   └── brand/                # Loghi ufficiali Vesto (lockup completo e simbolo geometrico V)
├── docs/
│   ├── ARCHITECTURE.md
│   ├── DB_SCHEMA_RLS.sql
│   ├── LICENSING_AND_SUPPORT.md
│   ├── ONBOARDING_AND_TENANCY.md
│   ├── ATELIER_CUTOVER.md
│   └── DESIGN_SYSTEM.md
└── scripts/
    └── verify-atelier-xml.mjs # Verificatore deterministico unicità e collisioni sui 5 XML Atelier
```

---

## Documentazione di Specifica (Fase 0)

- [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) — Confini dei 14 moduli, topologia Cloud/Vercel/Supabase/NAS, perimetro non fiscale, pairing WebSocket e SQLite offline.
- [docs/DB_SCHEMA_RLS.sql](./docs/DB_SCHEMA_RLS.sql) — DDL completo PostgreSQL + `pgvector`, vincoli compositi multi-tenant, `FORCE ROW LEVEL SECURITY`, trigger EAN-13 immutabili, audit log append-only e funzioni RPC transazionali.
- [docs/LICENSING_AND_SUPPORT.md](./docs/LICENSING_AND_SUPPORT.md) — Device binding con chiavi asimmetriche OS Keychain/Secure Enclave, lease firmati Ed25519 a finestra mobile, anti-rollback clock (`clock_tampered`), heartbeat, support bundle sanitizzato e sessioni remote opt-in (15–30 min).
- [docs/ONBOARDING_AND_TENANCY.md](./docs/ONBOARDING_AND_TENANCY.md) — Flusso self-service multi-step per negozi esterni, allocazione prefissi EAN interni, RBAC multi-sede e feature flag (es. AI Assistant / piano Enterprise).
- [docs/ATELIER_CUTOVER.md](./docs/ATELIER_CUTOVER.md) — Pipeline batch una tantum sui 5 XML (`Clienti.xml`, `Disponibilita.xml`, `Listini.xml`, `Prodotti.xml`, `Riferimenti.xml`), regole di collisione (`MM_ID_TAGLIE_RIGHE`, `CANCELLATO`, `LI_CANCELLATO`, `RF_RECORD_ID`), quarantena, deduplica e report di cutover.
- [docs/DESIGN_SYSTEM.md](./docs/DESIGN_SYSTEM.md) — Tipografia Host Grotesk, palette cromatica istituzionale, regole anti-pattern (zero pillole decorative, zero glow/blur, zero spark icons, zero gradienti generici).

---

## Roadmap in 4 Milestone

1. **M1:** Fondazioni + DB/RLS/Audit + Onboarding Self-Service + Licensing/Device Binding Ed25519 + Heartbeat diagnostico
2. **M2:** Cutover Importer Atelier (una tantum) + Catalogo/Varianti/EAN-13 immutabili + Sync selettiva e revocabile Drestige
3. **M3:** Vesto Gestione (Tauri v2) + Motore Etichette (ZPL/PDF) + Assistenza remota opt-in + AI Assistant (`pgvector`)
4. **M4:** Vesto Cassa (Tauri v2) + Vesto Palmare (Capacitor) con Pairing WebSocket real-time + Continuità offline SQLite
