# Runbook: suppressing a свързани-лица link (takedown / correction)

A contested, corrected, or legally-challenged link on the свързани-лица surface is removed by adding it to
the version-controlled suppression list. See [ADR-0031](../adr/0031-suppressions-version-controlled-fingerprinted.md)
for why this is a git list keyed on an HMAC fingerprint, not a DB row.

## Grounds that require a takedown

Two of these are specific to the Trade Register evidence (#279, ADR-0033) and are easy to miss, because
neither shows up as a bug: the pipeline is working correctly and the claim is still wrong.

- **A court-annulled entry (чл. 29 ЗТРРЮЛНЦ).** A registry entry set aside by a court is void, but the
  deed we cached may still carry it, and the rules that read it are unchanged — so a rules-version bump
  will NOT remove the link. This is an evidence-invalidation ground, and suppression is the mechanism.
- **A match against the wrong person (a namesake).** The register carries no ЕГН, so a three-name match
  inside one entity is strong evidence of identity but not proof. If the named official is not the person
  in the act, the link is a false public claim about them and must come down immediately — do not wait for
  a rules change or a re-crawl.
- The ordinary grounds are unchanged: a contested link under review, a correction the source has since
  published, or a legal challenge.

## What you need

- The exact `link_key`. Self links are `pid|eik`; a close-relative link is `pid|eik|family`. Get it from the
  work DB: `SELECT link_key FROM interest_links WHERE person_id=? AND eik=?;` (or from the incident report).
- The `SUPPRESSION_SALT` value (the CI secret). Required to compute the fingerprint. Never commit it.

## Standard takedown (applies on the next ship)

1. Compute the fingerprint (same function the loader uses):

   ```sh
   node -e "import('./scripts/cacbg/suppressions.mjs').then(m => \
     console.log(m.fingerprint(process.argv[1], process.env.SUPPRESSION_SALT)))" '<link_key>'
   ```

2. Append one line to `scripts/cacbg/link-suppressions.jsonl`:

   ```json
   {"fp":"<hex>","key_version":"1","reason":"contested — <ticket/signal ref>","signal_ref":"<url or id>","suppressed_at":"2026-07-29"}
   ```

   `fp` and `key_version` are the fields the loader reads (`key_version` must equal the current
   `SUPPRESSION_KEY_VERSION`, default `1`); the rest are the human audit trail. Do **not** put the raw
   `link_key`, the person's name, or the ЕИК in this file — the fingerprint is the whole point.

3. Open a PR. On merge, the next data-ship rebuilds with the link marked `status='suppressed'`, so it drops
   off every surface (leaderboard, official, company, per-link contracts, search, and the family aggregate).

## Urgent takedown (cannot wait for a ship)

For a live-exposure incident, suppress directly on the served D1 first, then file the git entry so the state
survives the next rebuild:

```sh
# 1. immediate stopgap on the served D1 (prod or the affected env)
wrangler d1 execute <DB> --remote \
  --command "UPDATE interest_links SET status='suppressed' WHERE link_key='<link_key>';"

# 2. what is computed from published links and stored apart: the sum in search, the relative's name, the tie
#    between two companies
wrangler d1 execute <DB> --remote --command "
  UPDATE search_index SET amount = NULL WHERE kind = 'official' AND amount IS NOT NULL
    AND ref IN (SELECT person_id FROM interest_links WHERE status = 'suppressed');
  UPDATE search_index SET kind = 'person', ident = '' WHERE kind = 'official'
    AND ref IN (SELECT person_id FROM interest_links WHERE status = 'suppressed')
    AND ref NOT IN (SELECT person_id FROM interest_links
      WHERE status = 'published' AND interest_class IN ('private_ownership', 'family_ownership'));
  DELETE FROM person_relatives WHERE NOT EXISTS (
    SELECT 1 FROM interest_links l WHERE l.person_id = person_relatives.person_id AND l.eik = person_relatives.eik
      AND l.interest_class = 'family_ownership' AND l.status = 'published');
  UPDATE company_links SET occurrences = (
    SELECT COUNT(DISTINCT x.person_id) FROM interest_links x JOIN interest_link_evidence ex ON ex.link_key = x.link_key
    JOIN interest_links y ON y.person_id = x.person_id JOIN interest_link_evidence ey ON ey.link_key = y.link_key
    WHERE x.bidder_id = a_bidder_id AND y.bidder_id = b_bidder_id AND x.status = 'published' AND y.status = 'published'
      AND x.interest_class IN ('private_ownership', 'family_ownership') AND ex.evidence_kind IN ('document', 'confirmed')
      AND y.interest_class IN ('private_ownership', 'family_ownership') AND ey.evidence_kind IN ('document', 'confirmed')) WHERE kind = 'declared_stake';
  DELETE FROM company_links WHERE kind = 'declared_stake' AND occurrences = 0;"

# 3. proof: all three must be 0
wrangler d1 execute <DB> --remote --command "
  SELECT
    (SELECT COUNT(*) FROM search_index WHERE kind = 'official'
      AND ref IN (SELECT person_id FROM interest_links WHERE status = 'suppressed')
      AND (amount IS NOT NULL OR ref NOT IN (SELECT person_id FROM interest_links
        WHERE status = 'published' AND interest_class IN ('private_ownership', 'family_ownership')))) AS sums,
    (SELECT COUNT(*) FROM person_relatives WHERE NOT EXISTS (
      SELECT 1 FROM interest_links l WHERE l.person_id = person_relatives.person_id AND l.eik = person_relatives.eik
        AND l.interest_class = 'family_ownership' AND l.status = 'published')) AS relatives,
    (SELECT COUNT(*) FROM company_links WHERE kind = 'declared_stake' AND (occurrences = 0 OR occurrences <> (
      SELECT COUNT(DISTINCT x.person_id) FROM interest_links x JOIN interest_link_evidence ex ON ex.link_key = x.link_key
      JOIN interest_links y ON y.person_id = x.person_id JOIN interest_link_evidence ey ON ey.link_key = y.link_key
      WHERE x.bidder_id = a_bidder_id AND y.bidder_id = b_bidder_id AND x.status = 'published' AND y.status = 'published'
        AND x.interest_class IN ('private_ownership', 'family_ownership') AND ex.evidence_kind IN ('document', 'confirmed')
        AND y.interest_class IN ('private_ownership', 'family_ownership') AND ey.evidence_kind IN ('document', 'confirmed')))) AS ties"
```

All three are needed. After the first alone, the sum of the withdrawn link stays in search, and for a family link both
profiles still name the relative and the official. Commands 2 and 3 take no key, cover every suppressed link in that
database and can be repeated: after an interruption run both again. A person with other published links also shows no
sum in search until the next declarations run computes it again. If command 2 or 3 fails or a number is not 0, the
takedown is not complete.

Then do the Standard takedown steps above **in the same shift** — or, when the input itself was wrong, the
correction below: a suppression entry for a link that is no longer built stops the load. The direct UPDATE is
undone by the next ship (which rebuilds the table); only the git list makes it permanent.

## Correcting a wrong INPUT (a different list — read this before reaching for a suppression)

Suppression keeps a *built* link out of the public surface. It is the wrong tool when the link should never
have been built at all — a misparsed declaration row, a stake attributed to the wrong filing, an entity
that was never declared. There you fix the input, and the link stops existing.

That removal does not stop the run: the audit reports what left the surface and continues. The second
list only records the ground of the removal in that report, so the link reads as a correction and not
as something the source stopped supporting.

1. Compute the fingerprint exactly as above (same salt, same function, same `key_version`).
2. Append one line to `scripts/cacbg/link-corrections.jsonl`:

   ```json
   {"fp":"<hex>","key_version":"1","reason":"the declaration row was misparsed — <ticket ref>","signal_ref":"<url or id>","corrected_at":"2026-08-11"}
   ```

3. Land it **in the same PR as the input fix**. The loader flags that key in the pre-wipe snapshot and the
   audit reads it as a declared removal — printed, never silent, and attributed to this ground rather than
   flattened into "removed".

**An acknowledgement is one-shot. Delete the line in the next change.** Once the corrected link stops being
published it also stops appearing in the prior set, so the entry no longer does anything.

## Fail-closed behaviour

`load.mjs` aborts the build (non-zero exit) on any of three conditions — each would otherwise silently
re-expose a taken-down link:

1. **No salt.** The list is non-empty but `SUPPRESSION_SALT` is unset (`SUPPRESSION_SALT is unset`).
2. **Unmatched entry.** A fingerprint matches **no** built link (`matched NO built link`) — e.g. the
   official's institution changed (so the `link_key` changed), the ЕИК was reformatted, or the salt is
   wrong. Every listed entry must correspond to exactly one live link; a stale one must be fixed or removed.
3. **Rotated key.** An entry's `key_version` ≠ the current `SUPPRESSION_KEY_VERSION` (`key_version`) — it was
   fingerprinted under a different salt and cannot match, so it is refused rather than silently ignored.

If a ship fails on any of these, fix the cause; do **not** empty the list or drop the entry to get past it.

## Rotating the salt

A rotated salt invalidates every existing fingerprint, so it is a coordinated change guarded by
`key_version`: re-derive `fp` for each entry from its original `link_key` under the new salt (you need the
plaintext keys, kept out-of-band, e.g. in the incident tickets), **bump every entry's `key_version`** to the
new value, replace the file in one commit, and update **both** settings of the GitHub Environment — but
note they are different kinds: `SUPPRESSION_SALT` is an Environment **secret**, while
`SUPPRESSION_KEY_VERSION` is an Environment **variable** (`${{ vars.SUPPRESSION_KEY_VERSION || '1' }}` in
`deploy.yml`). The version is not sensitive — it is a counter — and looking for it under Secrets is a
dead end during an incident. Both reach the declarations container as etl Worker secrets on the next
deploy of that environment, so the rotation takes effect only after that deploy.
Because the loader refuses any entry on a non-current `key_version`, a half-finished rotation fails the
build loudly instead of silently un-suppressing.

## Verifying a takedown actually worked

A takedown that silently failed looks exactly like one that succeeded: the entry sits in the list, the
build is green, and the link is still public. The list is applied at LOAD time, so nothing changes on the
served surface until the next data run ships — check the surface, not the commit.

1. **The loader saw it.** The run refuses an entry matching no built link (the B3 unused-entry rail), so a
   green run already proves the fingerprint matched something. A run that fails with „suppression matched
   NO link" means the `link_key` was wrong — a family link needs its `|family` suffix.
2. **The row is gone from the served D1**, which is the only copy a reader can reach:
   ```
   wrangler d1 execute "$SIGMA_D1_NAME" --remote \
     --command "SELECT status FROM interest_links WHERE link_key = '<key>'"
   ```
   Expect `suppressed`, or no row at all. Anything else means the ship did not carry the decision.
3. **The public responses reflect the withdrawal.** Verify the link resource and the person page,
   including full `.data` responses, search and suggestions, and any company, authority or network
   view that showed the link. Check the affected query variants and public hosts. A previously
   cached positive can still be served within its route's `s-maxage` (up to an hour on person and link
   routes). On a miss these routes read the primary. An expired entry cannot stand in for a 5xx or
   429. To withdraw fresh copies, deploy a fresh web build against the verified corrected slot.
   A link-only correction outside the procurement CSV exports uses this web-only path. If the
   correction also changes procurement CSV data, prepare and verify the affected exports.
   [CSV procedure](release-rollback.md#csv-при-оттегляне)

   Confirm the rollout on every host that serves the data before treating the withdrawal as
   effective there. A render already running under the same tag can finish a write after Purge
   Everything. A first request can be `MISS` for a cacheable response or `BYPASS`
   for a 404, 410, redirect or `no-store` answer. Repeat the checks after the first request. Use
   the [targeted web deploy](release-rollback.md#целеви-web-deploy) for the fresh build and the
   [rollback procedure for withdrawals](release-rollback.md#връщане-след-оттегляне) if the
   release must be reverted. See [deployment cache behavior](../deploy.md#уговорка-остаряла-страница-и-изчистване-на-кеша).
4. **It stays gone.** Re-run the next scheduled load and repeat step 2: the list is what makes a takedown
   survive a rebuild, and this is the only step that proves the survival rather than assuming it.
