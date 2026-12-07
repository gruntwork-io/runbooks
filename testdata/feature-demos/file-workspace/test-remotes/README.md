`infra-live.bundle` stands in for https://github.com/gruntwork-io/runbooks-infrastructure-live-example, so `runbook_test.yml` clones with no network: its `GIT_CONFIG_*` env has git read that URL as this bundle. It holds one commit with the two files the test reads, made in this folder with:

```sh
git init -q -b main src && printf 'locals {\n  state_bucket = "example"\n}\n' > src/root.hcl && echo '* @acme/infra' > src/CODEOWNERS && git -C src add . && GIT_AUTHOR_DATE=2026-01-01T00:00:00Z GIT_COMMITTER_DATE=2026-01-01T00:00:00Z git -C src -c user.name=Runbooks -c user.email=runbooks@example.com -c commit.gpgsign=false commit -qm "Infrastructure live" && git -C src bundle create -q ../infra-live.bundle HEAD main && rm -rf src
```
