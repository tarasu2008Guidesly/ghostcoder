# Changelog

## 1.1.0
Less typing while you write plain-English test cases (`tests/cases/*.md`, `*.txt`) in testwhisper projects (testwhisper 0.3.0 or newer):
- **Type a title, press Enter:** the whole test case appears as grey text. Tab keeps it.
- **Titles and steps are finished as you type**, and the next step is suggested.
- **Instant suggestions with no AI**, using the real button, field, dropdown, checkbox and page names of your app.
- **Buttons above each test case:** ✨ Write steps, ▶ Run (only this test case), ➕ Negative & boundary cases.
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
