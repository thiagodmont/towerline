---
name: Towerline
description: One queue for every project's CI jobs, drawn as a transit route on white.
colors:
  ink: "#111111"
  paper: "#ffffff"
  quiet: "#4d4d4d"
  rule: "#e4e4e0"
  wash: "#f5f5f2"
  line-web: "#8e44ad"
  line-api: "#d81b60"
  line-agent: "#00879a"
  local: "#f2b90f"
  github: "#3a6fd8"
  instabox: "#2e9e62"
  boat: "#e0522b"
typography:
  display:
    fontFamily: "Archivo, ui-sans-serif, system-ui, sans-serif"
    fontSize: "6rem"
    fontWeight: 850
    lineHeight: 0.9
    letterSpacing: "-0.035em"
  headline:
    fontFamily: "Archivo, ui-sans-serif, system-ui, sans-serif"
    fontSize: "4rem"
    fontWeight: 850
    lineHeight: 0.98
    letterSpacing: "-0.035em"
  title:
    fontFamily: "Archivo, ui-sans-serif, system-ui, sans-serif"
    fontSize: "1.25rem"
    fontWeight: 800
    lineHeight: 1.4
  body:
    fontFamily: "Archivo, ui-sans-serif, system-ui, sans-serif"
    fontSize: "1.125rem"
    fontWeight: 400
    lineHeight: 1.625
  line-label:
    fontFamily: "Archivo, ui-sans-serif, system-ui, sans-serif"
    fontSize: "0.75rem"
    fontWeight: 800
    lineHeight: 1
    letterSpacing: "0.06em"
  mono:
    fontFamily: "Overpass Mono, ui-monospace, SFMono-Regular, Menlo, monospace"
    fontSize: "0.9rem"
    fontWeight: 400
    lineHeight: 1.625
rounded:
  none: "0"
  full: "9999px"
spacing:
  gutter-sm: "20px"
  gutter-md: "32px"
  gutter-xl: "56px"
  line-x: "18rem"
  line-w: "40px"
  content-inset: "5.5rem"
  station-top: "72px"
  station-bottom: "112px"
components:
  install-command:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.paper}"
    typography: "{typography.mono}"
    rounded: "{rounded.none}"
    padding: "14px 20px"
  install-copy:
    backgroundColor: "{colors.local}"
    textColor: "{colors.ink}"
    rounded: "{rounded.none}"
    padding: "0 20px"
  install-copy-hover:
    backgroundColor: "#ffcd2e"
  install-copy-on-yellow:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.ink}"
    rounded: "{rounded.none}"
  install-copy-on-yellow-hover:
    backgroundColor: "{colors.wash}"
  terminal:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.paper}"
    typography: "{typography.mono}"
    rounded: "{rounded.none}"
    padding: "16px"
  code-inline:
    backgroundColor: "{colors.wash}"
    textColor: "{colors.ink}"
    rounded: "{rounded.none}"
    padding: "2px 6px"
  button-outline:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.ink}"
    rounded: "{rounded.none}"
    padding: "6px 12px"
  button-outline-hover:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.paper}"
  station-disc:
    backgroundColor: "{colors.paper}"
    rounded: "{rounded.full}"
    size: "48px"
  job-marker:
    backgroundColor: "{colors.ink}"
    rounded: "{rounded.full}"
    width: "34px"
    height: "96px"
  job-marker-running:
    backgroundColor: "{colors.local}"
---

# Design System: Towerline

## Overview

**Creative North Star: "One Line Down the Page"**

Every page is a stretch of one transit route. A thick black queue line runs down the left of the page; projects enter it from the page's edge on coloured lines and merge at an interchange; each section is a station, a white disc ringed in black, sitting on the line; at the end the line branches into the four places a job can run, each branch in its own colour and always named in words. The docs sidebar is the same line, thin, with a station on the page you're on. The drawing is the brand: there is no logo beyond the wordmark, which is the name beside a station on a short piece of line.

