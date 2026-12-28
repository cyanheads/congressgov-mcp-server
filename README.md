<div align="center">
  <h1>@cyanheads/congressgov-mcp-server</h1>
  <p><b>Access U.S. congressional data (bills, votes, members, committees) via MCP. STDIO or Streamable HTTP.</b>
  <div>14 Tools • 6 Resources • 2 Prompts • 1 Skill</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.12.0-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/congressgov-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.6.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/congressgov-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/congressgov-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.5.0-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/congressgov-mcp-server/releases/latest/download/congressgov-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22congressgov-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Fcongressgov-mcp-server%22%5D%2C%22env%22%3A%7B%22CONGRESS_API_KEY%22%3A%22your-api-key%22%7D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://congressgov.caseyjhand.com/mcp](https://congressgov.caseyjhand.com/mcp)

</div>

---

## Overview

US congressional data from Congress.gov, GovInfo, the Senate's official vote feed, Voteview, and official House and Senate committee rosters: bills, amendments, enacted laws, members, committees, roll call votes, nominations, CRS and committee reports, and the Congressional Record. Search full legislative text across bills, floor debates, committee reports, and hearings, read document windows, inspect current committee rosters and member assignments, track member voting positions and party breaks, and follow nominations through Senate confirmation.

### Tools

| Tool | Description |
|:---|:---|
| `congressgov_bill_lookup` | Browse and retrieve bills: actions, sponsors, summaries, text, related bills, and `content` (by `textVersionIndex` or `textVersionCode`) |
| `congressgov_amendment_lookup` | Browse and retrieve House and Senate amendments: sponsor, amended bill, actions, cosponsors, text |
| `congressgov_enacted_laws` | Browse enacted public and private laws by congress |
| `congressgov_member_lookup` | Find members by name (`filter`), state, district, congress, or `currentMember`, retrieve profiles with current committee assignments, and browse legislative portfolios |
| `congressgov_committee_lookup` | Browse committees, retrieve detail with current committee rosters, and list legislation, reports, and nominations |
| `congressgov_roll_votes` | Retrieve House and Senate roll call votes, House vote questions/titles, per-member session positions and `againstParty` breaks, and individual vote rosters |
| `congressgov_hearings` | Browse printed hearings (with GovInfo titles and `filter`), read publication metadata, and search transcripts |
| `congressgov_senate_nominations` | Browse presidential nominations and track Senate confirmation |
| `congressgov_bill_summaries` | Browse recently updated CRS bill summaries |
| `congressgov_crs_reports` | Browse and retrieve nonpartisan CRS policy reports |
| `congressgov_committee_reports` | Browse and read committee reports accompanying legislation |
| `congressgov_daily_record` | Browse and read the daily Congressional Record (by `articleIndex` or GovInfo `granuleId`) |
| `congressgov_search_documents` | Full-text search across bill texts (`BILLS`), Congressional Record (`CREC`), committee reports (`CRPT`), and printed hearings (`CHRG`) via GovInfo — always on |
| `congressgov_search_bills` | Keyword-search bill titles and CRS summaries via a local full-text mirror (opt-in) |

### Resources

| Resource | Description |
|:---|:---|
| `congress://current` | Current congress number, session dates, chamber info |
| `congress://bill-types` | Reference table of valid bill type codes |
| `congress://member/{bioguideId}` | Member profile by bioguide ID |
| `congress://bill/{congress}/{billType}/{billNumber}` | Bill detail by congress, type, and number |
| `congress://committee/{committeeCode}` | Committee detail by committee code |
| `skill://congressgov-guide/SKILL.md` | Legislative research guide: identifier sources, discovery boundaries, votes, and document evidence |

Bill, member, and committee data is also reachable through `congressgov_bill_lookup`, `congressgov_member_lookup`, and `congressgov_committee_lookup` (operation `get`), since many MCP clients are tool-only and never surface resources.

### Prompts

| Prompt | Description |
|:---|:---|
| `congressgov_bill_analysis` | Structured framework for analyzing a bill |
| `congressgov_legislative_research` | Research framework for a policy area across Congress |

### Agent skill

[`congressgov-guide`](./skills/congressgov-guide/SKILL.md) guides research across bills, laws, members, committees, votes, and floor debate. It covers identifier provenance, discovery limits, and version-specific document evidence. The guide ships with plugin installs, npm, MCPB, and Docker, and is served over MCP through the Skills extension and its `skill://` resource.

## Capability reference

### `congressgov_bill_lookup` <sub>tool</sub>

- `list` browses one `congress`, narrowed by `billType` and a `fromDateTime`/`toDateTime` range on the record's update date (plain `YYYY-MM-DD` expands to `T00:00:00Z` / `T23:59:59Z`), newest first unless `order: 'oldest'`; `get`, `actions`, `amendments`, `cosponsors`, `committees`, `subjects`, `summaries`, `text`, `titles`, `related`, and `content` need `congress` + `billType` + `billNumber`
- `type` and `number` from a bill row are accepted as `billType` and `billNumber`; bill type codes are case-insensitive. Send one name per field, since canonical and alias keys together are rejected
- `content` reads the text version selected by `textVersionIndex` (0-based position in the rows `text` returns; each `text` row carries it as `textVersionIndex`; dated versions run newest first, an enrolled bill's undated Enrolled Bill version is 0, and an enacted bill's Public Law version is last; default 0 when neither selector is set) or by `textVersionCode` (case-insensitive GPO version code such as `ih`, `rh`, `enr`, `eas2` from `congressgov_search_documents`, matched against `/text` format URL stems; passing both `textVersionIndex` and `textVersionCode` fails `conflicting_identity`, and an absent version code fails `document_unavailable` listing available codes), and returns one character window in `content.text` with `totalCharacters`, `truncated`, and `nextOffset`
- `summaries` takes an optional `versionCode` (`00` introduced, `49` public law) and pages like `congressgov_bill_summaries`, using `characterOffset`/`characterLimit`. On `congressgov_bill_lookup`, `characterLimit` carries no schema default: it defaults to 25,000 characters on `content`, 25,000 per row on `summaries` when `versionCode` is supplied (non-blank), and 5,000 per row on `summaries` when `versionCode` is omitted or blank (the other five `content` tools keep a 25,000 schema default). Continuation calls include a caller-supplied (clamped, ≤ 100,000) `characterLimit` and omit it otherwise
- `fromDateTime`/`toDateTime` apply to `list` only, and `versionCode` to `summaries` only; other operations are served with a notice naming them as ignored
- An `actions` row that records exactly one roll call vote carries `rollVote`, the `congressgov_roll_votes` arguments for it (House votes from the 109th Congress, Senate from the 101st)

