---
name: Unsafe Rust Audit Checklist
description: Verification rules for raw pointers, FFI boundaries, and Send/Sync invariants.
---

# Unsafe Rust Audit Checklist

1. Every `unsafe` block must carry a `// SAFETY:` justification comment.
2. FFI pointers must be checked for null and alignment before dereferencing.
3. Verify no data races across `Send`/`Sync` boundaries.
