# Trademark check: "Meridian SQL"

A preliminary web search on 14 December 2026, **not** a legal clearance. "Meridian" is a crowded mark
in software (classes 9 and 42). Existing uses close to this product:

- **OCLC MERIDIAN.** A live US mark in class 42 for library database software.
  [Justia](https://trademarks.justia.com/975/08/oclc-97508602.html)
- **Meridian Cooperative, Inc.** Several MERIDIAN filings for enterprise software that stores,
  manages, retrieves and analyses data.
  [Justia](https://trademark.justia.com/owners/meridian-cooperative-inc-4998386)
- **Unbound Concepts, Inc.** A MERIDIAN filing for API software.
  [Justia](https://trademarks.justia.com/owners/unbound-concepts-inc-2542897)
- **cPanel "Meridian".** A hosting control panel that creates and manages MySQL, MariaDB and
  PostgreSQL databases, which overlaps directly with this product's market.
  [cPanel docs](https://docs.cpanel.net/cpanel/meridian/databases/)
- **Accruent (BlueCielo) Meridian Enterprise.** Document management running on SQL Server and Oracle.
  [Docs](https://documentation.bluecieloecm.com/BCWebHelp/en/meridian/2021/ag/Content/Meridian%20AG/Integrating%20InnoCielo%20with.htm)
- Other MERIDIAN marks by different owners: [Justia search results](https://trademarks.justia.com/985/40/meridian-98540931.html).

The search found no product called "Meridian SQL".

**Assessment:** there is a real risk of a conflict, especially with cPanel's database-management
"Meridian" and OCLC's class 42 mark. Before spending on branding:

1. Have a trademark attorney run a full clearance in the US, the EU (EUIPO) and the UK in classes 9
   and 42.
2. Keep a fallback name ready.

The product name appears in these places:

- `productName` and `appId` in `apps/desktop/electron-builder.config.cjs`
- `app.setName` in `apps/desktop/src/main/index.ts`
- the user-facing strings