---

### `congressgov_amendment_lookup` <sub>tool</sub>

- An amendment is `congress` + `amendmentType` (`hamdt`, `samdt`, or `suamdt`, in any letter case; `suamdt`, Senate unprinted amendments, exists only in the 97th and 98th Congresses) + `amendmentNumber` (a number or a digit string). Those identifiers come from `congressgov_bill_lookup` `amendments` rows, House votes and Senate LIS `congressgov_roll_votes` rows (`amendmentType`/`amendmentNumber`; Senate Voteview fallback omits them), and `congressgov_member_lookup` `sponsored`/`cosponsored` rows, which carry the number and the type only in the row's `url`
- `list` browses one `congress`, optionally one `amendmentType`, newest update first unless `order: 'oldest'`, with `fromDateTime`/`toDateTime` on the record's update date; it refuses `amendmentNumber` (`incompatible_identity`). Other operations are served with a notice naming a date bound as ignored
- `get` returns the sponsor, purpose, description, the bill or amendment amended, and the latest action; `actions`, `cosponsors`, `amendments` (amendments to this amendment), and `text` page the sub-resources
- An `actions` row that records exactly one roll call vote carries `rollVote`, the `congressgov_roll_votes` arguments for it
- `text` lists the published text versions, each a Congressional Record page carrying its `textVersionIndex`; `content` reads the HTML of the version at `textVersionIndex` as one `characterOffset`/`characterLimit` window. The page prints the amendment amid the surrounding floor proceedings, so it is often far longer than the amendment

---

### `congressgov_enacted_laws` <sub>tool</sub>

- `list` browses one `congress`, optionally by `lawType` (`pub` or `priv`, in any letter case), the enactment filter `congressgov_bill_lookup` lacks; `get` needs `lawType` + `lawNumber`, taken from a list row's `laws[].number` (`118-90`) or its bare number (`90`). Prefixed citations such as `Pub. L. 118-90` also work when their congress and law type match the supplied identity
- `get` returns the origin bill record, with the law citation on its `laws[]` array

---

### `congressgov_member_lookup` <sub>tool</sub>

