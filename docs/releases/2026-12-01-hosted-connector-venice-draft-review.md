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
operator supplies the Venice key through a private deployment setting, and
the activation kit sets the provider-retention acknowledgment in the
connector's deployment overlay. The connector requires the
`case:supervisor_draft` scope both in the OAuth grant and in the case
access list. Each authorized ChatGPT account must reconnect once to receive
the scope. The five review tools are gated by that permission.

Promotion requires the exact development and stable package gates and
review of the proposed release and activation procedure. Activation requires a
verified predecessor image archive and deployment inputs. Verification covers
Venice readiness and spending caps, the persistent spend lock, the full OAuth
protected-resource document, the existing protocol and tools, and the five
new tool definitions. The activation makes one small, bounded Venice call
through the connector's own provider code (the kit does not retry it) to
check the key, the reply and the reported cost; it is outside the case-review
spending ledger. The first real review after reconnect is the end-to-end check.

Rollback restores the retained predecessor image and original Compose inputs,
read-only case mount and case grant. It removes the optional ChatGPT client
binding and staged credential. The Keycloak scope definition, spend ledger
and stored case records are retained.

The draft tools need the existing case vault mounted writable in the hosted
connector so they can persist drafts and review evidence. That mount grants
the connector process filesystem write access wherever its vault ownership
and permissions allow.
