# ADR 0347: Windows computer use prefers accessibility patterns and falls back to recorded physical input

- Status: Accepted (amends ADR 0342 §10 and §11; the rest of ADR 0342 and ADR 0344 stand)
- Date: 2026-12-02
- Related: D682, ADR 0342, ADR 0344

## Context

ADR 0342 §10 promised that the agent's pointer is drawn, not stolen: actions dispatch
through an accessibility action or a window-targeted event, the real cursor never warps,
and "a path that could only act by warping the real pointer is refused". Stage 1 built
that on macOS, where the platform makes it nearly free — `AXPress` and
`AXUIElementSetAttributeValue` cover the common controls, and `CGEventPostToPid` delivers
keys to one process without touching the HID tap.

Stage 2 ports the capability to Windows, where the same promise meets a platform that does
not offer the equivalent surface. Windows UI Automation has no pattern for a secondary
click, for two clicks, or for pressing a key. Its `InvokePattern` is a primary action only,
and a large share of modern controls — custom-drawn panes, many Electron and Qt widgets —
expose no invoke pattern at all.

Five maintained implementations were read in source before deciding what to build:
microsoft/UFO (UFO2), CursorTouch/Windows-MCP, mediar-ai/terminator, yinkaisheng's Python
`uiautomation`, and both Rust `uiautomation` crates. They agree on the shape:

* **Windows-MCP** exposes one `Click` tool taking `button: "left" | "right" | "middle"` and
  `clicks: 0..n`, plus separate `Type` and `Shortcut` tools. `Desktop.click` sends
  `SetCursorPos` followed by `mouse_event`-based left/right/middle events, with the
  double-click interval taken from `GetDoubleClickTime()`.
* **Terminator** publishes `right_click()` and `double_click()`, both of which resolve the
  element's `get_clickable_point()` and then call the real `Mouse` — its own
  `ClickResult` records `method: "Double Click"` and `details: "Clicked by Mouse"`.
* **UFO2** has no invoke tool in its current tool surface at all; it clicks through
  pywinauto's `click_input` (window messages) or `click_on_coordinates` (real pointer).
* The Python `uiautomation` package exposes `InvokePattern` and `SetValue` wrappers, but its
  high-level `Click()` is `SetCursorPos` plus `mouse_event`.

Not one of the five uses `SendMessage(WM_LBUTTONDOWN)`: pointer messages require
client-space coordinates and are ignored by most modern toolkits.

The model-facing tools are coordinate-based too. Anthropic's `computer_left_click_input`
takes `coordinate: Optional[List[int]]` and its reference executor shells to
`xdotool mousemove`; OpenAI's `computer_action` union is `Click{x, y, button}` and the
`openai-agents-python` abstract method is `click(self, x: int, y: int, button: Button)`.

So a patterns-only backend does not deliver the capability on Windows: it delivers a
subset that silently omits context menus, opening from a list, and every keyboard
interaction. That is a real product gap, not a safety property.

## Decision

The Windows backend uses the element's own accessibility pattern whenever one expresses the
action, and otherwise synthesises the real pointer or keyboard event — recording which of
the two happened on every dispatch.

1. **Patterns first.** `Click` tries `IUIAutomationInvokePattern::Invoke`, then
   `IUIAutomationLegacyIAccessiblePattern::DoDefaultAction` for providers that predate it.
   `SetValue` tries `IUIAutomationValuePattern::SetValue` (refusing a read-only field before
   writing), then the legacy pattern's `SetValue`. `Select` uses
   `IUIAutomationSelectionItemPattern::Select` and falls back to a click for a toggle that
   has no selection item. `Scroll` asks `IUIAutomationScrollItemPattern::ScrollIntoView`
   first and otherwise turns `IUIAutomationScrollPattern` by one page. These report
   `Dispatched::AccessibilityAction` and move nothing.
2. **Physical input is the fallback, and it is recorded.** A `Click` whose element offers
   neither invoke nor legacy default action falls back to a real left click at the
   element's clickable point. `RightClick`, `DoubleClick` and `LongPress` go straight to real input,
   because no pattern expresses them. `PressKeys` is delivered as real key events to the
   granted window. Every one of these reports `Dispatched::PhysicalInput`, a distinct value
   in the cross-process contract, so a review of what happened can always tell "the control
   acted through its own interface" from "we clicked for real".
3. **A physical action targets the granted window and nothing else.** Before any real input
   the window is focused through the accessibility interface, and the click lands on
   `GetClickablePoint`, or the element's bounding-rectangle centre when the provider reports
   none — the same fallback the surveyed implementations use. The pointer is positioned with
   `SetCursorPos`, which takes physical screen pixels directly, so no 0..65535 absolute-space
   conversion (and none of its multi-monitor bugs) is involved.
4. **A key chord never reaches a key the table does not name.** The accepted vocabulary
   matches the macOS backend's, so a model that learned it on one platform finds the same
   words here. An unknown key is a refusal rather than an arbitrary system shortcut.