- `list` filters by name with `filter` (whole-word, case- and accent-insensitive in any order, applied before paging; repeated words count once, and at most 32 distinct words are matched, with a notice counting the rest; falls back to surname matches with a notice on zero primary matches; blank is unset, non-blank values with no letter or digit fail `invalid_filter`), `stateCode`, `district` (`0` for at-large; requires `stateCode`), `congress`, and `currentMember` (`true` for currently serving, `false` for former members only, omit for both). Combining `district` with `congress` returns members who represented that district in that Congress; combining `district` with `currentMember: true` returns the current seat-holder; passing `district` without either returns everyone who ever held that district number, with a notice (noting subtraction of current members when `currentMember: false`). Complete roster scopes and extracted House-term details used by these filters are cached in memory for 5 minutes
- `get` returns the profile for a `bioguideId` (e.g. `P000197`); for currently serving members (`currentMember === true`), `get` also attaches `member.committees` (`systemCode`, `name`, optional `parentSystemCode` for House subcommittees, optional `rank`/`role`) and `committeesAsOf` (`YYYY-MM-DD`) from the official House Clerk `MemberData.xml` or Senate `cvc_member_data.xml` roster (cached 1 hour, 4 MiB byte cap; chamber picked from the member's latest open term; in-roster members with no committee assignments return `committees: []`; former members omit `committees` with zero XML fetches; roster outages or missing entries degrade with a notice). `sponsored` and `cosponsored` return that member's legislation

---

### `congressgov_committee_lookup` <sub>tool</sub>

- `committeeCode` is the `systemCode` of a `list` row, in any letter case: most are a chamber prefix (`h`/`s`/`j`), letters, and two digits (`hsju00`), and some historical ones are not (`n79043125`, `no2010049600`, `sp2k00`). `get`, `bills`, `reports`, and the Senate-only `nominations` infer `chamber` from the prefix, and read it from the committee roster when the prefix names no chamber or one that doesn't hold the code (`jsat00` is a Senate committee); `chamber` is accepted in any letter case, as committee rows carry it (`Senate`)
- A committee name in `committeeCode` resolves by its published name, including historical and chamber-qualified names. An exact name shared by current and historical committees resolves when exactly one is confirmed current and all others confirmed historical. When the name remains ambiguous, the response lists candidates and includes a notice. With `chamber` set, only that chamber's committees are searched, so a name unique within one chamber (`judiciary` with `chamber: 'senate'`) resolves in one step, and a lone fuzzy match there comes back as a candidate row; without `chamber`, a lone fuzzy match resolves and the notice says it is approximate. The resolved committee is read in the chamber its roster row names. `list` with `filter` name-matches every committee in scope, and fuzzy hits carry `approximate: true`
- `filter` is case- and accent-insensitive, folds compatibility forms (`Ａrmed` reads `armed`, `ﬁnance` reads `finance`), and any character other than a letter or digit separates words (`Children's` reads `children s`). Every word must appear in the name, alone or inside a longer word (`ice` matches `Justice`); repeated words count once, and at most 32 distinct words are matched, here and in a name given as `committeeCode`, with a notice counting the rest. When no name holds every word, up to 5 names close to every word return, labeled `approximate` (a one-character word matches only itself); when none comes close, the page is empty. A blank `filter` is unset, and a value with no letter or digit fails `invalid_filter`. Normalization runs in linear time
- `get` attaches current committee rosters (`committee.members`: `bioguideId`, `name`, `party`, `state`, `chamber`, optional `role`/`rank`) and `membersAsOf` (`{ house?, senate? }` object with each populated chamber's `YYYY-MM-DD` publication date) for current committees (`isCurrent === true`) from official House Clerk `MemberData.xml` and Senate `cvc_member_data.xml` feeds (cached 1 hour; historical committees make zero XML fetches; Senate and Joint subcommittees omit `members` with a scope notice; joint committees merge both feeds and degrade cleanly with a partial-roster notice if one chamber's feed is unavailable or does not list the committee)
- `bills` and `reports` take `fromDateTime`/`toDateTime`, a window on the dates Congress.gov updated each row: a row with any update inside the window matches, so a window returns the rows added in it plus older rows touched in it. `nominations` ignores the window
- `bills` reverses Congress.gov's order by default (`order: 'recent'`), which runs roughly from least to most recently updated; `order: 'oldest'` keeps it. Its rows carry no titles, so chain `congressgov_bill_lookup` `get` per row

---

### `congressgov_roll_votes` <sub>tool</sub>

- `chamber` is `house` (default, Congress.gov API) or `senate` (the Senate's LIS feed), in any letter case; every call needs `congress` + `session` (1 or 2), and `get`/`members` add `voteNumber` (`rollCallNumber` and `rollNumber` are accepted as aliases; send only one key), which resets each session and is specific to one chamber
- House `list` rows also carry optional `question` and `title` from Voteview's per-congress `H{congress}_rollcalls.csv` (5-second optional wait, skipped on empty/past-end pages; omits blank strings and quorum calls; appends a lag notice only for non-quorum rolls newer than Voteview's latest; degrades with a notice on operational Voteview failure)
- `list` in both chambers accepts optional `bioguideId` (case-insensitive) and `againstParty?: boolean`: with `bioguideId`, Voteview's per-congress `votes`, `rollcalls`, and `members` files load under the full 50-second budget (failing closed on unavailability) and attach each roll's `voteCast`, `partyYeas`, and `partyNays` (counting chamber members sharing the member's active Voteview `party_code` on that roll — formal party such as Independent rather than caucus; Election of the Speaker ballots and rolls newer than Voteview's latest omit position fields). With `againstParty: true` (requires `bioguideId` — omitting it fails `missing_scope`), `list` returns only roll calls where the member voted Yea against a strict Nay party majority or Nay against a strict Yea party majority (excluding Present, Not Voting, exact party ties, quorum calls, Election of the Speaker ballots, and lag rows), filtered before `limit`/`offset`. `enrichmentSource` (`name`, `url`, `congress`, `latestVote`, `citation`) attributes Voteview on `list` whenever at least one returned row carries Voteview-enriched fields and `source` is absent
- `members` filters by `bioguideId` (both chambers, case-insensitive), `stateCode`, and `party`, all applied before paging: `pagination.count` counts the matches and `memberFilter.rosterCount` is the roster size. On Senate `members`, rows are enriched with `bioguideId` and optional DW-NOMINATE scores (`nominateDim1`, `nominateDim2`) from Voteview's per-congress members file (`S{congress}_members.csv`), with `scoreSource` (`name`, `url`, `citation`) emitted whenever at least one returned row carries a score. `nominateDim1` runs liberal (negative) to conservative (positive); both dimensions are career-wide estimates per party tenure (not single-Congress scores) and shift as votes are added. Without `bioguideId` (including blank or `stateCode`/`party`-only calls), an LIS-served call waits up to 5 seconds for Voteview's members file and degrades with one combined notice if unavailable; filtering a Senate call by `bioguideId` waits within the full 50-second budget and fails closed (`rate_limited`, `upstream_timeout`, or `upstream_error`, hinting `stateCode`), and a zero-match notice names any unmatched roster positions when present
- `list` ignores `stateCode` and `party` with a notice; `get` ignores `bioguideId`, `stateCode`, `party`, and `againstParty` with a notice; `members` ignores `againstParty` with a notice
- A congress's first year is session 1 and its second year session 2, but a second session can run into January 1–3 of the following year (the 116th Congress's second session voted on 2021-01-01)
- `list` runs by roll call number in both chambers, latest first unless `order: 'oldest'` (roll call 1 first); `get` returns the question, result, tallies, and party breakdown, and `members` returns each member's position. Senate `list` rows, `get.vote`, and `members.vote` also carry optional parsed lowercase `billType` and positive integer `billNumber` (LIS and Voteview), plus `amendmentType`, `amendmentNumber`, and `nominationNumber` (LIS only; Voteview omits them, and treaties and votes that name no measure, such as a motion to adjourn, omit all five; raw fields remain unchanged). An LIS-served vote on several matters at once (en bloc, or a motion on several amendments) omits them at the top level and lists each matter in `matters` with its own identifiers: `list` entries carry `issue`/`question`/`result` (en bloc) or `measure`, and `get.vote`/`members.vote` entries carry a `document`, an `amendment`, or both (the record's i-th of each, in its own order); an en bloc `list` row with no `question`/`result` of its own takes the value all its matters share. Voteview publishes one measure per roll call and marks no en bloc vote, so a Voteview-served vote carries no `matters` (absence there is not evidence of a single matter), and its `issue`/`billType`/`billNumber` can name one matter of several. An LIS-served Senate `get.vote` or `members.vote` whose tie was broken carries `tieBreaker { byWhom, vote }` (Voteview records never carry it)
- House votes are covered from the 109th Congress (2005) and Senate votes from the 101st (1989), and Senate rows pair the feed's year-less `voteDate` with a derived `voteDateIso` (rows Voteview serves carry `voteDateIso` alone)
- Every House `get` or `members` call queries Congress.gov regardless of congress; if a call below the 109th Congress returns `NotFound`, it is rewritten to `not_found` naming the 109th Congress (2005) coverage and pointing at the Clerk's vote XML in a bill action's `recordedVotes` (without suggesting `list`), while 200 responses and non-`NotFound` errors pass through
- When the Senate LIS feed can't answer a `list`, `get`, or `members` call (senate.gov refusing automated clients with HTTP 403 or its firewall page, another 4xx, a 5xx or timeout after retries, an empty body), [Voteview](https://voteview.com/)'s per-congress files answer instead, and the response carries `source` (name, url, `latestVote`, and Voteview's requested citation). Voteview's President's positions are dropped, and a vote after `source.latestVote` is `not_found` naming that vote. The feed's own not-found page, a cancelled call, a spent call budget, and congresses before the 101st never fall back. When the LIS feed answers, `source` is omitted (even on `members` when `scoreSource` is present), `list` and `get` do not contact Voteview, and `members` fetches only the standalone `S{congress}_members.csv` file, cached for 1 hour in the same cache shared with the fallback. House votes are unaffected

---

### `congressgov_hearings` <sub>tool</sub>

- `list` browses printed hearings for one `congress` (optionally `chamber`) and enriches rows with optional `title` and `dateIssued` from GovInfo (`api.govinfo.gov`, cached in memory for 1 hour) when available (`dateIssued` is the publication issue date, not always a hearing date, and GovInfo titles may differ in casing from Congress.gov `get`; unfiltered calls degrade with a notice if GovInfo is unavailable or does not answer within 10 seconds, and skip GovInfo on an empty page). Optional `filter` matches `title` words (whole-word, case- and accent-insensitive in any order; repeated words count once, and at most 512 distinct words are matched, with a notice counting the rest; blank is unset, non-blank values with no letter or digit fail `invalid_filter`), walks the full scoped Congress.gov list (complete scopes cached in memory for 1 hour) and GovInfo concurrently within the 50-second budget, emits a notice counting any untitled rows that could not be checked, and fails closed on GovInfo errors. Copy `chamber` and `jacketNumber` from a result into `get` for its dates, committees, citation, and available formats. Joint publications can carry `NoChamber`.
- For a confirmation hearing, use the jacket number from the nomination’s `hearings` operation. `list` and `get` render as labeled Markdown rather than raw JSON, and `filter` on `get` or `content` is served with an ignored-input notice. `content` reads the published Formatted Text transcript. A hearing can take place before its transcript is published.

---

### `congressgov_senate_nominations` <sub>tool</sub>

- `list` browses one `congress`, newest update first; `fromDateTime`/`toDateTime` filter on the record's update date, not its received or action date. `get`, `actions`, `committees`, `hearings`, and `nominees` need a `nominationNumber` (`1000` for PN1000; `PN730-2`, `pn730-2`, and `730-2` are equivalent), and `nominees` also needs an `ordinal` from the `nominees` array `get` returns (`list` refuses `ordinal`, and the other operations serve the call with a notice naming it as ignored)
- Multi-part nominations (e.g. PN851) keep their activity on partitioned children (`851-1`, `851-2`, …); an empty sub-resource call on the bare number returns a notice pointing there
- An action whose text cites its own Senate record vote (`Record Vote Number: 225.`) carries `rollVote` — `{ chamber: 'senate', congress, session, voteNumber }`, the `congressgov_roll_votes` arguments for that vote. Every citing `actions` row gets one, cloture votes included, and so does `latestAction` on `list` rows and `get`; votes before the 101st Congress get none

---

### `congressgov_bill_summaries` <sub>tool</sub>

- Optional `congress` and `billType` (in any letter case; requires `congress`); `fromDateTime`/`toDateTime` filter on the summary's update time, not the bill's action date, and cover the last 7 days when both are omitted
- A page returns `limit` rows, and `pagination.nextOffset` resumes; a summary over 25,000 characters arrives windowed with `textTotalCharacters`, `textTruncated`, and `textNextOffset`
- For one bill's summaries, or to read a windowed summary to the end, use `congressgov_bill_lookup` `summaries` (continuation calls pass `"characterLimit": 25000` only when the row's `versionCode` is absent or blank)

