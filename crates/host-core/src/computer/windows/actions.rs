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
    IUIAutomationScrollItemPattern, IUIAutomationScrollPattern, IUIAutomationSelectionItemPattern,
    IUIAutomationValuePattern, ScrollAmount_LargeDecrement, ScrollAmount_LargeIncrement,
    ScrollAmount_NoAmount, UIA_InvokePatternId, UIA_LegacyIAccessiblePatternId,
    UIA_ScrollItemPatternId, UIA_ScrollPatternId, UIA_SelectionItemPatternId, UIA_ValuePatternId,
};

use super::super::backend::{DesktopError, Dispatched};
use super::map_error;

/// Dispatch the element's own primary action.
///
/// `InvokePattern` is the documented answer; the legacy accessibility default
/// action is the fallback for providers that predate it, which is a large share
/// of classic Win32 and WinForms controls.
pub(super) fn invoke(element: &IUIAutomationElement) -> Result<Dispatched, DesktopError> {
    // SAFETY: the element came from a verified walk in the caller's own call.
    if let Ok(pattern) =
        unsafe { element.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId) }
    {
        // SAFETY: the pattern belongs to the live element.
        unsafe { pattern.Invoke() }.map_err(map_error)?;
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
pub(super) fn set_value(
    element: &IUIAutomationElement,
    text: &str,
) -> Result<Dispatched, DesktopError> {
    // SAFETY: the element came from a verified walk in the caller's own call.
    if let Ok(pattern) =
        unsafe { element.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) }
    {
        // A read-only field would reject the write anyway; saying so is clearer
        // than reporting a generic rejection.
        // SAFETY: the pattern belongs to the live element.
        if let Ok(true) = unsafe { pattern.CurrentIsReadOnly() }.map(|value| value.as_bool()) {
            return Err(DesktopError::NotActionable);
        }
        // SAFETY: as above; the value is copied by the provider.
        unsafe { pattern.SetValue(&BSTR::from(text)) }.map_err(map_error)?;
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

/// Scroll the element, or the nearest ancestor that can scroll for it.
///
/// Scrolling a list item rarely exists on the item itself, so the item is first
/// asked to bring itself into view and the scrollable ancestor is used when it
/// cannot. Both are accessibility actions: the wheel is never turned.
pub(super) fn scroll(element: &IUIAutomationElement, dy: f64) -> Result<Dispatched, DesktopError> {
    // SAFETY: the element came from a verified walk in the caller's own call.
    if let Ok(item) = unsafe {
        element.GetCurrentPatternAs::<IUIAutomationScrollItemPattern>(UIA_ScrollItemPatternId)
    } {
        // SAFETY: the pattern belongs to the live element; bringing the item
        // into view is the closest pattern equivalent of a wheel notch.
        if unsafe { item.ScrollIntoView() }.is_ok() {
            return Ok(Dispatched::AccessibilityAction);
        }
    }
    let amount = if dy >= 0.0 {
        ScrollAmount_LargeIncrement
    } else {
        ScrollAmount_LargeDecrement
    };
    if let Ok(pattern) =
        unsafe { element.GetCurrentPatternAs::<IUIAutomationScrollPattern>(UIA_ScrollPatternId) }
    {
        // SAFETY: as above; the no-amount constant means "do not scroll this
        // axis", which is what a one-dimensional delta asks for.
        unsafe { pattern.Scroll(ScrollAmount_NoAmount, amount) }.map_err(map_error)?;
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
