# Positioned references in Pie Code File Manager

The editor needs coordinates without interpreting colons or hashes in real
filenames. A live editor may hold an unsaved buffer. Reloading its page to
replay navigation would endanger that buffer.

Use the existing opaque initial query and live event from ADR 0262. Only the
paired manager advertises the optional positioned capability. Request IDs
distinguish repeated clicks. The plugin validates the version, path and
coordinates and keeps the existing scoped reader and unsaved edit prompts.
This avoids a new SDK method or file grant. Older views continue to receive
literal paths, and the host viewer handles their positioned references.
The prior session-aware version still retains a separate page per session.
