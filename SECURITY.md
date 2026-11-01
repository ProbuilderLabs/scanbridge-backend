# Security policy

ScanBridge moves money and handles medical images, so we take reports seriously.

## Reporting a vulnerability

Please do **not** open a public issue. Use GitHub private vulnerability
reporting instead: open the **Security** tab of this repository and choose
**Report a vulnerability**. Include what you found, how to reproduce it, and the
impact you expect.

We aim to acknowledge reports within 3 working days and to agree a fix and
disclosure timeline with you.

## Scope

- Smart contracts in `ProbuilderLabs/scanbridge-contracts`
- The API, agents and indexer in `ProbuilderLabs/scanbridge-backend`
- The web app in `ProbuilderLabs/scanbridge-frontend`

Everything currently runs on Stellar testnet with test funds. Never test against
real patient data.
