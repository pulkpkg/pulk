---
name: html-report
description: Create an HTML evidence report and open it through the pulk portless server.
user-invocable: true
model: claude-haiku-4-5
effort: low
metadata:
  internal: true
---

# HTML report

Turn supplied evidence into one self-contained HTML report. Keep the work scoped to the report; app scaffolding and design research are unnecessary.

## Build

1. Write `index.html` with inline CSS and only the JavaScript the reader needs.
2. Use `pulkReportPath(scriptName)` from the [report-path helpers](../../../../../../.pulk/scripts/spend/report/path.mts). This places the page under the shared runtime reports directory.
3. Preserve sources, dates, units, and limits. Label observations **Measured**, modeled values **Estimated**, and desired values **Target**. Mark missing evidence **Unknown** and omit empty sections.
4. Use semantic headings and tables, readable contrast, visible keyboard focus, and a layout that fits narrow screens. Escape supplied text before inserting it into HTML.
5. Reuse [Pulk product styling](../designing-interfaces/references/pulk-product-styling.md). Use its tokens and treatments instead of adding a palette.
6. Edit report copy with the [prose skill](../prose/SKILL.md).
7. Apply [modern-web-guidance](../modern-web-guidance/SKILL.md) and [Chrome Modern Web Guidance](https://developer.chrome.com/docs/modern-web-guidance/):
   - **Color scheme & `light-dark()`**: Declare `<meta name="color-scheme" content="dark light"/>` and `:root { color-scheme: light dark }`, and define `<color>` tokens once with `light-dark(lightColor, darkColor)` instead of duplicating light/dark token blocks (keep non-color values like `url(...)` outside `light-dark()`).
   - **Disclosures (`<details>`)**: Style native `<details>` disclosures with `::details-content` and `:root { interpolate-size: allow-keywords }` rather than hardcoded pixel `position: absolute` offsets.
   - **Popovers, anchor positioning & discrete transitions**: Build floating filter menus with `popover="auto"` + `popovertarget` (native top-layer promotion and light-dismiss without `<details>`-as-dropdown hacks or manual `click`/`Escape` listeners). Set `display` overrides only on `:popover-open`, position menus with `@supports (anchor-name: --a)` (`anchor-name`, `position-anchor`, `position-try-fallbacks`), and animate entry/exit via `@starting-style` with `transition-behavior: allow-discrete` declared as a separate property outside `transition`.
   - **Controls, scrollbars & rendering**: Enhance native `<select>` pickers inside `@supports (appearance: base-select)` (`::picker(select)`, `select::picker-icon`) while keeping a usable Baseline `<select>` fallback; align split table headers and scroll containers with `scrollbar-gutter: stable` and `scrollbar-width: thin` instead of magic scrollbar padding or `::-webkit-scrollbar`; apply `content-visibility: auto` + `contain-intrinsic-size` to long block sections (never individual `<tr>` rows); and honor `@media (prefers-reduced-motion: reduce)`.

## Serve and inspect

1. Reuse the reports server and portless route through `ensureReportsServer()` from [reports](../../../../../../.pulk/scripts/serve/reports.mts). Keep the shared proxy running.
2. Each repository uses a single `<repo>.localhost` portless host (`pulk.localhost` in `pulk`) — never register extra portless aliases or suffixed subdomains.
3. Resolve the file URL with `reportHref(target)` from the [reports URL helper](../../../../../../.pulk/scripts/reports/url.mts). Keep the file under `pulkReportsRoot()` so it receives the portless origin.
4. Open the URL in a visible browser. Inspect the rendered labels, links, layout, controls, both light and dark color schemes, keyboard focus, top-layer popovers/disclosures, and layout stability per [modern-web-guidance](../modern-web-guidance/SKILL.md). Report any inspection failure.

## Complete

Return the absolute HTML path and live URL. State what was inspected and note evidence limits. Leave the shared server running.
