/**
 * The panel's primitives.
 *
 * They mirror the host's own settings vocabulary — a switch on a row, a filled
 * field, a segmented pill, a tonal card — but they only ever take the settings
 * this page actually has, so there is no generic component library hiding in a
 * plugin. Every interactive element is a real `button`, `select`, `input`, or
 * `textarea`, so keyboard and screen-reader behavior is the platform's.
 */

import React from "react";
import { Icon } from "./icons.jsx";

export function cx(...values) {
  return values.filter(Boolean).join(" ");
}

export function Switch({ checked, label, busy, disabled, onChange }) {
  return (
    <button
      type="button"
      className="oe-switch"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      aria-busy={busy || undefined}
      disabled={disabled || busy}
      onClick={onChange}
    >
      <span className="oe-switch-thumb" />
    </button>
  );
}

/**
 * A label with its explanation beside it. The switch is the control; the title
 * is a plain span so the accessible name stays exactly the label the caller
 * passes to the switch.
 */
export function Row({ title, hint, control, plain = false }) {
  return (
    <div className={cx("oe-row", plain && "is-plain")}>
      <div className="oe-row-text">
        <span className="oe-row-title">{title}</span>
        {hint ? <span className="oe-row-hint">{hint}</span> : null}
      </div>
      <div className="oe-row-control">{control}</div>
    </div>
  );
}

export function Card({ title, caption, action, children, flush = false, dissolved = false, id }) {
  return (
    <section className={cx("oe-card", dissolved && "is-dissolved")} id={id}>
      {title || action ? (
        <div className="oe-card-head">
          <div className="oe-card-heading">
            {title ? <h2 className="oe-card-title">{title}</h2> : null}
            {caption ? <p className="oe-card-caption">{caption}</p> : null}
          </div>
          {action}
        </div>
      ) : null}
      <div className={cx("oe-card-body", flush && "is-flush")}>{children}</div>
    </section>
  );
}

export function Field({ label, hint, count, htmlFor, children }) {
  return (
    <div className="oe-field">
      {label ? (
        <div className="oe-field-meta">
          <label className="oe-field-label" htmlFor={htmlFor}>
            {label}
          </label>
          {count ? <span className="oe-field-count">{count}</span> : null}
        </div>
      ) : null}
      {children}
      {hint ? <span className="oe-field-hint">{hint}</span> : null}
    </div>
  );
}

export function Segmented({ label, value, options, disabled, onChange }) {
  return (
    <div className="oe-segment" role="group" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          className="oe-segment-item"
          aria-pressed={option.value === value}
          disabled={disabled || option.disabled === true}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export function Badge({ tone = "neutral", children }) {
  return <span className={cx("oe-badge", `is-${tone}`)}>{children}</span>;
}

export function Notice({ tone = "info", children, title, role = "status", id }) {
  return (
    <div className={cx("oe-notice", `oe-notice-${tone}`)} role={role} id={id}>
      <Icon name={tone === "error" || tone === "warn" ? "alert" : "info"} />
      <div>
        {title ? <p className="oe-notice-title">{title}</p> : null}
        {children}
      </div>
    </div>
  );
}

/**
 * One carried-out save covers all three instruction prompts, so they live
 * behind a disclosure: the common path is the switches, and the prompt text is
 * there when someone wants it without ever competing with them.
 */
export function Disclosure({ title, summary, children, open, onToggle }) {
  return (
    <details className="oe-disclosure" open={open} onToggle={onToggle}>
      <summary>
        <span className="oe-summary-line">
          <Icon name="book" />
          <span>{title}</span>
        </span>
        <span className="oe-summary-line">
          {summary ? <span>{summary}</span> : null}
          <Icon name="chevron" className="oe-disclosure-caret" />
        </span>
      </summary>
      <div className="oe-disclosure-body">{children}</div>
    </details>
  );
}

export function Empty({ icon = "info", children }) {
  return (
    <div className="oe-empty">
      <Icon name={icon} size={18} />
      <p>{children}</p>
    </div>
  );
}
