import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { formatSessionLastReplyDate } from "../src/lib/sidebar-session-date.ts";

const sidebarSource = await readFile(
  new URL("../src/components/Sidebar.tsx", import.meta.url),
  "utf8",
);
const rowSource = await readFile(new URL("../src/components/SidebarSessionRow.tsx", import.meta.url), "utf8");
const sidebarStyles = await Promise.all([
  readFile(new URL("../src/styles/sidebar-threads.css", import.meta.url), "utf8"),
  readFile(new URL("../src/styles/sessions.css", import.meta.url), "utf8"),
]).then((styles) => styles.join("\n"));

test("formats session activity from seconds through seven calendar days", () => {
  const now = new Date(2026, 9, 16, 12);
  const atLocalDay = (daysAgo) =>
    new Date(2026, 9, 16 - daysAgo, 8).toISOString();

  assert.equal(
    formatSessionLastReplyDate(
      new Date(now.getTime() - 30_000).toISOString(),
      now,
      "zh-CN",
      "刚刚",
    ),
    "刚刚",
  );
  assert.equal(
    formatSessionLastReplyDate(
      new Date(now.getTime() - 5 * 60_000).toISOString(),
      now,
      "zh-CN",
    ),
    "5分钟前",
  );
  assert.equal(
    formatSessionLastReplyDate(
      new Date(now.getTime() - (59 * 60_000 + 59_000)).toISOString(),
      now,
      "zh-CN",
    ),
    "59分钟前",
  );
  assert.equal(
    formatSessionLastReplyDate(
      new Date(now.getTime() - 2 * 60 * 60_000).toISOString(),
      now,
      "zh-CN",
    ),
    "2小时前",
  );
  assert.equal(
    formatSessionLastReplyDate(
      new Date(now.getTime() - (23 * 60 * 60_000 + 59 * 60_000)).toISOString(),
      now,
      "zh-CN",
    ),
    "23小时前",
  );
  assert.equal(
    formatSessionLastReplyDate(atLocalDay(1), now, "zh-CN"),
    "昨天",
  );
  assert.equal(
    formatSessionLastReplyDate(atLocalDay(7), now, "zh-CN"),
    "7天前",
  );
  assert.equal(
    formatSessionLastReplyDate(atLocalDay(8), now, "en"),
    "Oct 8",
  );
});

test("invalid timestamps do not render a misleading date", () => {
  assert.equal(formatSessionLastReplyDate(undefined), "");
  assert.equal(formatSessionLastReplyDate("not-a-date"), "");
});

test("project session rows show the date until hover or focus reveals actions", () => {
  assert.match(sidebarSource, /sidebarSessionTime === true/);
  assert.match(sidebarSource, /now=\{options\.showLastReplyDate \? relativeTimeNow : undefined\}/);
  assert.doesNotMatch(sidebarSource, /new Date\(\)\.setHours\(0, 0, 0, 0\)/);
  assert.match(sidebarSource, /setInterval\(\(\) => setRelativeTimeNow\(Date\.now\(\)\), 60_000\)/);
  assert.match(sidebarSource, /menuOpen=\{sessionMenu === id\}/);
  assert.match(rowSource, /now\?: number/);
  assert.match(rowSource, /className=\{cx\("thread-item-meta", menuOpen && "is-menu-open"/);
  assert.match(rowSource, /className="thread-item-last-reply"/);
  assert.match(rowSource, /t\("notifications\.justNow"\)/);
  assert.match(
    sidebarStyles,
    /\.thread-item:hover \.thread-item-last-reply,[\s\S]*?\.thread-item:focus-within \.thread-item-last-reply\s*\{\s*opacity:\s*0;\s*visibility:\s*hidden;/,
  );
  assert.match(
    sidebarStyles,
    /\.thread-item:hover \.thread-item-more[\s\S]*?\.thread-item:focus-within \.thread-item-more[\s\S]*?opacity:\s*1;/,
  );
});
