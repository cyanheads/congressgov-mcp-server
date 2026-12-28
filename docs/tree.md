# congressgov-mcp-server - Directory Structure

Generated on: 2026-12-28 21:03:28

```text
congressgov-mcp-server/
├── .claude-plugin/
│   └── plugin.json
├── .codex-plugin/
│   ├── mcp.json
│   └── plugin.json
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 0.1.x/
│   ├── 0.10.x/
│   ├── 0.11.x/
│   ├── 0.12.x/
│   ├── 0.2.x/
│   ├── 0.3.x/
│   ├── 0.4.x/
│   ├── 0.5.x/
│   ├── 0.6.x/
│   ├── 0.7.x/
│   ├── 0.8.x/
│   ├── 0.9.x/
│   └── template.md
├── docs/
│   └── congress-gov-mcp-design.md
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   └── tool-defs-analysis/
│       └── SKILL.md
├── scripts/
│   ├── build-changelog.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── devcheck.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── release-github.ts
│   ├── split-changelog.ts
│   └── tree.ts
├── skills/
│   └── congressgov-guide/
│       └── SKILL.md
├── src/
│   ├── cli/
│   │   ├── mirror-context.ts
│   │   ├── mirror-init.ts
│   │   ├── mirror-refresh.ts
│   │   └── mirror-verify.ts
│   ├── config/
│   │   └── server-config.ts
│   ├── mcp-server/
│   │   ├── prompts/
│   │   │   └── definitions/
│   │   │       ├── bill-analysis.prompt.ts
│   │   │       └── legislative-research.prompt.ts
│   │   ├── resources/
│   │   │   └── definitions/
│   │   │       ├── bill-types.resource.ts
│   │   │       ├── bill.resource.ts
│   │   │       ├── committee.resource.ts
│   │   │       ├── current-congress.resource.ts
│   │   │       └── member.resource.ts
│   │   └── tools/
│   │       ├── definitions/
│   │       │   ├── amendment-lookup.tool.ts
│   │       │   ├── bill-lookup.tool.ts
│   │       │   ├── bill-summaries.tool.ts
│   │       │   ├── committee-lookup.tool.ts
│   │       │   ├── committee-reports.tool.ts
│   │       │   ├── crs-reports.tool.ts
│   │       │   ├── daily-record.tool.ts
│   │       │   ├── enacted-laws.tool.ts
│   │       │   ├── hearings.tool.ts
│   │       │   ├── member-lookup.tool.ts
│   │       │   ├── roll-votes.tool.ts
│   │       │   ├── search-bills.tool.ts
│   │       │   ├── search-documents.tool.ts
│   │       │   └── senate-nominations.tool.ts
│   │       ├── format-helpers.ts
│   │       ├── roll-vote-pointer.ts
│   │       ├── summary-window.ts
│   │       ├── text-version-index.ts
│   │       └── tool-helpers.ts
│   ├── services/
│   │   ├── committee-membership/
│   │   │   ├── committee-membership-service.ts
│   │   │   ├── parse.ts
│   │   │   └── types.ts
│   │   ├── congress-api/
│   │   │   ├── committee-roster.ts
│   │   │   ├── congress-api-service.ts
│   │   │   ├── hearing-roster.ts
│   │   │   ├── member-roster.ts
│   │   │   └── types.ts
│   │   ├── congress-documents/
│   │   │   ├── congress-documents-service.ts
│   │   │   ├── document-body-cache.ts
│   │   │   ├── document-formats.ts
│   │   │   ├── document-search.ts
│   │   │   ├── extract-text-stream.ts
│   │   │   ├── extract-text.ts
│   │   │   └── types.ts
│   │   ├── congress-mirror/
│   │   │   ├── congress-mirror-service.ts
│   │   │   ├── ingest.ts
│   │   │   ├── normalize.ts
│   │   │   ├── schema.ts
│   │   │   └── types.ts
│   │   ├── govinfo/
│   │   │   ├── govinfo-service.ts
│   │   │   └── search-query.ts
│   │   ├── senate-lis/
│   │   │   ├── csv.ts
│   │   │   ├── parse.ts
│   │   │   ├── senate-vote-service.ts
│   │   │   ├── types.ts
│   │   │   ├── voteview-parse.ts
│   │   │   └── voteview-source.ts
│   │   └── call-budget.ts
│   ├── utils/
│   │   ├── character-references.ts
│   │   ├── congress-calendar.ts
│   │   └── text-normalization.ts
│   └── index.ts
├── tests/
│   ├── config/
│   │   └── server-config.test.ts
│   ├── helpers/
│   │   ├── abort-reasons.ts
│   │   ├── budget-fixtures.ts
│   │   ├── committee-lists.ts
│   │   ├── resources-read.ts
│   │   └── text-versions.ts
│   ├── mcp-server/
│   │   ├── prompts/
│   │   │   └── definitions/
│   │   │       ├── bill-analysis.prompt.test.ts
│   │   │       └── legislative-research.prompt.test.ts
│   │   ├── resources/
│   │   │   └── definitions/
│   │   │       ├── bill-types.resource.test.ts
│   │   │       ├── bill.resource.test.ts
│   │   │       ├── committee.resource.test.ts
│   │   │       ├── current-congress.resource.test.ts
│   │   │       └── member.resource.test.ts
│   │   └── tools/
│   │       ├── definitions/
│   │       │   ├── amendment-lookup.tool.test.ts
│   │       │   ├── bill-lookup.tool.test.ts
│   │       │   ├── bill-summaries.tool.test.ts
│   │       │   ├── committee-lookup.tool.test.ts
│   │       │   ├── committee-report-parts.test.ts
│   │       │   ├── committee-reports.tool.test.ts
│   │       │   ├── crs-reports.tool.test.ts
│   │       │   ├── daily-record.tool.test.ts
│   │       │   ├── document-content.test.ts
│   │       │   ├── document-recovery-contract.test.ts
│   │       │   ├── enacted-laws.tool.test.ts
│   │       │   ├── exhausted-page-notice.test.ts
│   │       │   ├── hearings.tool.test.ts
│   │       │   ├── input-validation.test.ts
│   │       │   ├── member-lookup.tool.test.ts
│   │       │   ├── operation-input.contract.test.ts
│   │       │   ├── output-fidelity.parity.test.ts
│   │       │   ├── roll-votes.tool.test.ts
│   │       │   ├── search-bills.tool.test.ts
│   │       │   ├── search-documents.tool.test.ts
│   │       │   ├── senate-nominations.tool.test.ts
│   │       │   └── tool-catalog.contract.test.ts
│   │       ├── format-helpers-extended.test.ts
│   │       ├── format-helpers-fidelity.test.ts
│   │       ├── format-helpers-list-fidelity.test.ts
│   │       ├── format-helpers.test.ts
│   │       ├── roll-vote-pointer.test.ts
│   │       ├── senate-votes.format.test.ts
│   │       ├── summary-window.test.ts
│   │       ├── text-version-index.test.ts
│   │       └── tool-helpers.test.ts
│   ├── scripts/
│   │   └── agent-doc-packaging.test.ts
│   ├── services/
│   │   ├── committee-membership/
│   │   │   ├── committee-membership-service.test.ts
│   │   │   ├── fixtures.ts
│   │   │   └── parse.test.ts
│   │   ├── congress-api/
│   │   │   ├── committee-roster.test.ts
│   │   │   ├── congress-api-service.test.ts
│   │   │   ├── hearing-roster.test.ts
│   │   │   ├── member-roster.test.ts
│   │   │   └── normalizers.test.ts
│   │   ├── congress-documents/
│   │   │   ├── congress-documents-service.test.ts
│   │   │   ├── document-body-cache.test.ts
│   │   │   ├── document-formats.test.ts
│   │   │   ├── document-search.test.ts
│   │   │   ├── extract-text-stream.test.ts
│   │   │   └── extract-text.test.ts
│   │   ├── congress-mirror/
│   │   │   ├── congress-mirror-service.test.ts
│   │   │   ├── fake-bill-list.ts
│   │   │   ├── mirror-cli.test.ts
│   │   │   └── normalize.test.ts
│   │   ├── govinfo/
│   │   │   ├── govinfo-service.test.ts
│   │   │   └── search-query.test.ts
│   │   ├── senate-lis/
│   │   │   ├── fixtures/
│   │   │   │   ├── voteview-2026-11-04/
│   │   │   │   │   ├── lis-403-firewall-2026-11-04.html.txt
│   │   │   │   │   ├── S101_members.csv
│   │   │   │   │   ├── S101_rollcalls.csv
│   │   │   │   │   ├── S101_votes.csv
│   │   │   │   │   ├── S118_members.csv
│   │   │   │   │   ├── S118_rollcalls.csv
│   │   │   │   │   ├── S118_votes.csv
│   │   │   │   │   ├── S119_members.csv
│   │   │   │   │   ├── S119_rollcalls.csv
│   │   │   │   │   ├── S119_votes.csv
│   │   │   │   │   └── voteview-404-2026-11-04.html.txt
│   │   │   │   ├── voteview-2026-12-28/
│   │   │   │   │   ├── H109_rollcalls.csv
│   │   │   │   │   ├── H119_members.csv
│   │   │   │   │   ├── H119_rollcalls.csv
│   │   │   │   │   ├── H119_votes.csv
│   │   │   │   │   ├── S119_members.csv
│   │   │   │   │   ├── S119_rollcalls.csv
│   │   │   │   │   └── S119_votes.csv
│   │   │   │   ├── menu-105-1-anchors.xml
│   │   │   │   ├── menu-106-2-measures.xml
│   │   │   │   ├── menu-110-1-measures.xml
│   │   │   │   ├── menu-112-2-rollover.xml
│   │   │   │   ├── menu-116-1-en-bloc.xml
│   │   │   │   ├── menu-116-2-rollover.xml
│   │   │   │   ├── menu-118-1-december.xml
│   │   │   │   ├── menu-119-1-en-bloc.xml
│   │   │   │   ├── menu.xml
│   │   │   │   ├── vote-106-2-measures.xml
│   │   │   │   ├── vote-110-1-measures.xml
│   │   │   │   ├── vote-115-2-tie-breaker.xml
│   │   │   │   ├── vote-116-1-en-bloc.xml
│   │   │   │   ├── vote-amendment.xml
│   │   │   │   └── vote-cloture.xml
│   │   │   ├── csv.test.ts
│   │   │   ├── parse.test.ts
│   │   │   ├── senate-vote-service.test.ts
│   │   │   ├── voteview-fixtures.ts
│   │   │   └── voteview.test.ts
│   │   └── call-budget.test.ts
│   ├── utils/
│   │   ├── character-references.test.ts
│   │   ├── congress-calendar.test.ts
│   │   └── text-normalization.test.ts
│   └── index.test.ts
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .mcpbignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CITATION.cff
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── manifest.json
├── mcp.json
├── package.json
├── plugin.json
├── README.md
├── server.json
├── tsconfig.build.json
├── tsconfig.json
├── tsconfig.scripts.json
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._
