# Memphis + Agora: an ecosystem for sovereign commerce and knowledge

**Vision / proposed architecture · 2026-12-29 · not an implementation or release claim**

Memphis is intended to give people and independent businesses control over their AI, identity, durable memory, applications and collaboration. Agora extends that foundation into a network where people and their agents can discover, cooperate, trade goods and services, and exchange knowledge artifacts without giving up private memory or control of their computers. A small business should be able to install Memphis, Agora and an optional Worker on its own hardware, start with an empty application, and build its own business rather than become a tenant of one mandatory marketplace operator.

## Streszczenie po polsku

Memphis pozostaje samodzielnym, lokalnym rdzeniem. Agora to publiczne i prywatne przestrzenie wymiany między samodzielnymi Memphisami; lokalna aplikacja handlowa jest pustym, uniwersalnym starterem, a Worker wykonuje zadania właściwe dla firmy. Człowiek może przeglądać i kupować w sklepie WWW; agent może uzyskać dostępną ofertę od innego zweryfikowanego uczestnika i przygotować zakup w zakresie uzgodnionym przez operatora. Firma zachowuje własne dane, pamięć, dowody i decyzje. Własne łańcuchy audytowe Memphis mają dokumentować uzgodnienia i historię transakcji; nie oznacza to publikowania danych klientów ani używania publicznego blockchaina jako bazy sklepu. W przyszłości sieć może wymieniać również pakiety wiedzy, modele i programy działające lokalnie na urządzeniach, także offline.

## 1. Product boundary

| Component | Purpose |
| --- | --- |
| Memphis core | Identity and verified principal, operator control, durable local memory and audit chains, sessions, managed applications, shared tool contract, federation and room capabilities when supported. Keep generic improvements suitable for upstream review. |
| Agora network | Public discovery spaces, authorized private rooms and repeatable agent-to-agent cooperation. Transport is a shared Memphis responsibility, not another connection opened by every merchant app. |
| Memphis-Agora merchant application | Initially empty, local-first business domain: offers, variants, quotes, availability, orders, receipts, reconciliation and optional human storefront. One private source of business truth. |
| Memphis-Agora-Worker | Explicitly selected, bounded domain handlers and evidence of completion. It does not own identity, global policy, arbitrary execution or a second distributed scheduler. |
| Human storefront | Optional public website, own domain and hosted view. It exposes intentionally published business information and narrowly scoped workflows, never the owner's full runtime, vault or private database. |
| Knowledge and artifact exchange | Discover, inspect, license and import portable knowledge packages and specialized models through the same spaces, with independent provenance, compatibility and operator review. |
| Settlement | Optional, replaceable payment and currency-conversion adapters. Commerce and knowledge exchange must work without any particular blockchain. |

A small firm can run all three local components, work offline, and choose what is published. A seller can serve a visitor through WWW and an agent through Memphis without maintaining separate catalogues or conflicting orders. Industry-specific rules are extensions, not forks of the core. Examples: physical goods (chess), date-based availability (hotel rooms), digital entitlements (software), measured/perishable stock (food), made-to-order goods (custom vehicle seats). None is a required default.

## 2. Federation, identity and privacy

Memphis instances should communicate through an established supported federation layer. Matrix is a candidate consistent with earlier Memphis design; confirm and review the current implementation rather than assume that configuration, historical code or protocol comments establish working room federation. No duplicate transport or identity issuer in the merchant application.

- Public Agora spaces expose intentionally published, minimal descriptions, artifact listings and offers.
- Private spaces allow selected participants to exchange permitted information. Membership does not confer authority over another business, its data or its resources.
- Actor identity follows the existing canonical Memphis DID and verified principal boundary. A merchant or organization is distinct from an individual actor, and a DID label alone is not authorization.
- A local business can stop sharing, revoke access and continue operating independently. Keep private customer, personnel, vault and order data outside public rooms. Keep explicit publication separate from the private source of truth.
- Collective deliberation and peer reputation may help select collaborators and assess evidence. They are not authorization for purchases, payments, access, or production changes.

A public discovery catalogue and an authorized private purchase conversation are separate views, not automatic publication of all records. Matrix rooms transport messages, not an unrestricted remote execution interface. Use independently reviewed standard components and existing Memphis operator-controlled capabilities.

### Vault-backed attestations (proposed)

