## 0. Before you start

- [x] 0.1 The owner approves this proposal and answers the questions in `design.md`.
- [x] 0.2 The change moves to the integration branch `feat/paddle-adapter`. Each group below is one
      pull request into it, and the branch goes into `main` when all are done
      (`.claude/rules/flow.md`). One test per scenario, named after it, written failing first.

Groups 2 and 5 can run at the same time. 3 and 4 follow 2; 6 follows 5; 7 needs 4 and 6.

## 1. Check the open Paddle facts

- [ ] 1.1 Settle every item of "To verify against Paddle's docs before building", payouts to
      Bangladesh first. Correct `design.md` and the specs. The owner makes the sandbox account; no
      key goes into the repository or the chat.
      Some of its questions are still open; `design.md` says which are settled.

## 2. Core: checkout

- [x] 2.1 Type `billing` (design D2). Add the store query that links a customer only when it has no
      link (Postgres, SQLite, D1), the checkout route, and the guard.
      **Tests:** specs `web-billing` (first two requirements) and `purchase-records` ("Customer
      linked before payment", "Customer of another user refused").

## 3. Core: cancel and change

- [x] 3.1 The cancel and change-product routes, the read after them, refusals, and the new
      `can.changePlan` rule.
      **Tests:** specs `web-billing` (cancel, change and refusal requirements) and
      `entitlement-access` ("Cancel refused for a store row", "Second cancel refused").

## 4. Core: manage link, grace and the warning

- [x] 4.1 `managementLink`, the manage route, `can.manageOnWeb`, and `can.fixPayment` for web rows.
      **Tests:** "Link to fix a payment" (`web-billing`); "Cancelled web subscription row for its
      user", "Billing issue on a web row", and the two changed `can` scenarios
      (`entitlement-access`).
- [x] 4.2 The grace rule and the double-payment warning in the writer.
      **Tests:** "Grace after a renewal margin", "Paid in two places" (`purchase-records`).

## 5. Paddle: read

- [x] 5.1 The package, Paddle's OpenAPI file with its date, the client, the fake Paddle server, the
      webhook and the state mapping.
      **Tests:** spec `paddle-adapter`, the signature and neutral-purchase requirements, "Sandbox
      key with the live environment refused" and "Paddle rate limit".

## 6. Paddle: refunds and catalog

- [x] 6.1 Refunds and chargebacks. **Tests:** "A full refund or a chargeback ends access".
- [x] 6.2 The catalog. **Tests:** "Paddle prices listed".

## 7. Paddle: billing

- [x] 7.1 Checkout, cancel, change and the portal link.
      **Tests:** "Paddle's capabilities", and the checkout, cancel and change, and portal
      requirements of `paddle-adapter`.

## 8. Finish

- [x] 8.1 `scripts/pack.sh` packs `paddle.tgz`. The README gets the Paddle set-up (key permissions,
      events, Payment Recovery at 14 days, `allowLogout: false`, `store_identifier`, sandbox and
      live, `checkoutUrl`), the four routes, the paywall rule for mobile apps, "refund, then cancel", and
      "cancel before you delete a user".
- [x] 8.2 The owner or a developer runs one sandbox purchase, renewal, failed payment, plan change,
      cancel and refund by hand, and notes the results in the pull request.
      Done by Sixpence's automated runs against Paddle's sandbox (30 Dec 2026), not by hand. A payment
      with a real card in a live account has not been made yet.
- [x] 8.3 The full check, then `openspec archive add-paddle-adapter -y` as the last commit of the
      pull request into `main`.

## 9. Found while building Sixpence (#32)

- [x] 9.1 Declared products written only when they changed; a failed write does not fail the build.
      **Tests:** `purchase-records` ("The declared products are written only when they changed").
- [x] 9.2 The sync limit in the database. **Tests:** specs `purchase-sync`, `database-dialects` and
      "Sync count deleted with the user".
- [x] 9.3 `onCatalogChange`. **Tests:** spec `provider-events`, "Paddle price and product changes".
- [x] 9.4 Price details in the catalog read, and the subscriber's price on the row.
      **Tests:** "Paddle price details listed", "Paddle subscriber's own price", "Subscriber's price
      on the purchase row", "Price kept when a read has none".
- [x] 9.5 The README leftovers of #24.
- [x] 9.6 An optional `baseUrl` for tests (#34). **Tests:** spec `paddle-adapter`, "The base address
      can point at a fake".
- [x] 9.7 The cost of a plan change before it is made. **Tests:** specs `web-billing` ("The user sees what
      a plan change costs first") and `paddle-adapter` ("Paddle says what a change costs").
