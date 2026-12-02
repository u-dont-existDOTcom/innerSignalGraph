# InnerSignal hosted connector draft review through Venice

This backend-only release pins the hosted private-case connector rebuild to
development commit `6cce9bc904526e1a1cbcea6d80444898c4a55b9e` (PR #258),
tree `3c47dedc63c2112da4a2dc0ec7b5266b1d14c5c8`. The predecessor on
`stable` is `4ee14ebd9b927e46fce7f31d5b9250669a39be11`. The previous
hosted backend was built from `c8616dafe0fec3ed9823e63591e0e7ab34cf0cf3`.

The hosted image is built from the pinned backend with the reviewed plugin
overlaid from `stable`, following the 0.2.9 release. The therapy plugin remains
0.2.9, tree `35f159417c0dafcb964c51983f7fa5bc7d7328cf`, with protocol
SHA-256 `11b42b204ae9fa9112d7e5ef2e77a62e0147faf8eb528da7000303d824785b5e`.
The backend package version remains 0.15.2. The release identity is
`connector-venice-draft-review-20261201`.

The deployment enables reply-draft review on the hosted connector using
the Venice transport and the priced `claude-opus-5-5` model. The default
per-connector caps are USD 5 per UTC day and USD 150 per UTC month. The
operator supplies the credential and retention acknowledgment through
private deployment settings. The connector requires the
`case:supervisor_draft` scope both in the OAuth grant and in the case
access list. Each authorized ChatGPT account must reconnect once to receive
the scope. The five review tools are gated by that permission.

Promotion requires the exact development and stable package gates and
review of the proposed release and activation procedure. Activation requires a
retained predecessor image, then readback of the connector's readiness, the
existing protocol and tools, and the five added tools. The operator disables
review and recreates the connector or restores the retained image and previous
connector configuration if verification fails. Stored data is preserved.
Live review and cost verification follow the reconnect and are recorded
separately.