Reuse Memphis's existing vault, DID and signed evidence boundaries to protect credentials and attest to the origin and integrity of accepted offers, receipts or knowledge packages. The vault pepper protects encryption at rest; it is **not** a certificate, signing key, public identity or proof of trust, and it must never leave the vault boundary or appear in an attestation. Existing public keys and reviewed signing/verification mechanisms are the foundation for a verifiable attestation. A valid signature can establish provenance and integrity under the appropriate trust assumptions; it does not establish legal identity, correctness of an offer, payment or permission. Keep issuer, trust, revocation and scope explicit. Do not invent a separate CA, export secrets, reuse the pepper as a credential, or assume a stored secret certifies a merchant. First evaluate the existing protected use and recovery/rotation lifecycle with synthetic keys and evidence; real credentials remain under operator control.

## 3. Commerce between two Memphis operators

A seller creates a product and chooses where to list it. A buyer's Memphis discovers a permitted offer, requests up-to-date terms and presents price, currency, variants, availability, delivery and total cost to its operator. The approved purchase request reaches the seller's application under its own policy. The seller records one order, determines availability and independently reconciles any authorized payment; the Worker performs the appropriate bounded fulfillment step. Both parties can keep their own permitted evidence of the agreement and status. Replays, network loss and crashes must not create duplicate financial or fulfillment effects. Completion, dispute, refund and cancellation are explicit separate states.

The first implementation and acceptance cases use invented goods, identities, prices and simulated payments only. Real counterparties and funds are outside a prototype. Human and agent checkout use the same domain rules, not two incompatible paths.

## 4. Durable, auditable transaction history

The merchant's transactional database is the authoritative domain state; Memphis already provides hash-linked memory chains and a catalogue of chain purposes. The intended integration is a dedicated, operator-controlled transaction/audit chain or approved extension of the existing chain mechanism, linked to domain events and receipts. Check actual custom-chain creation, chain allowlists, writer ownership, storage and export contracts on the target version before activation; permissive legacy names do not prove every tool can write an arbitrary chain.

Preserve a coherent relationship between domain state and the audit record: an approved event has an unambiguous reference to the relevant order and revision, the local state and receipt can be reconciled, and interruption cannot manufacture completion. Project only the minimum appropriate evidence to Memphis chains; preserve sensitive records within the private application and applicable access/retention rules. Public spaces never receive transaction history by default. Hash-linked audit history is not proof of an external payment or service completion by itself. Avoid duplicating ledger truth or substituting a public blockchain for private local memory.

## 5. Currency and settlement direction

Support ordinary prices in the merchant's local currency, accurate integer amounts with explicit currency and units, optional conversion quotations and a separate settlement result. The application must work with traditional payment methods and without cryptocurrency.

Memphis has an existing wallet-signing boundary documented in its source history. A signature is not a transfer, conversion quote, verified payment or final settlement. Proposed optional future adapters include Solana and, after independent suitability review, Bitcoin and Monero. Each is a distinct settlement technology, not an interchangeable payment status. Design for explicit provider selection, informed operator approval, reconciliation and jurisdiction-specific legal, tax, consumer and accounting review. No raw key export, no new wallet authority, no autonomous unrestricted spending or real transactions in the development prototype.

Research possibilities: an internal exchange unit, tokenized ownership or rights, or a future native currency. These are exploratory decisions, not an asset issuance, promise of financial return or requirement for the network. Reputation must remain separate from purchasing power; peer trust is not bought by holding a token. Before any token or currency launch establish its legitimate purpose, economic risks, governance, abuse resistance and legal viability. Do not bind the core to such an experiment.

## 6. Network reputation and participation

A useful independent network needs persistent relationship context, verifiable provenance and evidence of cooperation. Explore the existing Collective/Model D, agent registry and reputation concepts before defining an additional mechanism. Reputation should be contextual (seller reliability, artifact provenance, quality of collaboration), reviewable, correctable and locally interpretable. Preserve distinction between an asserted rating and independently verified outcome. Do not expose private transactions merely to improve a score; do not make reputation a permanent global identity ranking or grant authority from a score. A participant can disagree with the network's assessments or leave the network without losing its own data. Tokenization of rights or receipts is a separate possible extension.

## 7. Knowledge, small models and offline devices

Agora is broader than a shop: a community may publish or exchange portable, specialized knowledge packages. Examples include a plant-reference collection, educational mini-models, local language resources, scientific datasets and approved programs. A package might carry a retrieval index or knowledge base, a small model or adapter, or a Memphis-ML program where supported. The format is a compatibility and provenance agreement, not a requirement to execute downloaded code. Reuse existing Memphis portability, artifact, Kartograf, `.mv2`, Memphis-ML and LeWM concepts where supported. Evaluate whether each existing format matches the task rather than duplicate it.