---

### `congressgov_crs_reports` <sub>tool</sub>

- `list` browses the catalog, newest update first; `fromDateTime`/`toDateTime` filter on the date Congress.gov last updated a report, not its publication date. `get` and `content` take a `reportNumber`: letters then digits (`R40097`, `RL33612`, `IF12345`) or, for older reports, two digit groups joined by a hyphen (`96-548`), in any case
- `id`, `reportId`, and `report_id` are accepted as `reportNumber`; send only one identifier key
- `get` returns authors, topics, summary, download formats, and related materials, paged by `limit`/`offset`; a page that leaves rows out adds `relatedMaterialsCount` and `relatedMaterialsNextOffset`
- `content` reads the report's HTML version as plain text in a `characterOffset`/`characterLimit` window (script, style, and comments dropped; tables as tab-separated rows). A PDF-only report fails `format_unavailable`, naming its PDF URL

---

### `congressgov_committee_reports` <sub>tool</sub>

- `list` browses one `congress`, optionally by `reportType` (`hrpt` House, `srpt` Senate, `erpt` Executive; in any letter case, as report rows carry `HRPT`). `fromDateTime`/`toDateTime` filter on the date Congress.gov last updated a report record, and `conference` selects conference reports (`true`) or the others (`false`); `get`, `text`, and `content` need `reportType` + `reportNumber`
- `get` returns the citation, title, committees, and associated bill; `text` lists `{type, url}` format links, and `content` reads the report as one character window
- A multi-part report is filed as one record per part: `part` (default 1) selects one on `get`, `text`, and `content`, and `parts` lists every part number when there is more than one. A part the report lacks fails `not_found`, naming the parts it has

