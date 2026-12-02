`infra.bundle` is the repository at https://git.example.invalid/acme/infra.git, a URL the git-clone and dual-clone tests enter, so they clone with no network: each `runbook_test.yml`'s `GIT_CONFIG_*` env has git read that URL as this bundle. kitchen-sink's has git read its GitClone's https://github.com/gruntwork-io/runbooks.git as it too. It holds one commit with a README, made in this folder with:

```sh
git init -q -b main src && echo '# infra' > src/README.md && git -C src add . && GIT_AUTHOR_DATE=2026-01-01T00:00:00Z GIT_COMMITTER_DATE=2026-01-01T00:00:00Z git -C src -c user.name=Runbooks -c user.email=runbooks@example.com -c commit.gpgsign=false commit -qm "First commit" && git -C src bundle create -q ../infra.bundle HEAD main && rm -rf src
```
