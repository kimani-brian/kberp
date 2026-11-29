# Browser matrix

`make smoke-all` drives Chrome against the running stack. This matrix records
the manual checks needed before go-live. Leave every result as **Not run** until
someone actually runs it on that browser; an empty cell is not a pass.

Run against the staging URL with a production-shaped account, not the demo
database:

```bash
KB_BASE_URL=https://staging.example.com make smoke-all
```

For each browser, also check sign-in, a list search, opening a dropdown, a
record form save, a report, and the WebSocket state indicator.

| Browser | Version | OS | Smoke suite | Manual pass | Evidence / date | Tester |
|---|---|---|---|---|---|---|
| Chrome | latest stable | Linux | Not run | Not run | | |
| Firefox | latest stable | Linux | Not run | Not run | | |
| Edge | latest stable | Windows | Not run | Not run | | |
| Safari | latest stable | macOS | Not run | Not run | | |
| Chrome | latest stable | Android | Not run | Not run | | |
| Safari | latest stable | iOS | Not run | Not run | | |

## What counts as a pass

- All launcher tiles and top-bar menus open without an access-denied page.
- Search, kanban toggle, record creation and object buttons work.
- Dropdowns are visible, not clipped by the top bar.
- No console errors, failed requests or blank screens.
- The WebSocket indicator reaches the connected state.
- Report totals agree with the ledger view on the same data.

## Recording a failure

Open a bug with the browser, OS, exact version, screen, steps and a screenshot.
A failure in posting, stock integrity or access control blocks go-live;
cosmetic failures are scheduled for the next release. Link the bug in the
evidence column rather than changing **Manual pass** to yes.
