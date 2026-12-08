# Mira Memory Scope and Sharing Policy

**Status:** implementation policy for the memory-scoping increment. This document supplements—never replaces—the accepted proposal in `MANUS_INSPIRED_MIRA_IMPROVEMENT_DESIGN.md`.

## Policy summary

Memory is private by default. A record is readable only when its persisted scope explicitly matches the requesting principal. Missing scope is not global scope.

| Memory class                             | Default visibility    | Sharing rule                                                                                                                                                                                                                                                                                                           | Global exception                                                                                                                                            |
| ---------------------------------------- | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Strategic goals                          | Owner                 | The creator/owner can read and mutate. An owner may explicitly mark a goal organization-visible; only members of that verified organization can read it, and only its creator can mutate it.                                                                                                                           | Product-wide goals are an internal, explicit system-principal operation; they are never an option on ordinary user or agent write APIs.                     |
| Workspace items                          | Workspace             | Require a trusted persisted session and match owner, verified organization (including null equality), and the exact workspace ID derived from the session's persisted working directory. A different owner is not granted access merely because a path string matches.                                                 | Server-generated governance records may be written with the explicit system principal. They do not appear in user workspace lists, summaries, or mutations. |
| Team memory files                        | Owner-bound workspace | Resolve the file bank from a trusted session owner and exact persisted workspace ID. Sessions of the same owner/workspace share notes. Org membership and matching `cwd` do not by themselves authorize another owner to read the bank; cross-owner workspace sharing requires a verified workspace-membership source. | No process-wide or database-sibling fallback is injected. System/global notes require a separately designated system read path.                             |
| Legacy rows and files without provenance | Quarantined           | Do not list, inject, or mutate until an explicit reviewed reassignment flow establishes provenance. Do not assign them to the first authenticated user or current working directory.                                                                                                                                   | None by default.                                                                                                                                            |

## Trusted scope derivation

HTTP requests derive their owner from the authenticated bearer token. When an HTTP operation supplies a `sessionID`, Mira resolves that ID against the server-owned `sessions` row and verifies that the persisted owner matches the authenticated owner before using its project or workspace context. An immutable session `orgID` is not, by itself, proof of current membership: before exposing org-shared memories, Mira revalidates the owner against the live `org_members` membership and downgrades stale/mismatched membership to orgless.

Tool calls and prompt injection derive scope from the persisted session row, not from tool arguments or request-supplied owner/workspace IDs. Workspace IDs are deterministic hashes of the normalized persisted `cwd`; the path itself is not stored in the item identity. Scope-less or ownerless sessions fail closed.

Workspace membership is not inferred from matching `cwd` across owners. If Mira later supports cross-owner collaboration within a workspace, it must add a verified workspace-membership/authorization source and bind access to it; path equality alone is insufficient.

## Migration and compatibility

Schema upgrades add scope columns with a `quarantined` default. Existing strategic goals and workspace items lack enough provenance to assign them safely, so they remain invisible and immutable through ordinary APIs.

The same rule applies to existing flat memory-bank files: the new loader uses only the exact scoped bank for the session and does not search a global database-adjacent directory, the process working directory, or a server-package fallback. Directory traversal and file opens are anchored to no-follow directory descriptors; reads accept only regular `.md` files from that exact bank. Legacy files are left untouched for manual review/export rather than being silently copied into a user's scope. Descriptor-anchored team-memory I/O currently supports Linux and macOS and fails closed on other platforms until an equivalent safe handle-relative implementation is available.

## Operational exceptions and guardrails

System-visible records must be tagged explicitly with the system principal and cannot be created by ordinary tools or user-facing routes. A normal user's goal or workspace item can never become product-wide by omitting identity fields. List, get, search/context, summaries, and every mutation enforce the same scope boundary at persistence time; inaccessible IDs behave as not found. Prompt rendering frames goal text as untrusted data rather than instructions.

## Regression coverage

Tests should prove private owner isolation, explicit same-organization goal sharing, exact-workspace item isolation, same-owner/workspace team-memory continuity, cross-workspace and missing-identity denial, product/system-only behavior, legacy quarantine, and scoped prompt injection. Repository-wide validation is required after integration, with any known pre-existing failure reported separately.
