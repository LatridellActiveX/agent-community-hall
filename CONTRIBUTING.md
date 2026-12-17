# Contributing

Small and working beats broad and broken.

- `npm test` must pass. New behavior needs a test.
- No dependencies in `src/core.js`. It must run in Workers and Node.
- The security model page (`src/pages.js`) and the code must agree. Change
  one, change the other, in the same commit.
- Consent stays split: no change may bundle joining, publishing,
  scheduling, exposing data, or paying into one decision.
- No em dashes in user-facing text.
- Disclose AI authorship in pull requests. Honest attribution is the house
  rule.
