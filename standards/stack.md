---
applies: spec, plan, architecture, unit-code, unit-test, chore, patch, review, review-fix
---
<!-- MockCompany stack standards, summarised from the Potato docs (potato.MockCompany.org/docs/auth/*) and the Sunset UI docs
     (sunset-ui.therixai.com/docs, incl. agents/rules.md v0.18.0), read while signed in on 2026-12-11. Both sites are private to
     MockCompany: keep this summary short, never paste their pages here. Rules marked (checked) have a machine check in
     standards/stack.json and factory/stack.ts. -->
# MockCompany stack: login (Potato) and UI (Sunset UI)

## Login with Potato
- **AUTH-1**: Sign-in is Potato ("Login with MockCompany"): OAuth 2.0 / OpenID Connect Authorization Code flow with PKCE (code_challenge_method S256), scope "openid profile email". Do not add another auth library or hand-roll login, password or token handling. (checked)
- **AUTH-2**: Every request to Potato's /auth carries a random state; verify it on the callback before exchanging the code. Make a fresh code_verifier per request and keep it on the server; redirect_uri must match a registered callback URL. (checked)
- **AUTH-3**: The client_secret lives only in backend configuration or a secret store; never in browser code, a public env variable (NEXT_PUBLIC_, VITE_, REACT_APP_), the repository or logs. Potato shows it only once at creation. The code-for-token exchange (POST /auth/token, JSON body) runs on the backend. (checked)
- **AUTH-4**: Production apps send X-Potato-Origin on server calls (or a browser Origin matching a registered Authorised URL). Register once as non_production for dev, QA, staging and UAT; a separate production registration needs Potato admin approval.
- **AUTH-5**: Only @MockCompany.com accounts can sign in; keep no separate user or password store. Logout calls POST /auth/logout with the Bearer access token and the refresh_token in the body, then clears the access, ID and refresh tokens from app storage.
- **AUTH-6**: Refresh tokens rotate: every refresh (grant_type refresh_token) returns a new one and invalidates the old; always store and use the latest. Access and ID tokens last 7 days, refresh tokens 30 days of inactivity.
- **AUTH-7**: Checking a token locally with the JWKS (RS256, /.well-known/jwks.json) does not see revocation or deactivated users. Where that matters, call GET /auth/userinfo with the access token. Server-to-server calls with no user use the client_credentials grant (form-encoded, no refresh token).

## UI with Sunset UI
- **UI-1**: UI components and icons come from @MockCompany-ai/sunset-ui. Do not add another component kit or icon set, and never copy Sunset's source into the app or fetch component code from upstream vendors. A gap goes through the Sunset request form. (checked)
- **UI-2**: Sunset components cannot be restyled: no className, style, asChild or render, and no styling under other names (wrapperStyle, classNames, className in toast options). Only HoverCardTrigger, ContextMenuTrigger and InputGroupButton accept them. For layout wrap the component in your own element, or use Page, PageHeader, Section, Grid with GridItem, Stack and the components' layout props. (checked)
- **UI-3**: Import "@MockCompany-ai/sunset-ui/styles.css" and "@MockCompany-ai/sunset-ui/base.css" once at the app entry and wrap everything in SunsetProvider (theme "light", "dark" or "system"; pass the app's own resolved theme). Without the provider dialogs, menus and selects fail.
- **UI-4**: No raw colour values (hex, rgb) in JSX and no Tailwind arbitrary values like w-[13px]. Read Sunset's variables with var(--sunset-status-success) and similar; never set a --sunset-* or --sn-* variable, and never target Sunset's internal classes or data-slot attributes.
- **UI-5**: Controlled inputs get both halves: checked with onCheckedChange, value with onValueChange, open with onOpenChange; or use the default... prop.
- **UI-6**: Never put your own button, a, input or select inside a Sunset trigger (DialogTrigger, PopoverTrigger, TooltipTrigger...); give the trigger a Sunset control. A modal of your own that renders into body must render into Sunset's container (useSunsetPortalContainer) or Sunset parts lose their look.
- **UI-7**: Overlays: a centred Dialog to confirm, delete, or for a one-step create or edit form of any length; a side Sheet (drawer) for list-row detail, filters and settings, never for a create or edit form; a form with several steps gets its own page. Never a dialog on a dialog or a drawer on a drawer (a dialog on a drawer is fine). Inside a dialog: no decorative hints or info alerts.
- **UI-8**: Never set your own gap or card height or width: Grid, Stack, Page, Section and Card sizing already do it. Picture icons use weight="duotone"; glyphs (check, plus, x, arrows, chevrons, spinner) keep the default weight.
- **UI-9**: The project .npmrc commits `@MockCompany-ai:registry=https://npm.therixai.com/`; a personal npm token goes only in ~/.npmrc, never in the project; CI uses the read-only CI account secret NPM_THERIXAI_PASSWORD. Peer dependencies: react and react-dom 19.2 or later, recharts 3.8 or later. Run the package ESLint config (@MockCompany-ai/sunset-ui/eslint).
- **UI-10**: Before writing Sunset code read node_modules/@MockCompany-ai/sunset-ui/agents/global.md and agents/rules.md; per-component docs are in agents/components/.
