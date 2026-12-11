---
applies: spec, plan, architecture, unit-code, unit-test, chore, patch, review, review-fix
---
<!-- Coditas stack standards, written from the Potato and Sunset UI docs (read while signed in, 2026-12-11).
     Sources: https://potato.coditas.org/docs/auth/overview and https://sunset-ui.therixai.com/docs/getting-started
     Machine checks for the rules marked (checked): standards/stack.json and factory/stack.ts -->
# Coditas stack: login (Potato) and UI (Sunset UI)

- **AUTH-1**: Sign-in is Potato ("Login with Coditas"): OAuth 2.0 / OpenID Connect Authorization Code flow with PKCE (code_challenge_method S256), scope "openid profile email". Do not add another auth library or build your own login, password or token handling. (checked)
- **AUTH-2**: Every authorization request to Potato's /auth carries a random state; verify it on the callback before exchanging the code. Generate a fresh code_verifier per request and keep it on the server. (checked)
- **AUTH-3**: The client_secret lives only in backend configuration or a secret store; never in browser code, a public env variable (NEXT_PUBLIC_, VITE_, REACT_APP_), the repository or logs. The code-for-token exchange (POST /auth/token) runs on the backend. (checked)
- **AUTH-4**: Production apps send X-Potato-Origin on server calls (or a browser Origin matching a registered Authorised URL). Register once for all non-production environments; production registration needs Potato admin approval.
- **AUTH-5**: Only @coditas.com accounts can sign in; do not keep a separate user or password store. Logout calls POST /auth/logout to revoke the refresh token.
- **UI-1**: UI components come from @coditas-ai/sunset-ui. Do not add another component kit or icon set, and never copy Sunset's source into the app. If something is missing, request it through the Sunset request form. (checked)
- **UI-2**: Sunset components cannot be restyled: no className, style, asChild or render on them. For layout wrap them in your own element, or use Page, PageHeader, Section, Grid with GridItem, and Stack. (checked)
- **UI-3**: Import "@coditas-ai/sunset-ui/styles.css" and "@coditas-ai/sunset-ui/base.css" once at the app entry, and wrap the app in SunsetProvider (theme "light", "dark" or "system"); without the provider dialogs, menus and selects break.
- **UI-4**: No raw colour values (hex, rgb) in JSX and no Tailwind arbitrary values like w-[13px]; read Sunset's status tokens with var(--sunset-status-success) and similar, and never set a --sunset-* or --sn-* variable.
- **UI-5**: Controlled Sunset inputs always get both halves: checked with onCheckedChange, value with onValueChange, open with onOpenChange; or use the default... prop.
- **UI-6**: The project .npmrc commits the line `@coditas-ai:registry=https://npm.therixai.com/`; the personal token goes only in ~/.npmrc, never in the project. CI uses the read-only CI account secret NPM_THERIXAI_PASSWORD, not a personal token. Peer dependencies: react and react-dom 19.2 or later, recharts 3.8 or later.
- **UI-7**: Before writing Sunset code read node_modules/@coditas-ai/sunset-ui/agents/global.md and agents/rules.md; per-component docs are in agents/components/. Run the package's ESLint config (@coditas-ai/sunset-ui/eslint).
