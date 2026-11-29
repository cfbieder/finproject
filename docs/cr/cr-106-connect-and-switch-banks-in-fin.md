# CR106 — Connect a bank, and switch its provider, without leaving fin — DRAFT

**Status:** DRAFT 2026-11-29 — not yet reviewed (pass 1 `cr-technical-reviewer`, pass 2 `cr-signoff-pm`).
Roadmap: [§1.1](../current/project-roadmap.md#11-open--in-progress).
**Track:** v3 · **Migrations:** none expected (§5) · **Repos:** fin + bank-feed (a pass-through each).
**Depends on:** [CR060](cr-060-feed-connection-health.md) (the link mint and the *Connect a new bank* /
*Re-authorise* buttons), [CR091](cr-091-reconnect-that-works.md) (the mint that survives fintable's
rate limit), [CR059](cr-059-fintable-api-ingestion.md) §25.3 (a re-consent can mint new account ids).

## 1. Why

On 2026-11-22 the owner moved PKO from GoCardless to Enable Banking. Fin's part of the work was
done with hand-written SQL on dev and then prod:

1. Choose the provider. That happened on fintable's coverage page: fin's *Connect a new bank*
   opens a generic search, so it cannot show which connectors a bank has.
2. Open the minted link, log in, and come back to fin by hand.
3. For each of six accounts, **re-point** the existing `account_source_mappings` row to the new
   `acc_…` id. A second mapping per fin account is not an option: `reconcileToFeed` reads an
   account's bank-feed mapping without an `ignored` filter and takes `rows[0]`.
4. Add the old id back as an **ignore-only** row.
5. Set `promote_from_date` to the day after the old id's last promoted row. This is the **only**
   guard on the overlap: Enable Banking words descriptions differently, so the content guard
   matched none of the 209 overlapping rows.
6. A week later, check by hand for an Enable Banking row dated below a cutoff with no twin from the
   old provider. Such a row would be held back with no warning. (Done 2026-11-29: none.)

Steps 3–5 are the risky ones. A wrong cutoff either double-counts or silently drops real rows,
and a balance check can miss both: the 2026-07-14 Black Card mapping promoted 31 duplicates, $8.4K
gross but only +$267 net ([roadmap: promote cutoff UI](../current/project-roadmap.md#promote-cutoff-ui)). The UI cannot do any of the three: `PUT /account-mappings/:externalId`
maps or ignores one id at a time, has no cutoff field, and mapping the new id to the same account
would create the ambiguous second mapping.

This will recur. PKO's GoCardless consent lasted under six months; every provider move, and some
re-consents (Revolut, CR059 §25.3), mint new account ids.

## 2. What fintable now offers (read 2026-11-29, live spec `GET /api/v2/openapi.json`, v2.3.0)

fintable's public docs site returns 403 to automated reads, so this was read from the spec the
API serves, with bank-feed's read token.

| Capability | Endpoint / field | Scope | Used today? |
|---|---|---|---|
| Search banks, see every connector per bank | `GET /institutions?q=&country=&provider=&supported=` → domain groups, each with `connections[]` (`slug`, `provider.display_name`, `supported`, `is_defunct`, `requires_mobile_app`) | read | no |
| Mint a new-bank link, bank pre-selected | `POST /connections/link` `{institution: <slug>}` | read | yes, never with a slug |
| Return the browser to fin after the bank step | `redirect_url` on both mint forms. On success fintable appends `connection_id` and `status=connected`, once, within two hours; on failure, a button back with `status=error`. The host must be listed in the token's **Return hosts** (Dashboard → API). | read | no |
| Re-authorise | `POST /connections/{id}/link` `{redirect_url}` | read | yes |
| Rename, enable/disable an account, reverse signs | `PATCH /accounts/{id}` | **write** | no, and stays out (§4) |
| Delete a connection | `DELETE /connections/{id}`: *"Disconnect the bank and purge its data"* | **write** | no, and stays out |
| Trigger a sync | `POST /sync/{connection_id}` | **write** | no |

The bank login itself always happens on fintable's page: banks require a real browser. Nothing
in this CR changes that.

⚠️ **`supported` cannot be trusted to mean "works".** On 2026-11-29, a day after the GoCardless
PKO connection failed with *"Bank access has expired"*, `/institutions` still lists GoCardless PKO
as the **default** connector, `supported: true`, `is_defunct: false`. That failure message is
the usual consent-expiry wording. Whether GoCardless's PKO connector was retired (the owner's
reading of the coverage page on 11-22) or only this consent expired is **unverified**. Either
way, the picker must show every connector with its provider name and let the owner choose. It
must not auto-pick the default.

## 3. Scope

### P1 — Connect: pick the bank and provider in fin, come back to fin

- **bank-feed:** `GET /v1/institutions?q=&country=` passes through to fintable's `/institutions`
  (read token, short cache). The mint routes forward `redirect_url`.
- **fin server:** `GET /api/v2/bank-feed/institutions` passes through. `mintLink` sends
  `redirect_url = https://fin.tail413695.ts.net/bank-feed-diagnostic?connected=1`. fintable
  appends `connection_id` and `status`.
- **fin UI (Bank Feed Setup):** *Connect a new bank* opens a search. Each result lists **every**
  connector, with provider, `supported`, `is_defunct` and *needs mobile app*. Picking one mints
  the link with that slug. *Re-authorise* sends the same `redirect_url`.
- **On return** (`?connection_id=…&status=connected`): trigger the fin import (`POST
  /ingest-bank-feed/refresh`, as the page's *Import* button does), then scroll to and highlight
  that connection's accounts in the unmapped list. With `status=error`, say the bank step failed
  and that fintable keeps the retry. ⚠️ fintable's own note: a person who leaves the bank step
  never comes back, so `GET /connections` stays the source of truth. The return is a convenience,
  never a completion signal.
- **Owner, once:** add `fin.tail413695.ts.net` to the token's Return hosts in fintable's dashboard.

### P2 — Map with a stated cutoff; switch provider as one action

**P2a — a cutoff on every mapping.** This absorbs the open roadmap item
[*Make the bank-feed promote cutoff an explicit choice at mapping time*](../current/project-roadmap.md#promote-cutoff-ui).
Mapping a feed account asks for `promote_from_date`, showing what each choice would promote:
staged rows on or after it, and how many already have a ledger row on (account, date, amount).
Today `setBankFeedMapping` pins a cutoff silently and the UI cannot change it.

**P2b — "this feed account replaces that one".** The 11-22 procedure as one action, with a preview:

- On an unmapped feed account, **Replaces…** offers the mapped accounts with the same IBAN last-4
  and currency first (the 11-22 matching rule), then all mapped accounts.
- **Preview**, computed and not written:
  - the proposed cutoff: the day after the old id's last *promoted* row;
  - new-id rows on or after the cutoff that would promote;
  - new-id rows below the cutoff (held back), and how many of them have **no** old-id twin on
    (date, amount). Those rows are the ones that would be silently lost, so they are listed
    individually;
  - the balance difference between the two feeds, if both report one.
- **Apply**, in one transaction: `UPDATE` the existing mapping row's `external_name` to the new id
  (the row id is kept, so there is still exactly one mapping per fin account), set
  `promote_from_date`, and insert the old id as ignore-only. The owner can edit the cutoff before
  applying.
- **Standing warning** in place of the 6th step: Bank Feed Setup flags any new-id row below a
  cutoff with no old-id twin. This replaces the calendar re-check.

Out of P2: the `ingestPs.js` side effect noted on 11-22 (moving the cutoff also moves the
PocketSmith boundary). It is inert while PocketSmith stays retired; the preview states it.

## 4. Not in scope

- **A write-scope token.** Disabling accounts, renaming, deleting connections and triggering syncs
  all need `write`. Delete erases data at fintable, and CR060 kept every such call out of fin on
  purpose. The owner keeps doing those in fintable's dashboard. Revisit only if one of them becomes
  recurring work.
- **Completing a connection without fintable's page.** Not possible: banks require a real browser.
- Embedding fintable's page in fin (iframe). Bank login pages commonly refuse framing, and the
  redirect gives the same round trip. Unverified for fintable specifically, and not needed.

## 5. Design notes and risks

- **No migration.** P2a and P2b write only existing columns of `account_source_mappings`.
- **A tailnet-only return host.** fintable only redirects the owner's browser, so the browser must
  be on the tailnet, which it is whenever fin is usable. Whether fintable's dashboard accepts a
  `*.ts.net` host as a Return host is **unverified**: check it first (P1's first step). If it is
  refused, P1 ships without the redirect and the owner returns by hand, as today.
- **The cutoff rule's blind spot** is the reason the preview lists below-cutoff rows without a
  twin. (date, amount) twins can also pair two distinct real rows (the 11-18 −50 and 11-25 −800
  pairs on 2026-11-29 were genuine), so the preview shows counts and rows and lets the owner
  decide. It does not dedupe.
- **The bank-feed insert guard** exempts new accounts since `c43a795`, so a provider switch no
  longer needs the 11-22 one-off override.
- **Tests:** P2 is the money path. Test fixtures must cover the overlap (old and new ids, both
  delivering the same rows with reworded descriptions), a late row below the cutoff with no twin,
  and a genuine same-day same-amount pair. Each has occurred on prod.

## 6. Questions for the owner

1. P1 and P2 together, or P2 first? P2 removes the hand SQL and the silent cutoff, which is where
   the risk was; P1 is convenience.
2. Should **Replaces…** also cover a re-consent that mints new ids on the *same* provider (the
   Revolut case)? It is the same operation; the matching rule may need to be looser there.

## 7. Done when

- A bank is connected from fin with the provider chosen in fin, and the browser lands back on Bank
  Feed Setup with the new accounts highlighted (or the redirect is documented as unavailable).
- Mapping a new feed account asks for its cutoff, and the roadmap's *promote cutoff UI* item is closed.
- A provider switch for one account is done from the UI with no SQL. Re-running the 11-22 PKO
  switch on a dev copy gives the same mappings, cutoffs and promoted rows (one row: KB card,
  11-21, −96.66).
- The below-cutoff warning is on the page, and the roadmap's calendar re-check is gone.