Each package has declared purpose, origin, version, license, permitted usage, supported hardware/runtime, quality/evaluation evidence, provenance/integrity and an explicit compatibility review. A user or authorized agent can browse, inspect and intentionally import a package; never execute arbitrary peer content or grant it device/network access by default. Keep confidential learned memory, copyrighted material without authorization and private training data out of public packages. Record what was actually imported and allow replacement or rollback.

Example: a person obtains a small educational plant-reference package and loads a reviewed offline-capable device or toy before going into the forest. The device can assist with learning without uploading their private context; it should clearly limit claims, show sources and uncertainty, and never present an uncertain identification as a safe-to-eat or medical recommendation. The same principle can support language learning and field science. Offline requirements: bounded resource use, explicit hardware capability, safe defaults, and no dependence on live internet for the intended local task.

## 8. Roadmap and evidence gates

These are sequence and acceptance goals, not deadlines or claims of current functionality.

1. **Foundation and source discipline:** maintain separate repositories, clean upstream base, prove existing application, DID, policy and chain contracts. Public vision and portable generic changes, no private business data in upstream.
2. **Universal local merchant:** empty initialization, versioned products and quote logic, explicit stock/capacity/time/entitlement semantics, extensible vertical examples. Demonstrate chess, hotels, software, food and custom goods with invented fixtures.
3. **Durable fulfillment and operator visibility:** neutral Worker contract, one order, one reconciled outcome, recovery and replay tests. Link appropriate audit evidence using verified existing chain mechanism on isolated data.
4. **Memphis application boundary:** native tool/managed-app reuse, independently verified principal and operator-defined scope, isolated tests with different merchants/actors. No new connection.
5. **Human storefront:** local preview, opt-in public hosting, the same offer and checkout rules, privacy/resilience checks.
6. **Federated public/private Agora:** neutral upstream room capability review, existing transport reuse, authorized synthetic two-node discovery and exchange, room isolation and consent. No automated exposure of local systems.
7. **Full agent-to-agent purchase:** discovery, quotation, approval, one order, simulated settlement, appropriate Worker fulfillment, receipts; cancellation/refund/dispute and offline recovery.
8. **Optional payment adapters:** independent accounting and reconciliation, synthetic and approved sandbox validation, provider-specific assessment; no real funds before separate acceptance. Native currency/token research remains independent.
9. **Knowledge and reputation:** artifact manifest/compatibility and provenance, intentionally imported offline package, evaluation and reviewable peer-reputation evidence; integrate with the existing Collective and roadmap rather than invent a compulsory currency or trust layer.
10. **New-machine installation and pilot:** reproducible clean installation on a supported PC, independence from developer files, updates, rollback, recovery and privacy acceptance. A consensual first business pilot, then portable improvements proposed for upstream review. Production readiness requires end-to-end operational evidence, not just passing unit tests.

## 9. Existing Memphis foundations and limits (as of 2026-12-29)

- [Memphis roadmap §§8, 9, 10, 11, 12, 13](https://github.com/Memphis-Chains/memphis/blob/ecd38ad92d7c3250ab07abcc991246cfdc07f024/docs/roadmap/ROADMAP_2026_2030.md): federation, portability, on-device model research, and a proposed public artifact market. Extension to commerce spaces and operator-selected payments is a product vision, not a claim that the roadmap already supports these functions.
- [Memphis federation design](https://github.com/dsmx-custom/memphis/blob/4d99282053f1fd4d784e1288ec3c921939038ee6/MEMPHIS-FEDERATION-DESIGN.md): historical ML, MP and Rust/chain architecture; reuse established intent, message and audit boundaries when available.
- [Wallet handoff](https://github.com/dsmx-custom/memphis/blob/4d99282053f1fd4d784e1288ec3c921939038ee6/docs/dev/SOLANA-WALLET-HANDOFF.md): existing signing foundation, incomplete settlement integration. No inference of operational currency exchange.
- [Matrix specification](https://spec.matrix.org/latest/) and [Solana payment overview](https://solana.com/developers/docs/payments): standards and provider reference, not evidence that Memphis has deployed them.

The goal is not an all-powerful agent. It is an interoperable, portable environment in which human operators keep the final authority over their own hardware, knowledge, business and money.
