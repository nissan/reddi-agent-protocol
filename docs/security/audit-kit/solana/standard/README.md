# Solana assurance 1.0.0

During design identify applicable properties by program and build. During review retain all 18 IDs and resolve exclusions with the responsible human. During verification replay the report against the exact candidate. The catalogue describes requirements. It does not test Solana programs.

## Standalone adoption

From a trusted local clone of the playbook, choose a reviewed full commit SHA as PIN and an absolute, new destination as DEST. Only the security directory is needed. No installation into agent instructions is required.

```sh
set -eu
git rev-parse --verify "$PIN^{commit}"
mkdir "$DEST"
git archive "$PIN:playbook/security" > "$DEST/snapshot.tar"
tar -xf "$DEST/snapshot.tar" -C "$DEST"
rm "$DEST/snapshot.tar"
printf '%s\n' "$PIN" > "$DEST/SOURCE"
cd "$DEST"
python3 check.py
python3 -m unittest -v
```

To detect drift from the original clone, supply the expected PIN independently and run the following. Review any differences before running copied code. Never refresh over local edits.

```sh
set -eu
test "$(cat "$DEST/SOURCE")" = "$PIN"
for f in catalogue.json check.py test_check.py README.md; do
  git show "$PIN:playbook/security/$f" | cmp - "$DEST/$f"
done
```

## Report contract

Run `python3 check.py REPORT.json BUILD FULL_COMMIT_SHA` with independently supplied build and revision. Omitting arguments checks only the catalogue. Report fields are build, revision, catalogue_sha256 (digest of catalogue.json bytes), and rows. Use one row per ID with owner, reason, scope (pending, applicable or excluded), review and test. See test_check.py for synthetic fixtures.

Each channel has result unknown, pass or fail. Pass and fail require revision and proof reference. A failure wins over a pass. Verification requires applicable scope and two passes. Exclusions require two unknowns, reason, approval reference and approval_revision matching the candidate. All other valid rows are unverified. Invalid inputs, failures and unresolved rows exit nonzero.

Compare reviews only for identical pins, builds and revisions. Reconcile differences per ID before release. This checker validates declarations only. A reviewer must inspect linked evidence, verify approvals and confirm build identity. Never treat a zero exit alone as release authority.
