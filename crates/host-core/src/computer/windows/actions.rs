//! How one action becomes a UI Automation pattern call.
//!
//! This is the half of the backend that decides *what a click means*, kept apart
//! from the half that decides *which windows exist* and *what a tree says*.
//!
//! The rule for every entry point here: use the element's own pattern. Nothing in
//! this module synthesises a pointer or keyboard event, and each function reports
//! `NotActionable` when the element offers no pattern for what was asked. The
//! caller decides what to do with that answer — `mod.rs` falls back to recorded
//! physical input for the actions Windows has no pattern for at all (ADR 0347).

use windows::core::BSTR;
use windows::Win32::UI::Accessibility::{
    IUIAutomationElement, IUIAutomationInvokePattern, IUIAutomationLegacyIAccessiblePattern,
    IUIAutomationRangeValuePattern, IUIAutomationScrollItemPattern, IUIAutomationScrollPattern,
    IUIAutomationSelectionItemPattern, IUIAutomationTogglePattern, IUIAutomationValuePattern,
    ScrollAmount, ScrollAmount_LargeDecrement, ScrollAmount_LargeIncrement, ScrollAmount_NoAmount,
    UIA_InvokePatternId, UIA_LegacyIAccessiblePatternId, UIA_RangeValuePatternId,
    UIA_ScrollItemPatternId, UIA_ScrollPatternId, UIA_SelectionItemPatternId, UIA_TogglePatternId,
    UIA_ValuePatternId,
};

use super::super::backend::{DesktopError, Dispatched};
use super::super::windows_core::{parse_range_value, plan_scroll_pattern, ScrollAxis};
use super::map_error;

/// Dispatch the element's own primary action.
///
/// `InvokePattern` is tried first, then `TogglePattern` (checkboxes and
/// switches that do not expose invoke), then the legacy `DoDefaultAction` for
/// classic Win32 and WinForms controls.
pub(super) fn invoke(element: &IUIAutomationElement) -> Result<Dispatched, DesktopError> {
    // SAFETY: the element came from a verified walk in the caller's own call.
    if let Ok(pattern) =
        unsafe { element.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId) }
    {
        // SAFETY: the pattern belongs to the live element.
        unsafe { pattern.Invoke() }.map_err(map_error)?;
        return Ok(Dispatched::AccessibilityAction);
    }
    if let Ok(toggle) =
        unsafe { element.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId) }
    {
        // SAFETY: the pattern belongs to the live element.
        unsafe { toggle.Toggle() }.map_err(map_error)?;
        return Ok(Dispatched::AccessibilityAction);
    }
    if let Ok(legacy) = unsafe {
        element.GetCurrentPatternAs::<IUIAutomationLegacyIAccessiblePattern>(
            UIA_LegacyIAccessiblePatternId,
        )
    } {
        // SAFETY: as above; the default action is the control's own activation.
        unsafe { legacy.DoDefaultAction() }.map_err(map_error)?;
        return Ok(Dispatched::AccessibilityAction);
    }
    Err(DesktopError::NotActionable)
}

