# Mira model and data provenance (DRAFT: facts and open items)

## Agent Instinct

| Item             | Known                                                                                                                         | Unknown (owner to supply)                                                                                                                                                                |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Base model       | `Qwen/Qwen3-8B` per `packages/inference/src/models/instinct/profile.ts`                                                       | Exact revision; applicable license text and any use restrictions (Qwen3 is believed to be Apache-2.0: verify against the model card for the exact revision)                              |
| Fine-tune        | Unsloth, per the same file; weights published at `Hoodx/mira-agent-instinct`; GGUF by `mradermacher/mira-agent-instinct-GGUF` | Training run records; whether the GGUF re-publisher is authorised and under what terms                                                                                                   |
| Training data    | Export code exists (`learning/training-export.ts`)                                                                            | Source of every dataset, license, whether commercial use and redistribution are allowed, whether any data came from third-party model outputs with usage restrictions, any personal data |
| Training scripts | Separate repo `slab1/mira-training-scripts`                                                                                   | Ownership audit (see register)                                                                                                                                                           |

Policy until resolved: no Agent Instinct weights, datasets or training pipeline in any community release;
`training_approved` stays false; no publishing under new terms without the owner's written approval.

## Required before any model or data release

1. License of base model and each dataset recorded with source URL and retrieval date.
2. Check that dataset terms allow the intended use (commercial, redistribution, model training).
3. Separate model card with license, limits and intended use.
4. Owner approval recorded.
