# vendor/

Third-party frontend libraries, shipped with the repository (zero npm dependencies at runtime, works offline).

| File | Source | License |
|------|------|------|
| codemirror.min.js / codemirror.min.css | cdnjs codemirror 5.65.16 | MIT |
| json-mode.min.js | cdnjs codemirror 5.65.16 mode/javascript (includes the application/json MIME alias) | MIT |
| matchbrackets.min.js | cdnjs codemirror 5.65.16 addon/edit/matchbrackets | MIT |
| lint.min.js / lint.min.css | cdnjs codemirror 5.65.16 addon/lint (annotation framework; the actual linter is moventum's own, wired in ui.html) | MIT |

To upgrade: replace the file and update this table. CodeMirror 5 is in maintenance mode (no new features, bug fixes only) — well suited to vendoring.