/// Set a control's value through the property its provider exposes.
///
/// Tries `ValuePattern` (refusing read-only), then `RangeValuePattern` for
/// sliders/spinners (validating finite range bounds), then legacy `SetValue`.
pub(super) fn set_value(
    element: &IUIAutomationElement,
    text: &str,
) -> Result<Dispatched, DesktopError> {
    // SAFETY: the element came from a verified walk in the caller's own call.
    if let Ok(pattern) =
        unsafe { element.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) }
    {
        // SAFETY: the pattern belongs to the live element.
        if let Ok(true) = unsafe { pattern.CurrentIsReadOnly() }.map(|value| value.as_bool()) {
            return Err(DesktopError::NotActionable);
        }
        // SAFETY: as above; the value is copied by the provider.
        unsafe { pattern.SetValue(&BSTR::from(text)) }.map_err(map_error)?;
        return Ok(Dispatched::AccessibilityAction);
    }
    if let Ok(range) = unsafe {
        element.GetCurrentPatternAs::<IUIAutomationRangeValuePattern>(UIA_RangeValuePatternId)
    } {
        // SAFETY: the pattern belongs to the live element.
        let read_only = unsafe { range.CurrentIsReadOnly() }
            .map(|value| value.as_bool())
            .unwrap_or(true);
        let min = unsafe { range.CurrentMinimum() }.map_err(map_error)?;
        let max = unsafe { range.CurrentMaximum() }.map_err(map_error)?;
        let numeric = parse_range_value(text, read_only, min, max)?;
        unsafe { range.SetValue(numeric) }.map_err(map_error)?;
        return Ok(Dispatched::AccessibilityAction);
    }
    if let Ok(legacy) = unsafe {
        element.GetCurrentPatternAs::<IUIAutomationLegacyIAccessiblePattern>(
            UIA_LegacyIAccessiblePatternId,
        )
    } {
        let value: BSTR = text.into();
        // SAFETY: as above; the string is copied by the provider.
        unsafe { legacy.SetValue(&value) }.map_err(map_error)?;
        return Ok(Dispatched::AccessibilityAction);
    }
    Err(DesktopError::NotActionable)
}

/// Choose an item the way the control expects to be chosen.
pub(super) fn select(element: &IUIAutomationElement) -> Result<Dispatched, DesktopError> {
    // SAFETY: the element came from a verified walk in the caller's own call.
    if let Ok(pattern) = unsafe {
        element.GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(UIA_SelectionItemPatternId)
    } {
        // SAFETY: the pattern belongs to the live element.
        unsafe { pattern.Select() }.map_err(map_error)?;
        return Ok(Dispatched::AccessibilityAction);
    }
    // A toggle is a selection with two states; choosing it is a click.
    invoke(element)
}

fn to_scroll_amount(axis: ScrollAxis) -> ScrollAmount {
    match axis {
        ScrollAxis::NoAmount => ScrollAmount_NoAmount,
        ScrollAxis::LargeIncrement => ScrollAmount_LargeIncrement,
        ScrollAxis::LargeDecrement => ScrollAmount_LargeDecrement,
    }
}

/// Scroll the element horizontally and/or vertically via UI Automation patterns.
pub(super) fn scroll(
    element: &IUIAutomationElement,
    dx: f64,
    dy: f64,
) -> Result<Dispatched, DesktopError> {
    let (horizontal, vertical) = plan_scroll_pattern(dx, dy)?;
    // SAFETY: the element came from a verified walk in the caller's own call.
    if let Ok(item) = unsafe {
        element.GetCurrentPatternAs::<IUIAutomationScrollItemPattern>(UIA_ScrollItemPatternId)
    } {
        if unsafe { item.ScrollIntoView() }.is_ok() {
            return Ok(Dispatched::AccessibilityAction);
        }
    }
    if let Ok(pattern) =
        unsafe { element.GetCurrentPatternAs::<IUIAutomationScrollPattern>(UIA_ScrollPatternId) }
    {
        // SAFETY: the pattern belongs to the live element.
        unsafe { pattern.Scroll(to_scroll_amount(horizontal), to_scroll_amount(vertical)) }
            .map_err(map_error)?;
        return Ok(Dispatched::AccessibilityAction);
    }
    Err(DesktopError::NotActionable)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `ScrollAmount_NoAmount` is the "leave this axis alone" sentinel, and it is
    /// easy to reach for the wrong constant; this pins the three that matter.
    #[test]
    fn scroll_amounts_are_distinct() {
        let amounts = [
            ScrollAmount_LargeIncrement.0,
            ScrollAmount_LargeDecrement.0,
            ScrollAmount_NoAmount.0,
        ];
        assert_ne!(amounts[0], amounts[1]);
        assert_ne!(amounts[0], amounts[2]);
        assert_ne!(amounts[1], amounts[2]);
    }
}
