---
applies: patch, unit-code, unit-test, reproduce, review, review-fix
---
<!-- PLACEHOLDER rules until the MockCompany engineering standards are provided. Replace this file; keep the `- **ID**: text` format. -->
# Engineering standards

- **CODE-1**: Make the smallest change that satisfies the task; do not refactor unrelated code.
- **CODE-2**: Follow the naming, formatting and structure already used in the surrounding files.
- **CODE-3**: Validate inputs at module boundaries and fail with a clear error; never swallow errors silently.
- **CODE-4**: No dead code, commented-out code or leftover debug output.
- **TEST-1**: Every behaviour change has a test that fails without the change.
- **TEST-2**: Tests are deterministic: no real clock, network or randomness without injection.
- **SEC-1**: Never hardcode secrets, tokens or credentials.
