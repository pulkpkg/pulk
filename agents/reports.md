# HTML reports

- Save local HTML reports in `.cache/pulk/reports/` or `.pulk/reports/` and serve them on `<repo>.localhost` with [portless](portless.md).
- Follow [Chrome Modern Web Guidance](https://developer.chrome.com/docs/modern-web-guidance/), [`html-report`](../packages/ai/catalog/skills/pulk/html-report/SKILL.md), and [`modern-web-guidance`](../packages/ai/catalog/skills/pulk/modern-web-guidance/SKILL.md).
- Set `color-scheme: light dark` and use `light-dark()` color tokens instead of two theme blocks.
- Build menus with `popover="auto"`, `popovertarget`, `@supports (anchor-name: --a)`, and `@starting-style`. Keep `transition-behavior: allow-discrete` outside `transition`, and set `display` only on `:popover-open`.
- Style `<details>` with `::details-content` and `interpolate-size: allow-keywords` instead of pixel offsets.
- Upgrade `<select>` inside `@supports (appearance: base-select)`, align scrollbars with `scrollbar-gutter: stable`, put `content-visibility: auto` on block sections (not `<tr>` rows), and honor `prefers-reduced-motion: reduce`.
