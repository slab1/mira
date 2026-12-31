# Roles, tenants and contributors

How access to a Mira deployment works, and how outside people can help improve the code without
being handed the keys.

## 1. Roles

| Role       | Can do                                                                      |
| ---------- | --------------------------------------------------------------------------- |
| `viewer`   | Read only. Every mutating route returns 403.                                |
| `operator` | Run sessions and everyday work in their own scope. Default for any new key. |
| `admin`    | Everything an operator can, plus security-relevant changes (see section 3). |

The master token (`MIRA_API_TOKEN`) resolves to owner `default` with role `admin`. Set
`MIRA_MASTER_TOKEN_ROLE=operator` or `viewer` to lower it. Keep the master token to yourself.

## 2. Giving someone access

Per-user keys via environment:

```bash
MIRA_API_KEYS="key-alice:alice:admin,key-bob:bob:operator,key-carol:carol:viewer"
```

- Format is `key:owner[:role]`. The trailing role is optional and defaults to `operator`.
- Owners are separate tenants: sessions are stamped with the owner and foreign resources return 404.
- Generate keys with `openssl rand -hex 32`. Never commit them or paste them in chat or issues.
- DB-issued keys carry a role too. Revoke a key to cut access.
- With no tokens configured, a dev-mode server is open. Never run that on a public host.

## 3. What needs `admin`

When a credential resolves, these require the admin role:

- `PATCH /config` touching `permission`, `guardrails`, `compliance`, `mcp`, `provider`,
  `subgateways` or `tools`; deleting a provider
- adding, changing or removing MCP servers
- `/community/*` installs, removals, knowledge imports and publishing
- non-read `/canary/*`
- `/shadow/start` and `/shadow/:id/compare` (runs checks inside a patched tree on the host)
- `forget`, `promote` and `remember type=successful` on evolution memory
- evolution approval has its own approver-role gate in `evolution/approval.ts`

### No automatic approval (D8)

Nothing is ever approved automatically. Every evolution proposal, whatever its origin
(system, session or operator) and whatever its risk, waits for an authenticated human
operator who did not author it (`POST /evolution/approve/:id`). High risk can need two
operators (two-person rule). The old low-risk auto-approval and the mock approver are
removed; `MIRA_APPROVAL_AUTO_LOW`, `autoApproveLowRisk` and `allowMockApproval` are ignored
and cannot turn either back on. Each approval event and queue entry carries the proposal's
`origin` for audit. Expect a longer approval queue than before.

Treat admin as "can run code on the host". Give it to as few people as possible.

## 4. Trust ladder

1. **Viewer**: look around, no risk.
2. **Operator**: a tenant doing real work in their own scope.
3. **Org admin**: manages members of one org (`canManageOrg`). Not global admin.
4. **Global admin / maintainer**: the deployment owner and at most one trusted backup.

Promote after a track record, not on request. Demote by removing the role from the key and
restarting, or revoking the DB key.

## 5. Outside contributors (GitHub)

Contributors improve the code; they do not need Mira admin.

- Fork, branch (`feat/`, `fix/`, ...), open a PR. See `CONTRIBUTING.md`.
- A maintainer reviews and merges. `.github/CODEOWNERS` routes auth, policy, sandbox, evolution
  and config code to the maintainer.
- Required status checks and review on `main` are what enforce this. Turn on the protection
  described in `.github/BRANCH_PROTECTION.md` before inviting people.
- Mira may propose changes to itself, but a human merges them. Mira cannot declare itself improved.

## 6. Building products on Mira

Prefer extending over forking:

- skills, agents and verticals via the community registry
- MCP servers for new tool surfaces
- playbooks for repeatable workflows

Keep derived products out of the core so the core stays small and stable. Check the repository
license before redistributing or selling anything derived from it.