5. **The refusals that do the work are the platform's own boundaries.**
   A window whose owner runs at a *higher integrity level than the agent* is refused as
   `COMPUTER_TARGET_ELEVATED`, checked during enumeration *and* re-checked on every action,
   because UIPI drops synthetic input into a higher-integrity process silently — the failure
   mode that reads as a broken agent. The comparison is on the integrity RID, not on the
   token's elevation flag: a window at the agent's own level stays reachable even when both
   processes run elevated. A process whose token cannot be read is unknown and refused — the
   action reports that its level could not be read, and the window list, which has no
   separate reason, lists it as elevated. A password field's value is never read and the
   field advertises no `SetValue`; direct `SetValue` / `LongPress` on a password element and
   `PressKeys` while a password field holds focus (re-checked before every chord in a
   sequence) are refused as `COMPUTER_SECURE_INPUT_REFUSED`.
6. **A hung provider fails as a timeout.** UI Automation is created through the
   `CUIAutomation8` coclass and cast to `IUIAutomation2`, whose `ConnectionTimeout` (2 s) and
   `TransactionTimeout` (5 s) turn a call into a non-responding window into `UIA_E_TIMEOUT` /
   `ERROR_TIMEOUT` instead of an unbounded wait. Those map to `COMPUTER_TIMEOUT`, never to
   "the element is gone".
7. **The tree is bounded at the source.** One walk descends at most 32 levels and stops at
   the host's node budget, and a re-resolved `uid` path longer than the walk allows is
   refused before any COM call. The traversal uses the control view, so the model sees
   controls rather than a provider's text runs.

15. **An unverified integrity level is refused, not assumed safe.** The action
    path distinguishes "within our level", "above our level", and "could not be
    read". The third is refused: UIPI drops input to a higher target without
    telling us, so a target whose level cannot be read is exactly the case where
    reporting success would be a lie.
16. **The work bound on a re-resolved path cannot be overflowed.** A `uid` is
    caller-supplied and may hold indices near `usize::MAX`, whose plain sum wraps
    in a release build and would pass the check meant to fail. The total is
    accumulated in `u128`, and the sibling budget is spent during traversal as
    well, so a path that passes the arithmetic still cannot walk further than it
    promised.
17. **A pointer that did not move is not followed by a click.** `SetCursorPos`
    failing leaves the cursor wherever it was, and a click there would land on
    whatever that position covered — so the failure is a refusal rather than a
    silently misdirected input.

## Amendment: bounded left-button holds (2026-12-16)

A slow response to a click says nothing about how long the button was down.
Windows therefore offers `long_press` as a distinct operation on enabled,
bounded, non-password controls. The alternative, separate down and up actions,
could strand a pressed button across model turns, a failed request, or Stop.
The host owns the whole gesture instead: one physical down, a fixed 650 ms
hold and a guarded release. There is no model-controlled duration or button.

The successful down consumes one input even if the hold is interrupted. A
pending hold excludes another action, grant creation or window rebind, but
does not hold the application mutex while waiting. Stop cancels it, and a
dropped request still attempts release. Only completion after release is
reported as success. The outer `Computer` arguments and stored data are
unchanged. A backend that does not advertise `long_press` cannot be asked
to emulate one by delaying a click.

## Consequences

- Windows additionally offers the bounded hold. What remains partial is
  the *mechanism* mix, and the backend declares it: `fidelity: partial`, a `windows-uia`
  backend, and a `Dispatched` value per action.
- ADR 0342 §10's "the pointer never warps" no longer holds unconditionally on Windows. It is
  narrowed to what the platform can honour: **no action warps the pointer unless the
  accessibility interface has no way to perform it**, and when one does, the dispatch says
  so. The drawn-cursor overlay keeps showing what the agent is doing, and now it sometimes
  describes input that really happened.
- This is the trade the evidence supports. The five surveyed implementations all take it.
  The alternative — a backend that cannot right-click — is not safer, it is smaller, and it
  fails silently in ways a user cannot distinguish from a bug.
- Servicing the promise moves weight onto the platform boundaries, which is where the
  evidence says the risk actually sits. ADR 0342's two absolute refusals — our own windows,
  and a secure input state — are preserved: the self-target set now includes the parent
  Electron process, discovered from the OS rather than supplied by a request, and a
  `SendInput` that does not insert every event (a secure desktop holding the input desktop)
  is reported as a refusal rather than retried.
- Stage 3 still owns the spoken entry point, and any further mechanism — clipboard paste for
  long text, which Windows-MCP adopts because per-key input drops characters on loaded
  systems — is added as its own recorded choice rather than folded into an existing one.
- The drag primitive is implemented but unreachable: the contract has no drag action, and
  adding one is a change across the shared schema, the loop, and the model prompt. It is
  kept ready and explicitly allowed to be unused rather than widening the tool surface
  without its own decision.
