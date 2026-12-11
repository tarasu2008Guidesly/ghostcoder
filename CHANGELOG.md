# Changelog

## 1.2.0
Security testing with testwhisper 0.4.0 or newer (OWASP Top 10:2025):
- **🔒 Security cases** button above the first test case in `tests/cases/*.md`: writes security test cases for that file into `tests/security/` (wrong password 10 times, script and SQL text in fields, another user's ID in the address, negative quantities…), with your field and button names. Also in the right-click menu: **GhostCoder: Write Security Test Cases for This File**.
- **GhostCoder: Security Check of the Test Site**: read-only checks of the site in `ai.config` (security headers, cookies, CORS, public `.env` / `.git`, stack traces, mixed content, old libraries) with an HTML report. Nothing is typed, sent or attacked.

## 1.1.1
- Added a link to the website, [whisperstudio.pro](https://whisperstudio.pro/), on the Marketplace page.

## 1.1.0
Less typing while you write plain-English test cases (`tests/cases/*.md`, `*.txt`) in testwhisper projects (testwhisper 0.3.0 or newer):
- **Type a title, press Enter:** the whole test case appears as grey text. Tab keeps it.
- **Titles and steps are finished as you type**, and the next step is suggested.
- **Instant suggestions with no AI**, using the real button, field, dropdown, checkbox and page names of your app.
- **Instant, with no AI:** a title is finished as you type (`# Book a boat trip` → `with valid details`), and the empty line under a title gets the whole test case at once from the real names of your pages.
- **Buttons above each test case:** ⚡ Write steps (instant), ✨ Write with AI (shows the seconds; falls back to the instant steps if the AI does not answer), ▶ Run (only this test case), ➕ Negative & boundary cases.
- Works in projects where testwhisper was added with `--add` (ai.config in `ai-tests/`).
- Setting: **GhostCoder: Test Case Files**. **GhostCoder: Diagnose** explains why a test case file gets no suggestion.

## 1.0.2
- Extension page shows the email address for support and feedback.

## 1.0.1
- Contact line on the extension page now shows only the email address.

## 1.0.0
- Write Playwright tests from plain-English test cases (`// create test case for login`, `// TC-104: …`, Excel/CSV rows) using a local Ollama model or an OpenAI-compatible API.
- Dummy locators resolved automatically in a real browser (with your permission) and from your code; ▶ Run, 🩺 Heal, ↻ Rebuild from steps, 🧪 More scenarios.
- Page Objects, Excel data-driven tests, login once (credentials only from environment variables), API tests from curl / OpenAPI.
- Export test cases to Excel, TestRail and Xray; export tests to Cypress, Selenium Java and WebdriverIO.
- Side panel with test status, setup wizard, and a `ghostcoder` command line for CI.
