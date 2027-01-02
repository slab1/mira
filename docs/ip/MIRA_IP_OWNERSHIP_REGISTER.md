# Mira IP ownership register (DRAFT: facts and open items)

Evidence-based: each row says what is verified and what is not. Nothing here establishes rights by itself.

| Asset                                     | Holder (claimed)                                           | Verified                                                                                                                  | Not verified / action                                                                                                                               |
| ----------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mira source (`slab1/Mira`)                | Saheed Balogun, trading as Hoodx (no incorporated company) | Repo owned by personal account `slab1`; owner authored or merged all commits; no external human contributors              | AI-assisted share is large (see MIRA_AI_PROVENANCE_REGISTER.md); contractual or employer claims: owner to confirm none; similarity scan not yet run |
| `mira-training-scripts` repo              | same                                                       | Has its own Apache-2.0 LICENSE; authors include `hoodx`, `mira-agent`, `google-labs-jules[bot]`, `Colab Composer`, Claude | Needs the same provenance audit; the existing license predates the strategy and should not be treated as settled                                    |
| Model weights `Hoodx/mira-agent-instinct` | claimed by owner                                           | Metadata in `packages/inference/src/models/instinct/` shows a Qwen3-8B fine-tune                                          | Base-model license terms, training-data rights, redistribution terms: see MIRA_MODEL_DATA_PROVENANCE.md                                             |
| Training datasets                         | unknown                                                    | not in this repo                                                                                                          | Sources and licenses unknown                                                                                                                        |
| Names "Mira", "Hoodx", logos              | claimed, unregistered                                      | none registered                                                                                                           | Clearance search and registration decision; TRADEMARKS.md draft is in PR #182                                                                       |
| Third-party dependencies                  | their authors                                              | Inventory in THIRD_PARTY_LICENSES.md                                                                                      | Review flagged packages before a release                                                                                                            |

## Owner actions

1. Confirm no employment, client, university or platform contract gives anyone rights in Mira code.
2. Record who wrote what in the AI provenance register (tool terms, review evidence).
3. If Hoodx is incorporated later, sign a written assignment or exclusive license from the owner to the company.
4. Consult a Nigerian IP lawyer before any public license release.
