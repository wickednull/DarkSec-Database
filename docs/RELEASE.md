# Release checklist

NightWatch is a local-only application with a manual release workflow. Run this
checklist from the release checkout, not from a running operator data directory.

## 1. Preconditions

- [ ] `fielddata/` is not staged, tracked or copied into the release.
- [ ] No PDF/EPUB/DjVu/CBZ files are staged or tracked.
- [ ] The working tree contains only intended changes.
- [ ] `requirements.lock.txt` matches `requirements.txt` for direct dependencies.
- [ ] `docs/DATA_SOURCES.md` still reflects any changed feed or map source.

## 2. Automated gate

```bash
npm run check:all
python3 tools/release_check.py --strict
python3 tools/doctor.py --strict
```

`check:all` runs JavaScript syntax checks, Python compile checks, the offline
selfcheck and the full pytest suite. `release_check.py` verifies version
strings, Electron build inclusions, tracked-file hygiene, high-signal secrets,
and dependency lock coverage. `doctor.py` verifies the host tools.

For a build-environment install:

```bash
python3 -m pip install -r requirements.lock.txt -r requirements-dev.txt
```

## 3. Version bump

Keep these in sync:

- `package.json` → `version`
- `darksec/__init__.py` → `__version__`
- `ui/index.html` → `BUILD <version> // NIGHTWATCH`

`release_check.py` fails if they disagree.

## 4. Smoke test

```bash
DARKSEC_DATA=/tmp/nightwatch-release-smoke PYTHONPATH=. \
  python3 -m darksec --port 8765 --token release-check --no-index
```

- [ ] Dashboard loads and status bar updates.
- [ ] Map → 2D and 3D open; fullscreen button works; saved view saves/restores.
- [ ] Intel → DEFCON & COMMANDS, Source Health and feed refresh render.
- [ ] Settings deep links (`?section=intel`, `?section=maps`, `?section=radio`) land correctly.
- [ ] Library opens a text document and a PDF.
- [ ] Vault unlock/lock works.
- [ ] No console errors in the browser or Electron main process.
- [ ] Stop the smoke instance and remove `/tmp/nightwatch-release-smoke`.

## 5. Package and commit

```bash
npm run dist          # optional AppImage/NSIS build
git add <intended files>
git status --short    # verify no fielddata/, documents, caches or secrets
git commit -m "<release message>"
```

Review the commit diff before pushing. Do not use `git add -A` in this tree; it
often carries unrelated operator data or old generated files. Push manually
from the release checkout.

## 6. Tag and verify

```bash
git tag -a v<version> -m "NightWatch <version>"
git push origin <branch> --tags
```

- [ ] `npm run check:all` is green on the pushed commit.
- [ ] Download/open the built artifact on a clean machine or profile.
- [ ] Confirm the artifact starts with no network available.
- [ ] Confirm the version displayed in the UI matches the tag.

## Rollback

If a release is bad, revert the release commit, bump the patch version, and run
this checklist again. Never rewrite published tags or force-push `main`.
