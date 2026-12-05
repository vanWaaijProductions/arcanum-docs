# arcanum-docs

Published documentation for the [Arcanum](https://github.com/vanWaaijProductions/arcanum)
framework, built with [VitePress](https://vitepress.dev) and deployed to GitHub Pages.

## Local development

```sh
npm install
npm run docs:dev        # live-reload preview
npm run docs:build      # static build -> docs/.vitepress/dist
```

## Content

`docs/guide/*.md` is a **copy** of the main [arcanum](https://github.com/vanWaaijProductions/arcanum)
repo's `docs/*.md` chapters, taken at the commit noted in each sync. It is not
auto-synced yet (the arcanum repo is currently private, so a cross-repo CI
fetch needs either a PAT secret or that repo going public first) — re-run
`scripts/sync-content.sh <path-to-local-arcanum-clone>` and commit the result
to pick up changes. See that script's header comment for the two paths to
full automation.

The sidebar (`docs/.vitepress/config.mts`) is generated at build time from
whatever is in `docs/guide/` — adding or removing a file there is enough,
no manual nav list to maintain.