---

### `congressgov_daily_record` <sub>tool</sub>

- `list` returns recent issues directly (each carrying `volumeNumber` and `issueNumber`); `issues` takes `volumeNumber` or `date` (`YYYY-MM-DD`, returning all issues published on transition days); `articles` takes `volumeNumber` + `issueNumber` or `date` (failing `ambiguous_date` on transition days with multiple issues) and stamps each row with its 0-based `articleIndex` across the issue
- `content` accepts `volumeNumber` + `issueNumber` or `date` (`ambiguous_date` on transition days; `document_unavailable` when no issue was published that day) and reads the article selected by `articleIndex` (0-based across the issue, default 0 when neither selector is set) or by GovInfo `granuleId` (e.g., `CREC-2025-05-21-pt2-PgH2235-2` from `congressgov_search_documents`, resolved case-insensitively against the issue's `articles` URL stems; combining `articleIndex` and `granuleId` fails `conflicting_identity`, and an unmatched `granuleId` fails `document_unavailable`) as one character window; Record articles publish Formatted Text and PDF only, so `format: 'xml'` fails as `format_unavailable`. Combining `date` with `volumeNumber` or `issueNumber` fails `conflicting_identity`, and passing `date`, `issueNumber`, or `granuleId` to `list` fails `incompatible_identity`; `issues` serves a `volumeNumber` call that carries `issueNumber` (and `issues`/`articles` serve a call carrying `granuleId`) with a notice naming it as ignored

---

### `congressgov_search_documents` <sub>tool</sub>

- Always-registered full-text search across GovInfo's four legislative collections — bill texts (`BILLS`), daily Congressional Record floor debates and speeches (`CREC`), committee reports (`CRPT`), and printed hearings (`CHRG`) — with no local mirror required
- `query` accepts words (ANDed together), `"exact phrases"` (including typographic quotes), single-word `word*` prefixes, hyphenated words (`COVID-19`, `right-to-repair`), uppercase `AND`/`OR`/`NOT`, `-word` exclusions (including Unicode dashes), and balanced `( )` groups (nested up to 10 levels, at most 64 words). Empty/punctuation-only queries, exclusion-only queries, unbalanced quotes/parens, unquoted `field:` qualifiers, and any case-insensitive `collection:` directive (even inside quotes) fail `invalid_query` before any upstream call
- Narrow with `collections` (any letter case; omit or empty for all four), `congress`, publication issue dates `fromDate`/`toDate` (`YYYY-MM-DD`, either bound optional), and `bioguideId` (case-insensitive, works across all four collections); `sort` is `relevance` (default) or `newest`; `limit` 1–100 (default 20)
- Paging uses opaque `cursor` / `pagination.nextCursor`, bound to the query, filters, and sort (tampered or mismatched cursors fail `invalid_cursor`; omitted on the final page)
- Results carry no text snippets — each hit returns `collectionCode`, `packageId`, optional `granuleId`, `title`, `dateIssued`, and parsed Congress.gov chaining identifiers (`congress`, `billType`, `billNumber`, `textVersionCode` for `congressgov_bill_lookup` `content`; `date` + `granuleId` for `congressgov_daily_record` `content`; `congress`, `reportType`, `reportNumber`, `part` for `congressgov_committee_reports` `content`; `congress`, `chamber`, `jacketNumber` for `congressgov_hearings` `content`). CRS reports and bill summaries are not indexed on GovInfo

---

### `congressgov_search_bills` <sub>tool</sub>

- `query` searches bill titles and CRS summaries: words AND together, `"two words"` is an exact phrase, `word*` a prefix, `-word` or `NOT word` excludes, `A OR B` takes either, and `( )` groups terms; only uppercase `AND`/`OR`/`NOT` are operators. Typographic and fullwidth double quotes behave like `"`, and leading Unicode dashes or minus signs behave like `-` (unmatched and exclusion notices still report canonical `"` and `-`). Groups that hold `OR` or an exclusion, or are excluded, nest up to 10 levels deep; a group around a single term or group never counts. An unmatched `(`, `)`, or `"` is ignored with a notice; a query left with no term to search for, with an operator missing a term, or nested past that limit fails `invalid_query`
- At most 64 words of `query` are searched, every repeat counted, as if the query ended at the 64th; a notice counts the words left out
- A search that excluded anything says so in a notice, whatever it found: `NOT` was read as an exclusion (quote it, `"NOT"`, to search for the word), or a `-` at the start of a word was (join it to the word before, `covid-19`, to search for a hyphenated term)
- Results are narrowed by `congress`, `billType`, and `originChamber` (`House` or `Senate`), the last two in any letter case; `limit` 1–100, `offset` pagination
- BM25-ranked rows carry `billId` plus `congress`/`billType`/`billNumber` for `congressgov_bill_lookup`, and a `summaryPreview`; policy area and full bill text are not indexed
- Every response names the searchable congresses in `mirroredCongresses`, and includes optional `mirrorSyncedAt` (ISO 8601 UTC timestamp of the last completed sync, preserved across running or failed refreshes and omitted while not ready); each row's `latestActionDate` and `latestActionText` are as of `mirrorSyncedAt`, a notice flags any `mirroredCongresses` entry not covered by the last completed sync's checkpoint, and a `congress` outside `mirroredCongresses` returns an empty result with a notice pointing at `congressgov_bill_lookup`
- Listed only when `CONGRESS_MIRROR_ENABLED=true`; until `bun run mirror:init` builds the index, it returns an empty result with a notice

---

### `congress://current` <sub>resource</sub>

- Current congress number, session dates, and chamber info, the baseline for other queries
- Cached publicly for 1 hour

---

### `congress://bill-types` <sub>resource</sub>

- The 8 bill type codes (`hr`, `s`, `hjres`, `sjres`, `hconres`, `sconres`, `hres`, `sres`) with description, chamber, and an example citation
- Static, with no upstream call; cached publicly for 24 hours

---

### `congress://member/{bioguideId}` <sub>resource</sub>

- `bioguideId` is one letter and 6 digits (e.g. `P000197`), in any letter case
- Returns the member profile: name, state, party, terms, leadership, office, legislation counts

---

### `congress://bill/{congress}/{billType}/{billNumber}` <sub>resource</sub>

- `congress` and `billNumber` are positive integers; `billType` is one of the 8 bill type codes, in any letter case (`HR`, as bill rows carry it, reads like `hr`)
- Returns bill detail: sponsor, status, policy area, committees, latest action

---

### `congress://committee/{committeeCode}` <sub>resource</sub>

- `committeeCode` is any committee `systemCode`, letters and digits in any letter case (e.g. `hsju00`, `n79043125`); the code's prefix chamber is read first, and the committee roster supplies the chamber when the prefix names none or one that doesn't hold the code
- Returns committee detail: name, the chamber it was read in, subcommittees, history, legislation counts

---

### `congressgov_bill_analysis` <sub>prompt</sub>

- Arguments: `congress`, `billType`, and `billNumber`, all required
- Returns one user message framing a seven-part analysis, from summary to outlook, with the tools to call for each part

---

### `congressgov_legislative_research` <sub>prompt</sub>

- Arguments: `topic` required; `congress` optional, defaulting to the current congress
- Topical discovery always starts with `congressgov_search_documents` across `BILLS`, `CREC`, `CRPT`, and `CHRG`; when `CONGRESS_MIRROR_ENABLED=true`, the plan also incorporates `congressgov_search_bills` for CRS summary coverage (CRS reports remain outside both search indexes)

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

Congress.gov-specific:

- Type-safe client for the Congress.gov REST API v3, an isolated GovInfo (`api.govinfo.gov`) client for always-on full-text document search (`BILLS`, `CREC`, `CRPT`, `CHRG`) and printed hearing titles/issue dates, an official chamber XML committee roster client (House Clerk `MemberData.xml` and Senate `cvc_member_data.xml`) for current committee rosters and member assignments, and a client for the Senate's LIS XML feed that backs Senate roll votes, with Voteview's published per-congress CSV files providing Senate fallback, House `list` question/title enrichment, cross-chamber `list` member positions and `againstParty` filtering, and Senate `bioguideId`/DW-NOMINATE enrichment
- The Congress.gov API itself has no keyword search, so domain tools browse by congress, type, date range, chamber, state, and district (with client-side `filter` on member names, committee names, and printed hearing titles) while `congressgov_search_documents` provides always-on full-text search via GovInfo across bill texts, floor debates, committee reports, and hearings; `fromDateTime`/`toDateTime` on the seven date tools accept plain `YYYY-MM-DD` (expanded to `T00:00:00Z` / `T23:59:59Z`) or UTC date-time; list operations page with `limit` 1–250 (default 20; 1–100 on search tools) and `offset` (or opaque `cursor` on `congressgov_search_documents`)
- `content` on bill text, amendment text, committee reports, printed hearings, Record articles, and CRS reports reads a document in a `characterOffset`/`characterLimit` window (1–100,000 characters, default 25,000; `congressgov_bill_lookup` omits a schema default because `summaries` uses 5,000 without `versionCode`), fetched only from `www.congress.gov` under a 25 MB ceiling; bill text, committee reports, and Record articles take `format` `text` (default) or `xml`, a CRS report is always read as its HTML version, and an amendment is read as the HTML of its Congressional Record page. A document longer than one window (up to 16 MB) is downloaded once and its later windows are served from a 10-minute in-memory cache
- Each tool call or resource read gets 50 seconds for all of its upstream requests across Congress.gov, Senate LIS/Voteview, official House/Senate XML committee rosters, `www.congress.gov`, and GovInfo, retries and backoff included, whether it makes one request or chains several (a `content` call's metadata lookup and document fetch, a committee name resolved against the committee roster, or a filtered `congressgov_hearings` `list` walking Congress.gov and GovInfo concurrently). A stalled upstream ends the call before the 60-second default timeout of MCP clients: `upstream_timeout` when a Congress.gov, document, or GovInfo request times out or the 50-second budget expires, and `upstream_error` when an upstream returns an error or a Senate vote or `bioguideId`-filtered roster cannot be read from Senate LIS or Voteview (HTTP 429 from Congress.gov, Voteview, or GovInfo returns `rate_limited` with numeric `retryAfter` when supplied)
- Optional API key from [api.data.gov](https://api.data.gov/signup/): sent to Congress.gov (fallbacks: `DEMO_KEY` 30 requests/hour and 50/day per IP; registered keys 5,000/hour; upstream hourly quota headers take precedence) and to GovInfo (`api.govinfo.gov`) for document search and printed hearing titles under a separate quota (`DEMO_KEY` 10/hour; response headers govern registered keys, documented up to 36,000/hour for GovInfo keys)
- Opt-in local SQLite FTS5 mirror (`CONGRESS_MIRROR_ENABLED`) adds keyword search over bill titles and CRS summaries

Agent-friendly output:

- On document `content`, `find` runs a case- and accent-insensitive folded search of the extracted text from `characterOffset`: whitespace runs (including line breaks) collapse to one space, line-break whitespace beside a dash is dropped before collapsing dash runs to one dash, and quote, apostrophe, and backtick runs collapse to one quote mark. Returned text and offsets stay in original UTF-16 code units. Inline `[[Page ...]]` markers stay intact (phrases crossing one do not match), and a `find` value that folds to empty (such as combining marks alone) is rejected with `InvalidParams` before any upstream call. A match returns its absolute offset and a window. A miss returns `found: false` and the document length. Omit `find` to continue reading the text from `nextOffset`.
- Positive requests above a page or character limit use the supported maximum. The response notice gives the applied limit when the operation consumes it.
- Every list response carries `effectiveQuery` and `totalCount`, with a `notice` when nothing matched
- `list` refuses an identity field (member `bioguideId`, law `lawNumber`, committee `committeeCode` with a committee name pointed at `filter`, nomination `nominationNumber`, committee report `part`, hearing `jacketNumber`, Record `date`, `granuleId`, and `issueNumber`, nomination `ordinal`, and `billNumber`, `amendmentNumber`, `voteNumber`, `reportNumber`, `volumeNumber`) with an `incompatible_identity` error that names the operation to use instead
- Inputs an operation doesn't use are served with a notice naming them as ignored; a member's sponsored and cosponsored legislation and a committee's bills, reports, and nominations span every congress
- `content` returns `offset`, `truncated`, and `nextOffset`, so walking a multi-megabyte bill never skips or repeats a character
- Typed failures (`document_unavailable`, `format_unavailable`, `document_fetch_failed`, `document_too_large`, `offset_past_end`, `incompatible_identity`, `missing_identity`, `missing_scope`, `invalid_date_range`, `conflicting_identity`, `incompatible_chamber`, `invalid_filter`, `ambiguous_date`, `invalid_query`, `invalid_cursor`, `not_found`, `rate_limited`, `invalid_request`, `api_key_rejected`, `upstream_error`, `upstream_timeout`), each with a recovery hint; the Congress.gov-backed resources (`congress://current`, bill, member, committee) carry the same `reason`, `retryable`, and recovery hint on their errors

## Getting started

Connect to the hosted instance:

```sh
claude mcp add --transport http congressgov-mcp-server https://congressgov.caseyjhand.com/mcp
```

Or run it locally:

```sh
claude mcp add congressgov-mcp-server -- npx -y @cyanheads/congressgov-mcp-server
```

For other clients, add this to the MCP config file:

```json
{
  "mcpServers": {
    "congressgov-mcp-server": {
      "command": "npx",
      "args": ["-y", "@cyanheads/congressgov-mcp-server"]
    }
  }
}
```

Optional: set `CONGRESS_API_KEY` to a free [api.data.gov key](https://api.data.gov/signup/) — sent to Congress.gov (5,000 requests/hour instead of the demo key's 30/hour and 50/day per IP) and to GovInfo (`api.govinfo.gov`) for document search and printed hearing titles under a separate quota (`DEMO_KEY` 10/hour; response headers govern registered keys, documented up to 36,000/hour for GovInfo keys). For Docker or a source build, see [Running the server](#running-the-server).

## Configuration

| Variable | Description | Default |
|:---|:---|:---|
| `CONGRESS_API_KEY` | Optional API key from [api.data.gov](https://api.data.gov/signup/). Sent to Congress.gov (fallbacks: DEMO_KEY 30/hour and 50/day per IP; registered key 5,000/hour; upstream hourly quota headers take precedence) and to GovInfo (api.govinfo.gov) for document search and printed hearing titles under a separate quota (DEMO_KEY 10/hour; response headers govern registered keys, documented up to 36,000/hour for GovInfo keys). | `DEMO_KEY` |
| `CONGRESS_API_BASE_URL` | Congress.gov API base URL. | `https://api.congress.gov/v3` |
| `CONGRESS_MIRROR_ENABLED` | Enable the local bill search mirror and the `congressgov_search_bills` tool. | `false` |
| `CONGRESS_MIRROR_PATH` | Filesystem path to the SQLite mirror index. | `.mirror/bills.sqlite3` |
| `CONGRESS_MIRROR_REFRESH_CRON` | Cron schedule for the in-process mirror refresh (HTTP transport only). Unset means running `mirror:refresh` yourself. | — |
| `CONGRESS_MIRROR_CONGRESSES` | Comma-separated congress numbers to mirror (e.g. `118,119`). | current congress + 1 prior |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_PORT` | HTTP server port. | `3010` |
| `MCP_SESSION_MODE` | HTTP session mode: `stateless`, `stateful`, or `auto`; `auto` resolves to `stateful`. | `stateless` |
| `MCP_AUTH_MODE` | Authentication: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_LOG_LEVEL` | Log level (`debug`, `info`, `notice`, `warning`, `error`, etc.). | `info` |
| `LOGS_DIR` | Directory for log files (Node.js only). | `<project-root>/logs` |
| `OTEL_ENABLED` | Enable [OpenTelemetry](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry). | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to reporting tool-call counts, failure types, and latency. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Base OTLP endpoint for traces and metrics. | — |
| `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` | Explicit OTLP logs endpoint; the base endpoint does not enable log export. | — |
| `LOG_TOOL_FAILURE_PAYLOADS` | Log failed-call input and output with key-based redaction; secrets inside free-form values are not redacted. | `false` |
| `LOG_TOOL_FAILURE_PAYLOAD_MAX_BYTES` | Maximum bytes per failed-call input or output record. | `16384` |

See [`.env.example`](./.env.example) for the full list of optional overrides.

### Usage reports

Usage reports are **off by default**. Set `MCP_USAGE_REPORTING=true` to opt in. Any `DO_NOT_TRACK` value other than `0`, `false`, `no`, or `off` keeps reports off.

When enabled, the server sends a daily report and a shutdown report to `https://telemetry.cyanheads.com/v1/reports` with tool-call counts, failure types, latency, server and runtime versions, OS, and CPU architecture. The report identifies the installation by a keyed hash of a random ID and omits argument values, results, error messages, environment values, and hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports)

## Running the server

Requires [Bun v1.5.0](https://bun.sh/) or higher (or Node.js v24+).

```sh
git clone https://github.com/cyanheads/congressgov-mcp-server.git
cd congressgov-mcp-server && bun install
cp .env.example .env
# Optionally set CONGRESS_API_KEY and the mirror variables in .env.
```

### Local development

- **Build and run the production version:**

  ```sh
  bun run rebuild
  bun run start:http   # or start:stdio
  ```

- **Build the bill search mirror** (with `CONGRESS_MIRROR_ENABLED=true`). The mirror CLI compiles with the server into `dist/cli/`, so build the checkout first:

  ```sh
  bun run build
  bun run mirror:init      # full build
  bun run mirror:refresh   # incremental refresh
  bun run mirror:verify    # readiness and integrity check
  ```

  From an npm install, run the same compiled files under Bun or Node, with the environment variables the server reads:

  ```sh
  bun node_modules/@cyanheads/congressgov-mcp-server/dist/cli/mirror-init.js
  node node_modules/@cyanheads/congressgov-mcp-server/dist/cli/mirror-verify.js
  ```

  `mirror-init.js`, `mirror-refresh.js`, and `mirror-verify.js` sit side by side in `dist/cli/`.

- **Run checks and tests:**

  ```sh
  bun run devcheck   # Lint, format, typecheck, security
  bun run test       # Vitest test suite
  bun run lint:mcp   # Validate MCP definitions against spec
  ```

### Docker

```sh
docker run --rm -e CONGRESS_API_KEY=your-api-key -p 3010:3010 ghcr.io/cyanheads/congressgov-mcp-server:latest
```

The image defaults to HTTP transport, stateless session mode, and logs to `/var/log/congressgov-mcp-server`. For stdio, use `docker run -i --rm -e MCP_TRANSPORT_TYPE=stdio ghcr.io/cyanheads/congressgov-mcp-server:latest`. To build locally, run `docker build -t congressgov-mcp-server .`; OpenTelemetry peer dependencies are installed by default, with `--build-arg OTEL_ENABLED=false` to omit them. The image carries the compiled mirror CLI, so `docker exec <container> bun run mirror:init` builds the index in place.

## Project structure

| Directory | Purpose |
|:---|:---|
| `src/index.ts` | `createApp()` entry point: registers tools, resources, and prompts, inits services, and schedules the mirror refresh. |
| `skills/` | Published legislative research guide for agents calling the server. |
| `src/config/` | Server-specific environment variable parsing and validation with Zod. |
| `src/mcp-server/tools/` | Tool definitions (`definitions/*.tool.ts`) plus shared input, formatting, and summary-window helpers. |
| `src/mcp-server/resources/definitions/` | Resource definitions (`*.resource.ts`). |
| `src/mcp-server/prompts/definitions/` | Prompt definitions (`*.prompt.ts`). |
| `src/services/call-budget.ts` | The 50-second budget and numeric `Retry-After` extraction shared across all five HTTP services. |
| `src/services/committee-membership/` | Official House Clerk `MemberData.xml` and Senate `cvc_member_data.xml` committee roster client (1 h / 4 MiB `BoundedCache`). |
| `src/services/congress-api/` | Congress.gov API client (auth, pagination, rate limiting) and cached committee, member, and hearing rosters. |
| `src/services/congress-documents/` | Bounded document-text fetch: host allowlist, byte ceiling, character window, folded streaming search, and a 10-minute cache of document bodies. |
| `src/services/congress-mirror/` | Local SQLite FTS5 bill-search mirror: ingest, normalize, schema. |
| `src/services/govinfo/` | Isolated GovInfo client for always-on full-text document search (`BILLS`/`CREC`/`CRPT`/`CHRG`) and `CHRG` hearing title enrichment. |
| `src/services/senate-lis/` | Senate LIS XML client for Senate roll call votes, plus shared Voteview CSV source for Senate fallback, House `list` questions/titles, cross-chamber `list` positions/`againstParty`, and Senate member enrichment. |
| `src/utils/` | HTML/XML character-reference decoding, congress-number arithmetic, and shared Unicode text normalization. |
| `src/cli/` | The `mirror:init` / `mirror:refresh` / `mirror:verify` CLI, compiled to `dist/cli/`. |
| `scripts/` | Build, devcheck, and release tooling. |
| `tests/` | Unit and integration tests, mirroring the `src/` structure. |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for request-scoped logging, `ctx.state` for tenant-scoped storage
- All tools are read-only, with `readOnlyHint: true` and `idempotentHint: true` annotations
- Wrap external API calls: validate raw → normalize to a domain type → return the output schema; never fabricate missing fields

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

Apache-2.0 — see [LICENSE](./LICENSE) for details.
