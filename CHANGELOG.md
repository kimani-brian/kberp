# Changelog

All notable changes to KB ERP are recorded here. The project follows the phase
plan in [`phases.md`](phases.md); evidence for each phase lives in
[`BUILD.md`](BUILD.md).

## v0.1.0 — 2026-11-30

First public release of the repository. The five applications and their
document chains are complete from the repository side. Production go-live still
needs the human gates in [`docs/cutover.md`](docs/cutover.md).

### Added

- Contacts, Sales, Purchase, Inventory and Accounting with 202 menus and 130
  actions matching the parity fixture.
- Quote-to-cash and RFQ-to-payment chains, perpetual valuation, closing,
  payments, eTIMS payloads, reports and the durable outbox/worker.
- A one-command demo (`make demo`) with a deterministic, idempotent document
  seed and a five-minute tour in [`docs/demo.md`](docs/demo.md).
- A production deployment reference in [`deploy/`](deploy/): TLS proxy,
  internal metrics scraping, off-host WAL copy and an environment-file check.
- Project governance files: contributing guide, security policy, code of
  conduct, issue forms and a pull request template.
- Browser smoke suites for behaviour, menus and page controls: 204 checks in
  total. They create their own records, so they run on a clean database.

### Changed

- Opening an app now redirects to its first real menu action, matching Odoo,
  instead of rendering a development dashboard.
- Record forms use a two-column layout with a sticky chatter rail, a status
  flow and a totals footer. Editable fields are Odoo-style underline rows.
- `kberp clean-demo` removes only records carrying exact demo markers. It
  never truncates tables or deletes user-created records.
- CI runs on Node 24 actions and Python 3.12 with lint, types, client build,
  parity and the full test suite.

### Fixed

- Text search on a view containing a many2one field no longer applies `ILIKE`
  to an integer id and returns a 500.
- The menubar no longer clips its dropdown panels.
- A stale container can be detected by comparing the build stamp in debug mode
  with `make build-id` and `/readyz`.

### Known gaps

- No project license has been chosen yet.
- External penetration test, browser matrix and signed UAT remain human gates.
- TLS certificates, production secrets, off-host backups and a WSGI server are
  deployment responsibilities documented in [`deploy/`](deploy/).
