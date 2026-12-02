# GitHub Merge Queue measurement

**Verdict: blocked.** All three candidates are personal repositories (`owner.type=User`), and GraphQL reported no configured queue on `main` for each. On public `ghostdeck`, the disabled `required_linear_history` control returned 201, its cleanup returned 204, and the equally disabled `merge_queue` probe returned 422 (`Invalid rule 'merge_queue'`). The final ruleset list was empty. The private candidate also returned 403 on ruleset and protection reads; that 403 does not diagnose Merge Queue eligibility.

GitHub [offers Merge Queue on public organization-owned repositories and private organization-owned repositories on GitHub Enterprise Cloud](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue). Unblocking requires an owner-approved transfer to an eligible organization (Enterprise Cloud if the candidate stays private). After transfer, verify eligibility, add `merge_group` to required CI in a normal PR, then enable the queue and verify a harmless canary via the queue. Rollback: disable the queue ruleset or remove its merge-queue rule. No ownership transfer, queue enablement, workflow change, or canary was attempted during this measurement.

## Read-only baseline

Responses are GitHub API bodies (with `--jq` projections where shown to omit unrelated metadata). No authentication headers are recorded. Timestamps are UTC.

## laerad777/ghostdeck

### 2026-12-02T07:41:41Z

```text
$ gh api repos/laerad777/ghostdeck --jq \{full_name\,owner:\{type:.owner.type\}\,visibility\,permissions\,default_branch\}
{"default_branch":"main","full_name":"laerad777/ghostdeck","owner":{"type":"User"},"permissions":{"admin":true,"maintain":true,"pull":true,"push":true,"triage":true},"visibility":"public"}

(exit 0)
```

### 2026-12-02T07:41:42Z

```text
$ gh api repos/laerad777/ghostdeck/rulesets
[]
(exit 0)
```

### 2026-12-02T07:41:42Z

```text
$ gh api repos/laerad777/ghostdeck/branches/main/protection
{"message":"Branch not protected","documentation_url":"https://docs.github.com/rest/branches/branch-protection#get-branch-protection","status":"404"}gh: Branch not protected (HTTP 404)

(exit 1)
```

### 2026-12-02T07:41:43Z

```text
$ gh api repos/laerad777/ghostdeck/actions/workflows --jq \{total_count\,workflows:\[.workflows\[\]\ \|\ \{id\,path\,state\}\]\}
{"total_count":3,"workflows":[{"id":359303056,"path":".github/workflows/agent.yml","state":"active"},{"id":357557771,"path":".github/workflows/ci.yml","state":"active"},{"id":359303057,"path":".github/workflows/hardware.yml","state":"active"}]}

(exit 0)
```

### 2026-12-02T07:41:43Z

```text
$ gh api graphql -f query=query\ \{\ repository\(owner:\ \"laerad777\"\,\ name:\ \"ghostdeck\"\)\ \{\ mergeQueue\(branch:\ \"main\"\)\ \{\ id\ \}\ \}\ \}
{"data":{"repository":{"mergeQueue":null}}}
(exit 0)
```

## laerad777/gjc-fleet

### 2026-12-02T07:41:44Z

```text
$ gh api repos/laerad777/gjc-fleet --jq \{full_name\,owner:\{type:.owner.type\}\,visibility\,permissions\,default_branch\}
{"default_branch":"main","full_name":"laerad777/gjc-fleet","owner":{"type":"User"},"permissions":{"admin":true,"maintain":true,"pull":true,"push":true,"triage":true},"visibility":"public"}

(exit 0)
```

### 2026-12-02T07:41:44Z

```text
$ gh api repos/laerad777/gjc-fleet/rulesets
[]
(exit 0)
```

### 2026-12-02T07:41:45Z

```text
$ gh api repos/laerad777/gjc-fleet/branches/main/protection
{"url":"https://api.github.com/repos/laerad777/gjc-fleet/branches/main/protection","required_signatures":{"url":"https://api.github.com/repos/laerad777/gjc-fleet/branches/main/protection/required_signatures","enabled":false},"enforce_admins":{"url":"https://api.github.com/repos/laerad777/gjc-fleet/branches/main/protection/enforce_admins","enabled":false},"required_linear_history":{"enabled":false},"allow_force_pushes":{"enabled":false},"allow_deletions":{"enabled":false},"block_creations":{"enabled":false},"required_conversation_resolution":{"enabled":false},"lock_branch":{"enabled":false},"allow_fork_syncing":{"enabled":false}}
(exit 0)
```

### 2026-12-02T07:41:45Z

```text
$ gh api repos/laerad777/gjc-fleet/actions/workflows --jq \{total_count\,workflows:\[.workflows\[\]\ \|\ \{id\,path\,state\}\]\}
{"total_count":4,"workflows":[{"id":427519619,"path":".github/workflows/ci.yml","state":"active"},{"id":435394038,"path":".github/workflows/coderabbit-after-ci.yml","state":"active"},{"id":432257070,"path":".github/workflows/fleet-cell-acceptance.yml","state":"active"},{"id":431003718,"path":".github/workflows/windows-shard-experiment-v3.1.yml","state":"active"}]}

(exit 0)
```

### 2026-12-02T07:41:46Z

```text
$ gh api graphql -f query=query\ \{\ repository\(owner:\ \"laerad777\"\,\ name:\ \"gjc-fleet\"\)\ \{\ mergeQueue\(branch:\ \"main\"\)\ \{\ id\ \}\ \}\ \}
{"data":{"repository":{"mergeQueue":null}}}
(exit 0)
```

