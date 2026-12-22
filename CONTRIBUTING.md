# Contributing to DarkSec NIGHTWATCH

Thanks for wanting to improve the console. NIGHTWATCH is an offline-first field tool, so contributions are judged by a simple question: **does this still work when the network, the cloud and the grid are gone?**

This guide covers what to send, how to set up, what the checks are and what a good pull request looks like.

---

## What is useful

- **Bug reports** with steps, environment details and logs (see below).
- **Fixes** for real defects, with a regression test when the backend is involved.
- **Module improvements** in `darksec/` or `ui/`, matching the existing patterns.
- **Hardware reports**: SDR, GPS, ADS-B, Piper/voices, printer-style PDF quirks, Raspberry Pi and uConsole behavior.
- **Documentation**: README, `docs/`, field manual content in `darksec/data/manual/`, reference cards in `darksec/data/reference.json`.
- **Map and feed sources**: new public tile providers or feeds, with the source documented in `docs/DATA_SOURCES.md`.
- **UI/UX and accessibility** improvements that keep the tactical look and keyboard flow.
- **Translations and theme refinements**.

Open an issue before starting anything large (new dependency, new subsystem, schema change, security model change) so we can agree on the shape first.

## Ground rules

These are non-negotiable design constraints:

1. **Offline first.** Every feature must degrade gracefully with no network. Cache, label the age of data, and keep working.
2. **Local only.** No telemetry, analytics, tracking pixels or cloud calls. The API binds to `127.0.0.1` by default; LAN access stays opt-in.
3. **Honest hardware.** Never fabricate device status, spectrum, GPS fixes, satellites or readings. If a tool is missing, say so and explain how to install it.
4. **Your library stays yours.** Documents are indexed in place and never moved, renamed or rewritten. The bundled archive is read-only.
5. **Operator control.** Transmit stays hard-gated (settings + legal attestation + per-transmission confirmation). Destructive actions stay phrase-gated.
6. **Custody over lock-in.** Plain SQLite, JSON/CSV exports and readable backups. No proprietary formats.
7. **Honest security claims.** Document what the vault does *and* what it does not do. Never imply protection that isn't there.

## Development setup

Requirements: **Python 3.10+**. Node.js is only needed for the Electron shell and the JS lint step.

```bash
git clone https://github.com/wickednull/DarkSec-Database.git
cd DarkSec-Database

# system tools + venv (recommended)
./install.sh              # or: ./install.sh --no-system
./install.sh --with-sdr    # optional radio/GPS tools

# or manually:
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt -r requirements-dev.txt
npm install               # only for the desktop shell
```

Run the console against a throwaway data directory while developing:

```bash
DARKSEC_DATA=/tmp/darksec-dev PYTHONPATH=. \
  python3 -m darksec --port 8765 --token dev --no-index
```

Then open `http://127.0.0.1:8765/?token=dev`. `./launch-web.sh` does the same with a random token and a browser, and `./launch-desktop.sh` runs the Electron shell.

## Project layout

| Path | What it is |
| --- | --- |
| `darksec/server.py` | FastAPI app factory and every API route |
| `darksec/db.py` | SQLite schema, migrations and helpers |
| `darksec/config.py` | Paths, defaults, assistant personalities |
| `darksec/library.py` | Document indexing, FTS5, extraction |
| `darksec/sdr.py` | Radio processes, live audio, ADS-B, TX gating |
| `darksec/feeds.py`, `intel.py` | Feed fetchers/cache and threat synthesis |
| `darksec/tilecache.py`, `mbtiles.py` | Offline map tile pipeline |
| `darksec/assistant.py` | Delamain / Ollama integration |
| `darksec/security.py` | Vault crypto and operator-data purge |
| `ui/` | Bundled SPA: `index.html`, `css/`, `js/`, `js/views/`, vendored MapLibre/PDF.js/HLS |
| `ui/js/views/` | One module per screen (dashboard, map, sdr, security, …) |
| `tests/` | pytest suite, uses a throwaway data directory |
| `tools/` | doctor, selfcheck, release checks, bundle/USB builders |
| `docs/` | Project docs **and** the GitHub Pages site (`docs/index.html`, `docs/assets/`) |
| `maps/`, `manuals/`, … | Read-only document and map library roots |

Runtime data lives in `fielddata/` and is **never committed**: the database, uploads, recordings, backups and logs are all ignored by git, as are PDFs/EPUBs/DjVu/CBZ and agent instruction files.

## Coding standards

