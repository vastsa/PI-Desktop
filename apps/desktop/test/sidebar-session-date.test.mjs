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

test("formats session activity from fine to coarse and uses a date after a week (#3230)", () => {
  const now = new Date(2026, 9, 16, 12);
  const minutesAgo = (minutes) =>
    new Date(now.getTime() - minutes * 60_000).toISOString();
  const hoursAgo = (hours) =>
    new Date(now.getTime() - hours * 3_600_000).toISOString();
  const atLocalDay = (daysAgo) =>
    new Date(2026, 9, 16 - daysAgo, 8).toISOString();

  assert.equal(
    formatSessionLastReplyDate(minutesAgo(0), now, "zh-CN", "刚刚"),
    "刚刚",
  );
  assert.equal(
    formatSessionLastReplyDate(minutesAgo(5), now, "zh-CN", "刚刚"),
    "5分钟前",
  );
  assert.equal(
    formatSessionLastReplyDate(hoursAgo(3), now, "zh-CN", "刚刚"),
    "3小时前",
  );
  assert.equal(
    formatSessionLastReplyDate(atLocalDay(1), now, "zh-CN", "刚刚"),
    "昨天",
  );
  assert.equal(
    formatSessionLastReplyDate(atLocalDay(7), now, "zh-CN", "刚刚"),
    "7天前",
  );
  assert.equal(
    formatSessionLastReplyDate(atLocalDay(2), now, "en", "Just now"),
    "2 days ago",
  );
  assert.equal(
    formatSessionLastReplyDate(atLocalDay(8), now, "en", "Just now"),
    "Oct 8",
  );
  assert.equal(
    formatSessionLastReplyDate(minutesAgo(30), now, "en", "Just now"),
    "30 minutes ago",
  );
  assert.equal(
    formatSessionLastReplyDate(minutesAgo(0), now, "zh-CN"),
    "1分钟前",
  );
});

test("invalid timestamps do not render a misleading date", () => {
  assert.equal(formatSessionLastReplyDate(undefined), "");
  assert.equal(formatSessionLastReplyDate("not-a-date"), "");
});

test("project session rows show the date until hover or focus reveals actions", () => {
  assert.match(sidebarSource, /sidebarSessionTime === true/);
  assert.match(sidebarSource, /menuOpen=\{sessionMenu === id\}/);
  assert.match(rowSource, /className=\{cx\("thread-item-meta", menuOpen && "is-menu-open"/);
  assert.match(rowSource, /className="thread-item-last-reply"/);
  assert.match(
    sidebarStyles,
    /\.thread-item:hover \.thread-item-last-reply,[\s\S]*?\.thread-item:focus-within \.thread-item-last-reply\s*\{\s*opacity:\s*0;\s*visibility:\s*hidden;/,
  );
  assert.match(
    sidebarStyles,
    /\.thread-item:hover \.thread-item-more[\s\S]*?\.thread-item:focus-within \.thread-item-more[\s\S]*?opacity:\s*1;/,
  );
});