## laerad777/agent-browser

### 2026-12-02T07:41:46Z

```text
$ gh api repos/laerad777/agent-browser --jq \{full_name\,owner:\{type:.owner.type\}\,visibility\,permissions\,default_branch\}
{"default_branch":"main","full_name":"laerad777/agent-browser","owner":{"type":"User"},"permissions":{"admin":true,"maintain":true,"pull":true,"push":true,"triage":true},"visibility":"private"}

(exit 0)
```

### 2026-12-02T07:41:47Z

```text
$ gh api repos/laerad777/agent-browser/rulesets
{"message":"Upgrade to GitHub Pro or make this repository public to enable this feature.","documentation_url":"https://docs.github.com/rest/repos/rules#get-all-repository-rulesets","status":"403"}gh: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)

(exit 1)
```

### 2026-12-02T07:41:47Z

```text
$ gh api repos/laerad777/agent-browser/branches/main/protection
{"message":"Upgrade to GitHub Pro or make this repository public to enable this feature.","documentation_url":"https://docs.github.com/rest/branches/branch-protection#get-branch-protection","status":"403"}gh: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)

(exit 1)
```

### 2026-12-02T07:41:48Z

```text
$ gh api repos/laerad777/agent-browser/actions/workflows --jq \{total_count\,workflows:\[.workflows\[\]\ \|\ \{id\,path\,state\}\]\}
{"total_count":2,"workflows":[{"id":300545372,"path":".github/workflows/ci.yml","state":"active"},{"id":300545373,"path":".github/workflows/release.yml","state":"active"}]}

(exit 0)
```

### 2026-12-02T07:41:48Z

```text
$ gh api graphql -f query=query\ \{\ repository\(owner:\ \"laerad777\"\,\ name:\ \"agent-browser\"\)\ \{\ mergeQueue\(branch:\ \"main\"\)\ \{\ id\ \}\ \}\ \}
{"data":{"repository":{"mergeQueue":null}}}
(exit 0)
```

## Disabled ruleset probes (ghostdeck only)

### 2026-12-02T07:42:05Z

```text
$ printf %s '{"name":"r475-disabled-probe-20261202T074204Z-required_linear_history","target":"branch","enforcement":"disabled","conditions":{"ref_name":{"include":["refs/heads/main"],"exclude":[]}},"rules":[{"type":"required_linear_history"}]}' | gh api --include --method POST repos/laerad777/ghostdeck/rulesets --input -
HTTP/2.0 201 Created
{"id":28548004,"name":"r475-disabled-probe-20261202T074204Z-required_linear_history","target":"branch","source_type":"Repository","source":"laerad777/ghostdeck","enforcement":"disabled","conditions":{"ref_name":{"exclude":[],"include":["refs/heads/main"]}},"rules":[{"type":"required_linear_history"}],"node_id":"RRS_lACqUmVwb3NpdG9yec5RnmxhzgGzm6Q","created_at":"2026-12-02T16:42:04.830+09:00","updated_at":"2026-12-02T16:42:04.861+09:00","bypass_actors":[],"current_user_can_bypass":"never","_links":{"self":{"href":"https://api.github.com/repos/laerad777/ghostdeck/rulesets/28548004"},"html":{"href":"https://github.com/laerad777/ghostdeck/rules/28548004"}}}
(exit 0)
```

### 2026-12-02T07:42:05Z

```text
$ gh api --include --method DELETE repos/laerad777/ghostdeck/rulesets/28548004
HTTP/2.0 204 No Content
(exit 0)
```

### 2026-12-02T07:42:06Z

```text
$ printf %s '{"name":"r475-disabled-probe-20261202T074204Z-merge_queue","target":"branch","enforcement":"disabled","conditions":{"ref_name":{"include":["refs/heads/main"],"exclude":[]}},"rules":[{"type":"merge_queue"}]}' | gh api --include --method POST repos/laerad777/ghostdeck/rulesets --input -
HTTP/2.0 422 Unprocessable Entity
{"message":"Validation Failed","errors":["Invalid rule 'merge_queue': "],"documentation_url":"https://docs.github.com/rest/repos/rules#create-a-repository-ruleset","status":"422"}gh: Validation Failed (HTTP 422)
(exit 1)
```

### 2026-12-02T07:42:06Z

```text
$ gh api repos/laerad777/ghostdeck/rulesets
[]
```

### 2026-12-02T07:45:55Z — complete merge queue rule parameters

```text
$ printf %s '{"name":"r475-disabled-probe-fully-specified-merge-queue","target":"branch","enforcement":"disabled","conditions":{"ref_name":{"include":["refs/heads/main"],"exclude":[]}},"rules":[{"type":"merge_queue","parameters":{"check_response_timeout_minutes":30,"grouping_strategy":"ALLGREEN","max_entries_to_build":2,"max_entries_to_merge":2,"merge_method":"SQUASH","min_entries_to_merge":1,"min_entries_to_merge_wait_minutes":0}}]}' | gh api --include --method POST repos/laerad777/ghostdeck/rulesets --input -
HTTP/2.0 422 Unprocessable Entity
{"message":"Validation Failed","errors":["Invalid rule 'merge_queue': "],"documentation_url":"https://docs.github.com/rest/repos/rules#create-a-repository-ruleset","status":"422"}gh: Validation Failed (HTTP 422)
(exit 1)
```

### 2026-12-02T07:45:55Z — post-probe rulesets

```text
$ gh api repos/laerad777/ghostdeck/rulesets
[]
```
