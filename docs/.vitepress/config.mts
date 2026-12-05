import { defineConfig } from "vitepress";
import { readdirSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

// The sidebar is generated from whatever is in docs/guide/ at build time —
// add or remove a chapter there, nothing here needs editing. Each file's
// title is its own first Markdown heading, so the sidebar label always
// matches the page itself (no second place to keep in sync).
const here = dirname(fileURLToPath(import.meta.url));
const guideDir = resolve(here, "..", "guide");

function guideSidebar() {
  const files = readdirSync(guideDir)
    .filter((f) => f.endsWith(".md"))
    .sort(); // "00-..." .. "19-..." sorts correctly as plain strings

  return files.map((file) => {
    const text = firstHeading(resolve(guideDir, file)) ?? file;
    const link = `/guide/${file.replace(/\.md$/, "")}`;
    return { text, link };
  });
}

function firstHeading(path: string): string | undefined {
  const contents = readFileSync(path, "utf-8");
  const match = contents.match(/^#\s+(.+)$/m);
  return match?.[1]?.trim();
}

export default defineConfig({
  title: "Arcanum",
  description: "Arcanum framework documentation",
  // This is a GitHub Pages PROJECT page (vanwaaijproductions.github.io/
  // arcanum-docs/), not an org root page — every asset/link is served
  // under that subpath. Drop this back to "/" the day a custom domain
  // (arcanum-web.com or similar) serves the site from its own root.
  base: "/arcanum-docs/",
  cleanUrls: true,
  lastUpdated: true,

  markdown: {
    // The synced source docs are full of literal Go-template syntax
    // (`{{if .X}}...{{end}}`) inside inline code spans — VitePress renders
    // markdown through a Vue SFC compiler, which otherwise reads a `{{ }}`
    // anywhere in the resulting HTML as a Vue mustache interpolation and
    // fails the build. Marking every code span/block `v-pre` tells Vue to
    // leave their contents untouched, so the synced content never needs
    // hand-editing (and a re-sync can't reintroduce this).
    config: (md) => {
      const withVPre =
        (rule: (...args: any[]) => string) =>
        (...args: any[]) =>
          rule(...args).replace(/^<(code|pre)\b/, "<$1 v-pre");
      md.renderer.rules.code_inline = withVPre(md.renderer.rules.code_inline!);
      md.renderer.rules.fence = withVPre(md.renderer.rules.fence!);
    },
  },

  themeConfig: {
    nav: [
      { text: "Guide", link: "/guide/00-architecture" },
      { text: "GitHub", link: "https://github.com/vanWaaijProductions/arcanum" },
    ],
    sidebar: {
      "/guide/": [{ text: "Chapters", items: guideSidebar() }],
    },
    search: { provider: "local" },
    socialLinks: [
      { icon: "github", link: "https://github.com/vanWaaijProductions/arcanum" },
    ],
  },
});
