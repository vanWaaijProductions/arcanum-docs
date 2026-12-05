#!/usr/bin/env node
// Rejoins any single-backtick inline code span that happens to cross a
// soft line-wrap in the source (e.g. `ALTER TABLE <table>_new RENAME TO\n
// <table>`) onto one line, outside fenced code blocks only. Not a content
// edit: CommonMark treats a line ending inside an inline code span as a
// space, so this is exactly what every other renderer already displays —
// it just also stops VitePress's Vue-template compiler from reading the
// span as literal, unclosed HTML (`<table>`) when markdown-it fails to
// recognize the multi-line span as code at all and leaves the backticks
// and the tag-like text raw. Run by sync-content.sh after every copy, so
// a re-sync can't un-fix this.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2];
if (!dir) {
  console.error("usage: normalize-content.mjs <dir-of-md-files>");
  process.exit(1);
}

function normalize(text) {
  // Split out fenced code blocks (```...```) so their content is never
  // touched — only prose/list text outside them is scanned.
  const segments = text.split(/(```[\s\S]*?```)/g);
  return segments
    .map((segment, i) => {
      if (i % 2 === 1) return segment; // a fenced block: leave verbatim
      return segment.replace(/`([^`]*?)`/gs, (whole, inner) => {
        if (!inner.includes("\n")) return whole;
        return "`" + inner.replace(/\n\s*/g, " ").trim() + "`";
      });
    })
    .join("");
}

let changedFiles = 0;
for (const file of readdirSync(dir).filter((f) => f.endsWith(".md"))) {
  const path = join(dir, file);
  const before = readFileSync(path, "utf-8");
  const after = normalize(before);
  if (after !== before) {
    writeFileSync(path, after);
    changedFiles++;
    console.log(`normalized a multi-line code span in ${file}`);
  }
}
console.log(`normalize-content: ${changedFiles} file(s) changed`);
