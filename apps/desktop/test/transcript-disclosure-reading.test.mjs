import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { readTranscriptSource } from "./helpers/source-contracts.mjs";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const [transcript, disclosure, followScroll, anchorControl, scrollInput] = await Promise.all([
  readTranscriptSource(),
  read("../src/features/chat/transcript/disclosure.tsx"),
  read("../src/hooks/use-follow-scroll.ts"),
  read("../src/hooks/use-disclosure-anchor.ts"),
  read("../src/lib/scroll-input.ts"),
]);

test("a manual disclosure hands over its title before the state changes", () => {
  // The scroller has to measure the title while the layout still matches what
  // the reader clicked, so the notification comes before the choice changes (#324).
  assert.match(disclosure, /const notifyAnchor = useDisclosureAnchorNotifier\(\);/);
  assert.match(disclosure, /const setManualOpen = useCallback\(\(next: boolean\) => \{/);
  assert.match(disclosure, /notifyAnchor\?\.\(titleRef\.current\);/);
  assert.match(disclosure, /choices\.set\(key, \{ \.\.\.choices\.get\(key\), open: next \}\)/);
  assert.match(disclosure, /const toggle = useCallback\(\(\) => setManualOpen\(!currentOpen\.current\)/);
  assert.match(disclosure, /const collapse = useCallback\(\(\) => setManualOpen\(false\)/);
});

test("automatic disclosure does not claim a reading position", () => {
  // Automatic reveal and collapse never call the scroll anchor notifier
  // reserved for direct user interaction. A reader inside the level is a
  // transient hold, never a permanent disclosure choice - recording those
  // moments is what used to disable automatic folding for the pane's life.
  const claimBody = disclosure.match(
    /const claim = useCallback\(\(\) => \{[\s\S]*?\n  \}, \[claimReading, scope\.claim\]\);/,
  )?.[0];
  assert.ok(claimBody, "the transient reading hold is missing");
  assert.doesNotMatch(claimBody, /choices\.set/);
  assert.match(
    disclosure,
    /if \(!choice && previousDerived\.current && !derivedOpen && !reading && ownsReading\(\)\) \{\n\s+holdReading\(\);\n\s+\}/,
  );
  const revealEffect = disclosure.match(
    /useLayoutEffect\(\(\) => \{\s*if \(revealRequest === undefined[\s\S]*?\n  \}, \[choices, key, scope\.reveal, revealRequest\]\);/,
  )?.[0];
  assert.ok(revealEffect, "the automatic reveal effect is missing");
  assert.doesNotMatch(revealEffect, /notifyAnchor/);
});

test("every manual title hands over the element the reader clicked", () => {
  // The collapse rail lives inside the collapsing body, so both paths anchor on
  // the header the reader sees, not on the control that was pressed.
  assert.match(
    transcript,
    /ref=\{titleRef\}\s*className="tool-activity-header"/,
  );
  assert.match(transcript, /onClick=\{toggleDisclosure\}/);
  const toolHeaders = transcript.match(
    /ref=\{(?:disclosure\.)?titleRef\}\s*className="tool-row-header"/g,
  );
  assert.equal(
    toolHeaders?.length,
    3,
    "the thinking row, the tool row and the hosted search row must each anchor their own header",
  );
  assert.match(transcript, /onCollapse=\{collapseDisclosure\}/);
  const collapseWrappers = transcript.match(
    /onUserInteraction\?\.\(\);\s*(collapse(?:Disclosure)?)\(\);\s*\}, \[\1, onUserInteraction\]\);/g,
  );
  assert.equal(
    collapseWrappers?.length,
    3,
    "the thinking row, the tool row and the hosted search row must each anchor when their rail collapses them",
  );
});

test("the transcript scroller provides its own anchor notifier", () => {
  assert.match(
    transcript,
    /\n    disclosureAnchorNotifier,\n  \} = useTranscriptScroll\(\{/,
  );
  assert.match(
    transcript,
    /<DisclosureAnchorContext\.Provider value=\{disclosureAnchorNotifier\}>/,
  );
  assert.match(transcript, /data-scroll-owner="transcript"/);
});

test("the transcript restores the held title inside its resize observer", () => {
  // The height of an animated activity group keeps changing for several frames,
  // so the correction has to run from the observer, before follow.
  assert.match(
    transcript,
    /const followScrollNow = useCallback\(\(\) => \{\s*if \(paneVisibleRef\.current && restoreHistoryAnchor\(\)\) return;\s*if \(paneVisibleRef\.current && restoreDisclosureAnchor\(\)\) return;\s*if \(!paneVisibleRef\.current \|\| !pinnedRef\.current\) return;\s*cancelFollowScroll\(\);\s*scrollToBottom\(\);/,
  );
  assert.match(transcript, /new ResizeObserver\(followScrollNow\)/);
  assert.match(transcript, /ro\.observe\(content, \{ box: "border-box" \}\)/);
});

test("holding a disclosure leaves follow without a delayed grab-back", () => {
  // Leaving follow mode has one definition, shared by the disclosure hold and
  // every reader-driven jump: no timer and no animation frame, so the hold ends
  // on real input or an explicit re-pin, never by taking the bottom back later.
  assert.match(
    transcript,
    /const leaveFollow = useCallback\(\(\) => \{\s*cancelReadingPosition\(\);\s*cancelFollowScroll\(\);\s*pinnedRef\.current = false;\s*setShowJump\(true\);/,
  );
  assert.match(transcript,
    /const releaseFollow = useCallback\(\(\) => \{\s*latestNavigation\.cancel\(\);\s*browserScrollPendingRef\.current = false;\s*stopSmoothScroll\(scrollRef\.current\);\s*leaveFollow\(\);/);
  assert.match(transcript, /onAnchored: leaveFollow/);
  assert.match(
    transcript,
    /const enterDisclosureReading = useCallback\(\(\) => \{\s*releaseFollow\(\);/,
  );
  assert.match(
    transcript,
    /const recordScrollPosition = useCallback\(\(top: number\) => \{\s*lastScrollTopRef\.current = top;/,
  );
  // No timer, no animation frame: the hold ends on real input or on an explicit
  // re-pin, never by taking the bottom back later.
  assert.doesNotMatch(anchorControl, /requestAnimationFrame|setTimeout/);
});

test("real input, a new turn and every navigation drop the held position", () => {
  assert.match(
    transcript,
    /lastScrollGestureAtRef\.current = performance\.now\(\);\s*\/\/ Real input takes the viewport back from a held disclosure position\.\s*releaseDisclosureAnchor\(\);/,
  );
  assert.match(
    transcript,
    /releaseDisclosureAnchor\(\);\s*cancelFollowScroll\(\);\s*pinnedRef\.current = true;\s*setShowJump\(false\);\s*scrollToBottom\(\);/,
  );
  assert.match(
    transcript,
    /const jumpToLatest = useCallback\(\(arrive\?: \(\) => void\) => \{\s*(?:\/\/[^\n]*\n\s*)*lastScrollGestureAtRef\.current = -Infinity;\s*cancelReadingPosition\(\);\s*cancelHistoryPaging\(\);\s*cancelFollowScroll\(\);\s*releaseDisclosureAnchor\(\);\s*pinnedRef\.current = true;/,
  );
  assert.match(
    transcript,
    /if \(becameHidden\) \{\s*releaseDisclosureAnchor\(\);/,
  );
});

test("follow records the position the scroller actually reached", () => {
  // The intended target minus a fractional device pixel ratio was enough to
  // make the next scroll event look like the reader scrolling up.
  // The auto follow may also record the last laid-out offset beside it, so the
  // guarded body may be a block; the assignment still has to live in one place.
  assert.match(
    transcript,
    /if \(behavior === "auto"\) \{?\s*lastScrollTopRef\.current = el\.scrollTop;/,
  );
  assert.equal(
    transcript.match(
      /if \(behavior === "auto"\) \{?\s*lastScrollTopRef\.current = el\.scrollTop;/g,
    )?.length,
    1,
  );
  assert.match(
    transcript,
    /tolerancePx: gesturing \? 0 : TRANSCRIPT_SCROLL_ROUNDING_TOLERANCE_PX,/,
  );
  assert.doesNotMatch(transcript, /lastScrollTopRef\.current = targetTop/);
});

test("scroll input is attributed to the scroller that can consume it", () => {
  assert.match(
    transcript,
    /const input = readScrollInputContext\(\s*event,\s*scrollRef\.current,\s*contentRef\.current,\s*\);/,
  );
  assert.match(
    transcript,
    /if \(!isScrollGestureInput\(event\.type as ScrollInputType, input\)\) return;/,
  );
  // A press on a control, a keystroke in a field and a nested scroller's input
  // are read from the DOM, not guessed from the event type.
  assert.match(scrollInput, /target\.closest\(`\[\$\{SCROLL_OWNER_ATTRIBUTE\}\]`\)/);
  // Ownership is about the vertical axis only: an element with horizontal
  // overflow alone lets the gesture chain to the scroller behind it, and
  // treating it as consumed would leave the outer viewport un-followed and
  // then re-bottomed.
  assert.match(scrollInput, /consumesVerticalScroll\(nearestOwner\)/);
  assert.doesNotMatch(scrollInput, /scrollWidth/);
  assert.match(scrollInput, /target\.closest\(CONTROL_SELECTOR\)/);
  assert.match(
    scrollInput,
    /context\.pointerOnScrollSurface =\s*inside &&\s*!\(target instanceof Element && target\.closest\(CONTROL_SELECTOR\) !== null\);/,
  );
});

test("a nested owner holds its own position and passes the hold outward", () => {
  assert.match(
    followScroll,
    /const followScrollNow = useCallback\(\(\) => \{\s*if \(restoreDisclosureAnchor\(\)\) return;\s*if \(!pinnedRef\.current\) return;\s*cancelFollowScroll\(\);\s*scrollToBottom\(\);/,
  );
  assert.match(followScroll, /disclosureAnchorNotifier,/);
  assert.match(
    transcript,
    /<DisclosureAnchorContext\.Provider value=\{disclosureAnchorNotifier\}>[\s\S]{0,400}?data-scroll-owner="follow"/,
  );
  // Growing the dock grows the transcript's content too, so an outer scroller
  // still in follow mode would drag the same title away.
  assert.match(anchorControl, /outerNotifier\?\.\(title\);/);
});

test("a level's reading protection is restricted to its body and excludes its title toggle", () => {
  // Focus on the toggle header itself must not mark the level as 'reading'
  // and force it open prematurely before click completes. The hold only ever
  // sees the body; transcript-reading-hold.test.mjs drives its behavior.
  assert.match(
    disclosure,
    /const \{ reading, ownsReading, claimReading, holdReading \} = useReadingHold\(bodyRef\);/,
  );
  assert.doesNotMatch(disclosure, /useReadingHold\(titleRef\)/);
});
