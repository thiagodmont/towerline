---
version: 1
slug: "app-home-page-tsx"
primary_target: "app/(home)/page.tsx"
related_targets: ["app/docs","app/why"]
---

# Surface brief: towerline.dev home (and the world the docs inherit)

- Scope: `app/(home)/page.tsx` (home, Persuade), `app/why` (Read, long form), docs under `app/docs` (Read, Fumadocs, inherits the world quietly).
- Audience: developers running several projects and coding agents on one laptop (PRODUCT.md › Users). Arriving from a LinkedIn post.
- Job: understand "one queue, any machine" in seconds, copy the install command, open the quickstart.
- Proof: no real numbers yet (PRODUCT.md › Evidence). Example queues are labelled as examples. The PLAN's 13-minute pre-push story is the one real case.
- Must feel wrong if: SaaS sales page; dry manual. Craft bar: Stripe docs, Bun and Deno sites.
- Constraints: static export, no server; WCAG 2.2 AA; colour never alone (every line and branch carries its name).

## Direction contract

THESIS: The page is one transit route. Project lines merge into a single black queue line that runs down the whole page; every section is a station on it, and at the end it branches into the four machines. Refuses the dark terminal-with-glow launch page and the SaaS sales page.

OWN-WORLD: White ground; a 40px black queue line as the spine; project lines in violet, magenta and teal entering from the left edge; target branches in yellow (local), blue (GitHub), green (Instabox), vermilion (Boat), each always labelled. Stations are white discs with thick black rings. Archivo 900 for display, Archivo for text; Overpass Mono only for commands, job data and numbers. Square corners, 2-3px black rules, black command blocks with a yellow Copy cap. No shadows, no gradients, no rounded cards.

STORY: The visitor reads the promise and copies `brew install` in the first viewport. Riding the line: Why (two test suites colliding on one laptop; CI minutes running out), How it works (a job waits for a slot and runs on the first target with room; its result posts on the pull request), See it (menu bar, `towerline ls`, dashboard), Add it to your project (three steps), the four branches (where jobs can run), end of the line (quickstart, docs, GitHub). They leave having installed it or opened the quickstart.

FIRST VIEWPORT: Nav across the top (wordmark left; Why, Docs, Changelog, GitHub right). Left quarter: three example project lines enter from the page edge, labelled, and merge at an interchange disc into the black queue line, which drops below the fold. Right of the line: the H1 at up to 6rem in Archivo 900 on three lines, a lede under 65ch, the install command block with Copy as the primary action, and a quieter "Read the quickstart" link. The first station's name shows at the fold.

FORM: grounded "One line down the page", safer lineup position 2 of 3 (round 3), seed:220c470d5274abb0. Signature interaction: as the visitor scrolls, black job markers travel down the queue line from station to station, and at the end take the four branches; static under reduced motion. Mobile: the line moves to a narrow left rail, content to its right.

FINISH: "unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance"

## Open decisions

- Logo or wordmark: none exists; the wordmark is set in Archivo 900 until one is made.
- Docs: Fumadocs layout restyled into this world (white, Archivo, the sidebar as a thin line with a station disc on the current page).
