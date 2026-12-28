-- What a local database already holds, asked by scripts/setup.mjs before it adds the sample data. A file and not
-- a --command: on Windows wrangler is a .cmd shim, where quotes and brackets in an argument are not safe.
SELECT
  -- Samples from a scripts/seed.sql that had no key prefixes: their addresses answer 404, and next to the
  -- samples of today every one of them would be counted twice.
  EXISTS (SELECT 1 FROM authorities WHERE id IN ('auth-sofia', 'auth-mrrb', 'auth-plovdiv'))
    OR EXISTS (SELECT 1 FROM contracts WHERE id IN ('c-conflict-01', 'c-conflict-02', 'c-conflict-03'))
    AS old_samples,
  -- A corpus loaded with `pnpm run import`: invented contracts do not belong in its sums.
  EXISTS (
    SELECT 1 FROM contracts WHERE id NOT IN (
      'c:c-conflict-01', 'c:c-conflict-02', 'c:c-conflict-03',
      'c-conflict-01', 'c-conflict-02', 'c-conflict-03'
    )
  ) AS other_contracts;