Everything else stays out of the drawing's way. White ground, near-black ink, square corners, 2 to 3px black rules, black command blocks with a yellow Copy cap. Type is one family, Archivo, set very heavy and tight for headings and plain for reading; Overpass Mono speaks only for the machine (commands, file names, job data, version numbers). There are no shadows, no gradients, no rounded boxes, no dark terminal-with-glow hero and nothing that reads as a SaaS sales page.

The page reads like the README: short declarative sentences, the real command first, examples labelled as examples.

**Key Characteristics:**

- A black queue line (14px mobile, 28px tablet, 40px desktop) is the spine of the home page and the Why page.
- Stations are full circles: white fill, thick black ring. Everything that is not a station, marker or status dot has square corners.
- Seven saturated route colours, each bound to one named thing; neutral ink, paper and two greys for everything else.
- Archivo at weight 850 and -0.035em for display; Archivo 400 at 1.125rem / 1.625 for reading.
- Flat: depth comes from black rules and the black-on-white contrast, never from shadow.

## Colors

A white sheet with black ink and the saturated, flat colours of a transit map, each colour meaning exactly one thing.

### Primary

- **Queue Ink** (#111111): the queue line, station rings, rules, headings and body text, command and terminal blocks, the docs' primary. The page's one structural colour.
- **Signal Yellow** (#f2b90f): the Local target's branch, and the site's one action colour: the Copy cap on the install command, the `$` prompt in command blocks, text selection, the running job marker's fill, and the closing "Try it" band.

### Secondary (route colours)

- **Web Violet** (#8e44ad), **API Magenta** (#d81b60), **Agent Teal** (#00879a): the three example project lines entering the queue. Only on those lines and their name swatches.
- **GitHub Blue** (#3a6fd8): the GitHub branch, and the focus ring (and Fumadocs' ring); on the Signal Yellow band the ring turns ink.
- **Instabox Green** (#2e9e62), **Boat Vermilion** (#e0522b): the Instabox and Boat branches only.

### Neutral

- **Paper** (#ffffff): the ground everywhere, station fills, the docs' background (light only; no theme switch).
- **Quiet Grey** (#4d4d4d): secondary text, captions, the target's "what" line, job state lines; also Fumadocs' muted foreground.
- **Rule Grey** (#e4e4e0): 1px hairlines inside components (the menu-bar example's divider, inline-code borders in docs prose, Fumadocs borders).
- **Wash** (#f5f5f2): inline code ground, hover on the paper Copy cap, Fumadocs' muted and accent surfaces.

### Named Rules

**The Named Line Rule.** A colour never stands alone: every project line carries its name beside it, every branch sits under its target's name and description. If you remove the colour, the page must still say which line is which.

**The One Meaning Rule.** Each route colour belongs to one thing. Violet, magenta, teal, green and vermilion appear only on their own line or branch. Yellow is Local and the action colour; blue is GitHub and focus. Nothing else gets a colour.

## Typography

**Display Font:** Archivo (variable, with the width axis), fallback ui-sans-serif, system-ui. Set at weight 850 with -0.035em tracking through the `.font-display` class: dense, black, signage-like.
**Body Font:** Archivo, the same family at 400 to 600: plain, open, readable at 1.125rem.
**Mono Font:** Overpass Mono, fallback ui-monospace, SFMono-Regular, Menlo. The machine's voice: commands, file names, terminal output, job names and numbers.

### Hierarchy

- **Display** (850, 3.1rem mobile → 4.25 → 5.25 → 6rem desktop, line-height 0.9, -0.035em, max 13ch, balanced): the home H1 only. The Why H1 runs 3 → 4.5 → 5.5rem at 0.92; the Changelog H1 3 → 4.5rem.
- **Headline** (850, 2.25rem → 3.25 → 4rem, line-height 0.98, max 18ch, balanced): station headings on the home page. Why-page parts use 2 → 2.75rem at 1.0; changelog releases 2rem at 1.0 under a 3px black rule.
- **Title** (800, 1.25rem): step and principle titles, each under a 3px black top rule; target names at 1.5rem.
- **Body** (400, 1.125rem, line-height 1.625, measure 60 to 64ch): all running text. The lede under an H1 is 1.25rem.
- **Line Label** (800, 0.75rem to 0.875rem, uppercase, +0.06em): the names written beside the project lines, and nowhere else. It is the map's own lettering, not a heading style.
- **Mono** (400, 0.85rem to 0.9rem in terminals, 0.95rem to 1.125rem in the install command, 0.875rem for meta such as `v0.13.0 · macOS and Linux · MIT` with tabular figures).

### Named Rules

**The Machine Voice Rule.** Monospace is for what a machine reads or prints: commands, file paths, terminal output, job names, versions and counts. Headings, labels and prose are never mono.

## Layout

The home page is laid out against the queue line, not a centred container. The line sits at `--line-x` from the page's left edge (2.25rem below 768px, 8.5rem from 768px, 18rem from 1280px) and is `--line-w` wide (14px, 28px, 40px). Content starts to the right of it at `line-x + 2.25rem`, `+ 4rem` (768px) and `+ 5.5rem` (1280px), and runs to a right gutter of 20px (32px from 640px). The Why and Changelog pages keep the same left inset at 1280px so every page lines up with the route; Why draws the line itself at 1280px and up.

- **Sections are stations:** 64px top padding (72px from 768px), 80px bottom (112px from 768px); the station disc is centred on the line at 4.6rem (5.4rem from 768px), level with the heading.
- **Heading to content:** 32px (40px from 768px). Paragraphs are separated by 20px.
- **Grids:** three steps side by side from 1024px; add-to-project steps as a 0.75fr / 1.25fr text/code pair from 1024px; targets as a 14rem / text / link row from 768px. Content max width 64rem.
- **Site chrome:** nav and footer gutters of 20px, 32px and 56px (640px, 1280px).
- **Breakpoints:** 640px, 768px, 1024px, 1280px (Tailwind's defaults; the line moves at 768px and 1280px).
- **Mobile:** the line becomes a narrow left rail; below 768px the three project lines (web, api, agent) merge as a small drawing above the H1 with a named legend beside it; from 768px each line carries its name above it.

## Elevation & Depth

Flat. No authored element casts a shadow or uses a gradient. Separation comes from black: 3px rules above steps, principles, the footer and changelog releases; 2px and 3px black borders on outlined controls and the menu-bar example; solid black command blocks against white paper. The only stacking is literal: station discs and markers sit over the line (z-index), and the nav sits over the drawing.

### Named Rules

**The Ink Not Shadow Rule.** If something needs to stand apart, give it a black rule or a black ground, never a shadow, blur or glow.

## Shapes

Two shapes only. Boxes have square corners: the theme's radii (`--radius-xs` through `--radius-4xl` and Fumadocs' `--radius-fd`) are all 0, so every control, code block, search field and figure is square. Circles are reserved for the transit drawing: station discs (white fill, black ring 5 to 8px), the interchange, the terminal stations at the end of each branch, the job capsules on the lines, and the 12px status dots in the menu-bar example. Lines are plain bars, horizontal or vertical, joined to the interchange at 45 degrees.

### Named Rules

**The Square Box Rule.** A rectangle never gets a radius. Only stations, markers and status dots are round, because they are the drawing.

## Components

### Install Command (signature)

The page's primary action: the real install command as a black block with a yellow Copy cap.

- **Shape:** two square cells side by side, no gap, no radius.
- **Command cell:** Queue Ink ground, Paper text, Overpass Mono 0.95rem (1.125rem from 640px), padding 14px 16px (20px sides from 640px); a Signal Yellow `$` that can't be selected; breaks after each `/` on narrow screens.
- **Copy cap:** Signal Yellow ground, ink text, semibold; hover `#ffcd2e`; active nudges down 1px. On the yellow closing band it turns Paper with a 3px black border (no left border) and Wash on hover.
- **State:** the label reads "Copied" for 2 seconds after a copy, announced politely.

### Terminal

A black block for commands, config and output.

- Queue Ink ground, Paper text, Overpass Mono 0.85rem (0.9rem from 768px), line-height 1.625, 16px padding, scrolls sideways rather than wrapping.
- Optional title bar with the file name: mono 0.75rem, `#bdbdbd` on ink, 1px `#333` divider. A prompt line starts with a Signal Yellow `$`.

### Inline Code

Wash ground, mono at 0.88em, 2px 6px padding, no radius; breaks anywhere. In docs prose it also takes a 1px Rule Grey border.

### Outlined Button

The GitHub link in the nav: 2px black border, ink text, semibold, 6px 12px; hover inverts to ink ground, paper text. The docs search field takes the same 2px black border on paper.

### Navigation

Wordmark at left (Archivo 850, 1.375rem, with its station-on-a-line mark), then Why, Docs, Changelog as semibold ink links that underline on hover, then the outlined GitHub button. A 3px black rule under it on inner pages. Changelog hides below 640px.

### Station Disc

A white circle with a thick black ring, centred on the queue line: 28px with a 5px ring on mobile, 40px with 7px from 768px, 48px from 1280px; the interchange and Why-page stations are larger (56px, 8px ring).

### Job Marker (signature)

A tall capsule riding inside the queue line: 96px tall, the line's width minus 6px (34px), with a 4px ring. Waiting, it is ink with a Paper ring, a car on the black line ("waiting, 2nd in line", "waiting, 1st in line"); from "running on local" it turns Signal Yellow with an ink ring, and "passed on local" is its last state. The fill changes over 500ms. It is shown from 1280px only, starts 9rem down the stations, sticks at 58% of the viewport while the visitor scrolls, and draws under the station discs, which pass over it. It is always labelled at its left: the job name in mono bold, its state in Quiet Grey. Small ink capsules also ride the three project lines into the interchange (a 7s loop).

### Branch

A target row: name (800, 1.5rem) over its "what" line in Quiet Grey, a sentence, and a "docs" link; under it a bar in the target's colour runs from the queue line to a terminal station at the right edge. The queue line stops at the last branch with a black station. The Local branch carries the finished job: an ink capsule with a 3px Paper ring on the yellow bar, labelled under the line "web › e2e passed here" (the job name in mono bold, the words in Archivo, Quiet Grey).

### Docs Sidebar

Fumadocs, restyled into the world: each group of pages is a 3px black stretch of line; the current page is bold ink with a white station disc (0.95rem, 3px black ring) on the line, and no background fill. Links to the rest of the site (Why, Changelog, home) sit off the line.

### Links in Text

Underlined, 2px thick, offset 0.2em, semibold when they stand alone. On paper the underline turns Signal Yellow on hover; on the Signal Yellow band it turns ink and thickens to 4px instead.

### Lists

Steps and sequences in prose are plain numbered lists (bold decimal markers, 24px indent, 12px between items), with no side rule.

## Do's and Don'ts

### Do:

- **Do** draw new pages on the route: content inset from `--line-x`, sections as stations with a white disc and black ring level with the heading.
- **Do** name every coloured line or branch in words beside it (The Named Line Rule).
- **Do** keep box corners at 0 and reserve full circles for stations, markers and status dots.
- **Do** use Signal Yellow (#f2b90f) for the one primary action on a page, and Queue Ink (#111111) blocks for commands.
- **Do** set headings in Archivo 850 at -0.035em with balanced wrapping, and reading text at 1.125rem / 1.625 within 64ch.
- **Do** keep focus rings and hover underlines visible on every ground: blue on paper, ink on Signal Yellow.
- **Do** separate with 3px black rules (or 1px Rule Grey hairlines inside a component).
- **Do** keep every animation still under reduced motion: riders stop on the line, the marker stops changing.

### Don't:

- **Don't** use a shadow, gradient, blur or glow anywhere.
- **Don't** round a rectangle: no rounded cards, buttons, inputs or code blocks.
- **Don't** put violet, magenta, teal, green or vermilion on anything but their own line or branch, and don't introduce an eighth colour.
- **Don't** use colour as the only signal of which line, target or state something is.
- **Don't** set headings, labels or prose in mono, or commands in the sans.
- **Don't** use the uppercase tracked Line Label style for anything but names written beside a line.
- **Don't** build a dark terminal-with-glow hero or a SaaS sales page: no testimonials, logo walls, pricing tables or invented numbers.
- **Don't** add a dark theme to the docs; the world is white.