**Python**
- Match the surrounding style: small helpers, docstrings on public functions, explicit error messages.
- Keep API routes in `server.py`; put reusable logic in the owning module.
- Use the `Database` helpers (`query`, `one`, `insert`, `update`, `delete`, `transaction`) rather than raw connections.
- Raise `HTTPException` with a clear `detail` for API errors; audit security-relevant actions with `d.audit(...)`.
- Do not add a dependency for something the standard library can do. Discuss any new dependency first.

**JavaScript**
- Plain ES modules, no framework and no build step. Use the helpers in `ui/js/components.js`.
- No external CDN, no remote fonts, no analytics. Vendor anything you truly need under `ui/vendor/`.
- Keep views lazy-loaded through `ui/js/main.js`; clean up timers/listeners in the returned cleanup function.
- Long lists and big documents should stay responsive on a Raspberry Pi.

**HTML/CSS**
- Reuse the tokens in `ui/css/app.css`. Keep the dark/light theme system intact.
- The docs site is self-contained: no external assets, keep `docs/assets/site.css` and `site.js` in sync with `docs/index.html`.

## Security-sensitive code

Changes touching any of these areas get extra review:

- `darksec/security.py` (vault, KDF, purge) and anything that stores secrets.
- Token/cookie/CSRF/origin/host checks and the security headers in `create_app`.
- Subprocess execution, file-path handling and anything that takes a path from the client.
- The SDR transmit interlock and ADS-B receiver management.
- The assistant tool bridge and its rate limits.

Never weaken a boundary "temporarily". If a change alters the security model, update the README's security section and the in-app notices at the same time.

## Testing and checks

Before opening a pull request, run:

```bash
npm run check        # JS syntax + Python compile + offline selfcheck
npm run test         # pytest suite (throwaway DB, no network, no Ollama)
npm run check:all    # both, plus release checks
```

Individually:

```bash
node tools/check-js.mjs        # every UI module parses
python3 tools/selfcheck.py     # parsers, schema, config, assistant sanitizer
python3 -m pytest tests/test_api.py -q
python3 tools/release_check.py --strict
python3 tools/doctor.py        # host tools present?
```

Guidelines:

- Tests must not touch the real `fielddata/`, the network or Ollama. `tests/conftest.py` points `DARKSEC_DATA` at a temp directory.
- Add an API-level regression test in `tests/test_api.py` (or the matching `tests/test_*.py`) whenever you change behavior.
- Bug fixes should include a test that fails before the fix and passes after.
- If you can't run something (no SDR hardware, no printer, no Windows machine), say so in the PR and describe what you did verify.

## Commits and pull requests

- One logical change per commit; keep formatting noise out of functional commits.
- Message style follows the history: `area: short imperative summary` (e.g. `maps: stop auto-cache from triggering provider blocks`).
- Don't commit generated files, `fielddata/`, document binaries, screenshots you didn't take, or anything under `node_modules/`/`dist/`.
- Do not bump the version in a feature PR unless asked; releases are cut separately.
- In the PR description include:
  - **What** changed and **why**
  - **How you tested** it (commands, hardware, OS)
  - Screenshots for UI changes
  - Any migration or security implications
- Keep PRs reviewable. A big feature is easier to review as a series of small commits.

## Releases

Maintainers handle releases. The version must agree in three places: `package.json`, `darksec/__init__.py` and the `BUILD` string in `ui/index.html`. The full checklist is in [docs/RELEASE.md](docs/RELEASE.md).

## Reporting bugs

Open a GitHub issue and include:

- NIGHTWATCH version, OS and Python version.
- Whether you used the browser, Electron or LAN access.
- Exact steps to reproduce, expected vs actual behavior.
- Relevant `fielddata/logs/` output or terminal errors (redact anything sensitive).
- For SDR: `rtl_test -t` / `hackrf_info` output and the **Diagnose receiver** report.
- For maps: the source and the **DIAGNOSE** report from Settings → Offline maps.

Never attach your database, vault contents, real position or personal documents. A screenshot of the error is fine.

## Security reports

Please **do not** open a public issue for a vulnerability. Use GitHub's private vulnerability reporting on the Security tab if it is available, or contact the maintainer directly. Include steps to reproduce and the impact you believe it has. You'll get a response as soon as possible; credit is given unless you ask otherwise.

## Conduct

Be direct, be useful, be decent. Disagreement about tools, doctrine and trade-offs is welcome; harassment, bigotry, doxxing and personal attacks are not. Maintainers may close or block anything that makes the project worse to work on.

## Licensing

The project is ISC licensed (see [LICENSE](LICENSE)). By contributing you agree that your code, documentation and assets are licensed under the same terms. Only submit material you have the right to share: no copyrighted documents, no third-party images or fonts without a compatible license, and no content that violates the law.

---

If something in this guide is wrong or out of date, fix it in the same PR. It's a document like any other.
